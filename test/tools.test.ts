import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPcpMcpServer } from "../src/server.js";
import { PcpClient } from "../src/pcp/client.js";
import type { AppConfig } from "../src/config.js";
import { startMockPcp } from "./mock-pcp.js";

let mock: Awaited<ReturnType<typeof startMockPcp>>;

before(async () => {
    mock = await startMockPcp();
});
after(async () => {
    await mock.close();
});
beforeEach(() => {
    mock.requests.length = 0;
});

// Silence audit output during tests.
console.info = () => {};

async function connect(opts: { canWrite: boolean; maxAmountPerOperation?: number }) {
    const config = {
        pcp: { apiKey: "k", apiSecret: "s", merchantId: "m1", environment: "sandbox", host: mock.url },
        maxAmountPerOperation: opts.maxAmountPerOperation ?? 0,
        reportMaxRecords: 2000,
    } as unknown as AppConfig;
    const pcp = new PcpClient(config.pcp);
    const server = createPcpMcpServer({
        pcp,
        config,
        canWrite: opts.canWrite,
        user: { azp: "t", sub: "t", preferredUsername: "tester", fullName: "", email: "", roles: [], groups: [] },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);

    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
        const text = res.content[0]?.text ?? "";
        let json: any;
        try {
            json = JSON.parse(text);
        } catch {
            json = undefined;
        }
        return { isError: Boolean(res.isError), text, json };
    };
    return { client, call };
}

const WRITE_TOOLS = ["capture_payment", "refund_payment", "cancel_payment", "deliver_order", "return_order", "cancel_order", "create_payment"];

test("read-only callers see no mutating tools", async () => {
    const { client } = await connect({ canWrite: false });
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of WRITE_TOOLS) assert.ok(!names.includes(t), `${t} must be hidden`);
    for (const t of ["find_payment", "get_checkout", "list_checkouts", "report_open_authorizations", "get_server_info"]) {
        assert.ok(names.includes(t), `${t} must be available`);
    }
});

test("write callers get annotated money tools", async () => {
    const { client } = await connect({ canWrite: true });
    const tools = (await client.listTools()).tools;
    const capture = tools.find((t) => t.name === "capture_payment");
    assert.equal(capture?.annotations?.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "find_payment")?.annotations?.readOnlyHint, true);
    // No more free-form JSON string bodies
    for (const t of tools) {
        assert.ok(!("body" in ((t.inputSchema as { properties?: object }).properties ?? {})), `${t.name} still has a raw body`);
    }
});

