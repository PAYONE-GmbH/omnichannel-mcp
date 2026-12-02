/**
 * Minimal in-memory stand-in for the PCP REST API, good enough to exercise the MCP tools
 * end-to-end through the real pcp-server-nodejs-sdk (signing, URL building, error parsing).
 */
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
    method: string;
    path: string;
    body: unknown;
}

const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString();

export function fixtures() {
    return [
        {
            commerceCaseId: "cc-1",
            checkoutId: "co-1",
            amountOfMoney: { amount: 10000, currencyCode: "EUR" },
            references: { merchantReference: "ORDER-1" },
            checkoutStatus: "COMPLETED",
            creationDateTime: daysAgo(10),
            allowedPaymentActions: ["ORDER_MANAGEMENT", "PAYMENT_EXECUTION"],
            statusOutput: { paymentStatus: "PAYMENT_NOT_COMPLETED", openAmount: 10000, collectedAmount: 0, refundedAmount: 0, chargebackAmount: 0, cancelledAmount: 0 },
            shoppingCart: {
                items: [
                    { orderLineDetails: { id: "item-a", productName: "Artikel A", productPrice: 3000, quantity: 2, status: [{ cartItemStatus: "ORDERED", quantity: 2 }] } },
                    { orderLineDetails: { id: "item-b", productName: "Artikel B", productPrice: 4000, quantity: 1, status: [{ cartItemStatus: "ORDERED", quantity: 1 }] } },
                ],
            },
            paymentExecutions: [
                {
                    paymentExecutionId: "pe-1",
                    paymentId: "pay-1",
                    paymentChannel: "ECOMMERCE",
                    redirectPaymentMethodSpecificInput: { paymentProductId: 840 },
                    creationDateTime: daysAgo(10),
                    events: [{ type: "RESERVATION", paymentStatus: "PENDING_CAPTURE", amountOfMoney: { amount: 10000, currencyCode: "EUR" }, creationDateTime: daysAgo(10) }],
                },
            ],
        },
        {
            commerceCaseId: "cc-2",
            checkoutId: "co-2",
            amountOfMoney: { amount: 5000, currencyCode: "EUR" },
            references: { merchantReference: "ORDER-2" },
            checkoutStatus: "BILLED",
            creationDateTime: daysAgo(2),
            allowedPaymentActions: ["PAYMENT_EXECUTION"],
            statusOutput: { paymentStatus: "PAYMENT_COMPLETED", openAmount: 0, collectedAmount: 5000, refundedAmount: 0, chargebackAmount: 1000, cancelledAmount: 0 },
            paymentExecutions: [
                {
                    paymentExecutionId: "pe-2",
                    paymentChannel: "ECOMMERCE",
                    sepaDirectDebitPaymentMethodSpecificInput: { paymentProductId: 771 },
                    events: [{ type: "SALE", paymentStatus: "CAPTURED", amountOfMoney: { amount: 5000, currencyCode: "EUR" }, creationDateTime: daysAgo(2) }],
                },
            ],
        },
    ];
}

export async function startMockPcp() {
    const requests: RecordedRequest[] = [];
    const checkouts = fixtures();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        requests.push({ method: req.method, path: req.path, body: req.body });
        next();
    });

    app.get("/v1/:mid/checkouts", (req, res) => {
        const q = req.query as Record<string, string>;
        let list = checkouts.filter((c) => {
            if (q.checkoutId && c.checkoutId !== q.checkoutId) return false;
            if (q.merchantReference && c.references.merchantReference !== q.merchantReference) return false;
            if (q.paymentReference || q.paymentId || q.email || q.surname || q.merchantCustomerId) return false;
            if (q.fromOpenAmount && c.statusOutput.openAmount < Number(q.fromOpenAmount)) return false;
            if (q.fromChargebackAmount && c.statusOutput.chargebackAmount < Number(q.fromChargebackAmount)) return false;
            return true;
        });
        const total = list.length;
        const offset = Number(q.offset ?? 0);
        list = list.slice(offset, offset + Number(q.size ?? 50));
        res.json({ numberOfCheckouts: total, checkouts: list });
    });

    app.get("/v1/:mid/commerce-cases/:cc/checkouts/:co", (req, res) => {
        const c = checkouts.find((x) => x.checkoutId === req.params.co && x.commerceCaseId === req.params.cc);
        if (!c) return res.status(404).json({ errorId: "e", errors: [{ errorCode: "404", id: "NOT_FOUND", message: "not found" }] });
        res.json(c);
    });

    const base = "/v1/:mid/commerce-cases/:cc/checkouts/:co";
    app.post(`${base}/payment-executions/:pe/capture`, (_req, res) => res.json({ status: "CAPTURE_REQUESTED", id: "pay-1" }));
    app.post(`${base}/payment-executions/:pe/refund`, (req, res) => {
        if ((req.body as { references?: { merchantReference?: string } }).references?.merchantReference === "DUP") {
            return res.status(400).json({
                errorId: "err-1",
                errors: [{ errorCode: "00000400", id: "DUPLICATE_REFERENCE", category: "COMMERCE_PLATFORM_ERROR", message: "merchantReference already used", httpStatusCode: 400 }],
            });
        }
        res.json({ status: "REFUND_REQUESTED", id: "pay-2" });
    });
    app.post(`${base}/payment-executions`, (_req, res) => res.json({ paymentExecutionId: "pe-new" }));
    app.post(`${base}/deliver`, (_req, res) => res.json({ capturePaymentResponse: { status: "CAPTURE_REQUESTED" } }));
    app.post(`${base}/return`, (_req, res) => res.json({ returnPaymentResponse: { status: "REFUND_REQUESTED" } }));

    const server: Server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;

    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        writes: () => requests.filter((r) => r.method !== "GET"),
        close: () => new Promise<void>((r) => server.close(() => r())),
    };
}
