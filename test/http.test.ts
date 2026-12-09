import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, ChildProcess } from "node:child_process";
import { startMockPcp } from "./mock-pcp.js";

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
let mock: Awaited<ReturnType<typeof startMockPcp>>;
let proc: ChildProcess;

before(async () => {
    mock = await startMockPcp();
    proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        env: {
            ...process.env,
            MCP_PORT: String(PORT),
            PCP_API_KEY: "k",
            PCP_API_SECRET: "s",
            PCP_MERCHANT_ID: "m1",
            PCP_API_HOST: mock.url,
            INTERNAL_API_KEY: "secret-key",
            MCP_ACCESS_MODE: "write",
            MCP_API_KEY_ACCESS: "read",
            KEYCLOAK_CLIENT_SECRET: "",
        },
        stdio: "pipe",
    });
    for (let i = 0; i < 50; i++) {
        try {
            if ((await fetch(`${BASE}/health`)).ok) return;
        } catch {
            /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("server did not start");
});

after(async () => {
    proc.kill();
    await mock.close();
});

async function rpc(method: string, params: unknown, key = "secret-key", id = 1) {
    const res = await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const text = await res.text();
    const data = text.split("\n").find((l) => l.startsWith("data: "));
    return { status: res.status, json: data ? JSON.parse(data.slice(6)) : text ? JSON.parse(text) : undefined };
}

test("health reports environment", async () => {
    const res = await (await fetch(`${BASE}/health`)).json();
    assert.equal(res.status, "ok");
    assert.equal(res.environment, "sandbox");
});

test("requests without valid key are rejected", async () => {
    assert.equal((await rpc("tools/list", {}, "")).status, 401);
    assert.equal((await rpc("tools/list", {}, "wrong")).status, 401);
});

test("API key with read access gets only read tools", async () => {
    const r = await rpc("tools/list", {});
    assert.equal(r.status, 200);
    const names = r.json.result.tools.map((t: { name: string }) => t.name);
    assert.ok(names.includes("find_payment"));
    assert.ok(!names.includes("capture_payment"));
});

test("parallel requests are handled independently", async () => {
    const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => rpc("tools/call", { name: "get_checkout", arguments: { checkoutId: "co-1" } }, "secret-key", i + 1)),
    );
    for (const [i, r] of results.entries()) {
        assert.equal(r.status, 200);
        assert.equal(r.json.id, i + 1);
        const payload = JSON.parse(r.json.result.content[0].text);
        assert.equal(payload.checkoutId, "co-1");
    }
});