test("find_payment finds by order number", async () => {
    const { call } = await connect({ canWrite: false });
    const r = await call("find_payment", { query: "ORDER-1" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.matches, 1);
    assert.equal(r.json.results[0].checkoutId, "co-1");
    assert.ok(r.json.results[0].matchedBy.includes("merchantReference"));
});

test("get_checkout resolves the commerce case and shows next actions", async () => {
    const { call } = await connect({ canWrite: false });
    const r = await call("get_checkout", { checkoutId: "co-1" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.commerceCaseId, "cc-1");
    assert.equal(r.json.amounts.open, 10000);
    assert.equal(r.json.paymentExecutions[0].method, "PayPal (840)");
    assert.ok(r.json.nextActions.some((h: string) => h.includes("deliver_order")));
});

test("capture_payment previews first and executes only with confirm", async () => {
    const { call } = await connect({ canWrite: true });
    const p = await call("capture_payment", { checkoutId: "co-1", amount: 3000, merchantReference: "CAP-1" });
    assert.equal(p.isError, false, p.text);
    assert.equal(p.json.preview, true);
    assert.equal(p.json.amount, "30.00 EUR");
    assert.equal(mock.writes().length, 0, "preview must not call PCP");

    const e = await call("capture_payment", { checkoutId: "co-1", amount: 3000, merchantReference: "CAP-1", confirm: true });
    assert.equal(e.isError, false, e.text);
    assert.equal(e.json.executed, true);
    const writes = mock.writes();
    assert.equal(writes.length, 1);
    assert.match(writes[0].path, /\/payment-executions\/pe-1\/capture$/);
    assert.deepEqual(writes[0].body, { amount: 3000, isFinal: false, references: { merchantReference: "CAP-1" } });
});

test("capture_payment rejects more than the open amount", async () => {
    const { call } = await connect({ canWrite: true });
    const r = await call("capture_payment", { checkoutId: "co-1", amount: 20000, merchantReference: "CAP-2", confirm: true });
    assert.equal(r.isError, true);
    assert.match(r.text, /only 100.00 EUR is open/);
    assert.equal(mock.writes().length, 0);
});

test("amount limit blocks large operations", async () => {
    const { call } = await connect({ canWrite: true, maxAmountPerOperation: 5000 });
    const r = await call("capture_payment", { checkoutId: "co-1", merchantReference: "CAP-3", confirm: true });
    assert.equal(r.isError, true);
    assert.match(r.text, /exceeds the configured limit/);
    assert.equal(mock.writes().length, 0);
});

test("refund_payment respects refundable amount (collected minus chargeback)", async () => {
    const { call } = await connect({ canWrite: true });
    const r = await call("refund_payment", { checkoutId: "co-2", amount: 4500, merchantReference: "REF-1", confirm: true });
    assert.equal(r.isError, true);
    assert.match(r.text, /only 40.00 EUR is refundable/);
});

test("PCP API errors are reported readably", async () => {
    const { call } = await connect({ canWrite: true });
    const r = await call("refund_payment", { checkoutId: "co-2", amount: 1000, merchantReference: "DUP", confirm: true });
    assert.equal(r.isError, true);
    assert.match(r.text, /HTTP 400/);
    assert.match(r.text, /DUPLICATE_REFERENCE/);
});

test("deliver_order validates items and sends a partial deliver", async () => {
    const { call } = await connect({ canWrite: true });
    const p = await call("deliver_order", { checkoutId: "co-1", items: [{ id: "item-a", quantity: 1 }] });
    assert.equal(p.json.preview, true, p.text);
    assert.deepEqual(p.json.items, ["1x Artikel A = 30.00 EUR"]);

    const tooMany = await call("deliver_order", { checkoutId: "co-1", items: [{ id: "item-a", quantity: 3 }], confirm: true });
    assert.equal(tooMany.isError, true);
    assert.match(tooMany.text, /only 2 unit/);

    const e = await call("deliver_order", { checkoutId: "co-1", items: [{ id: "item-a", quantity: 1 }], confirm: true });
    assert.equal(e.isError, false, e.text);
    const writes = mock.writes();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].body, { deliverType: "PARTIAL", deliverItems: [{ id: "item-a", quantity: 1 }], isFinal: false });
});

test("order management tools refuse checkouts without ORDER_MANAGEMENT", async () => {
    const { call } = await connect({ canWrite: true });
    const r = await call("return_order", { checkoutId: "co-2" });
    assert.equal(r.isError, true);
    assert.match(r.text, /refund_payment/);
});

test("raw card data is rejected before reaching PCP", async () => {
    const { call } = await connect({ canWrite: true });
    const r = await call("create_payment", {
        checkoutId: "co-1",
        paymentReferences: { merchantReference: "P-1" },
        paymentMethodSpecificInput: { cardPaymentMethodSpecificInput: { card: { cardNumber: "4111111111111111" } } },
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /PCI/);
    assert.equal(mock.writes().length, 0);
});

test("report_open_authorizations finds old authorizations", async () => {
    const { call } = await connect({ canWrite: false });
    const r = await call("report_open_authorizations", { olderThanDays: 5 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.count, 1);
    assert.equal(r.json.entries[0].checkoutId, "co-1");
    assert.ok(r.json.entries[0].ageDays >= 9);
    assert.equal(r.json.totals.EUR.open, "100.00 EUR");
});

test("report_transaction_summary aggregates per method", async () => {
    const { call } = await connect({ canWrite: false });
    const r = await call("report_transaction_summary", { fromDate: "2020-01-01T00:00:00Z" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.totals.EUR.count, 2);
    assert.equal(r.json.totals.EUR.collected, "50.00 EUR");
    assert.ok(r.json.groups["PayPal (840)"]);
    assert.ok(r.json.groups["SEPA Direct Debit (771)"]);
});

test("prompts and reference resource are exposed", async () => {
    const { client } = await connect({ canWrite: false });
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    assert.ok(prompts.includes("investigate_payment"));
    assert.ok(!prompts.includes("process_return"), "write prompt hidden for read-only");
    const res = await client.readResource({ uri: "pcp://reference/statuses" });
    assert.match((res.contents[0] as { text: string }).text, /Checkout status/);
});
