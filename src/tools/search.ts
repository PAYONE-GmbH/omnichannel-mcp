import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CheckoutResponse } from "pcp-server-nodejs-sdk";
import { z } from "zod";
import { ok, readTool, ToolContext } from "./common.js";
import { detailLevel, id } from "./schemas.js";
import { buildCheckoutsQuery, buildCommerceCasesQuery, CheckoutFilter } from "../pcp/query-builder.js";
import { loadCheckout } from "../pcp/lookup.js";
import { compactCheckout, compactCommerceCase } from "../pcp/format.js";

const CHECKOUT_STATUS = ["OPEN", "PENDING_COMPLETION", "COMPLETED", "BILLED", "CHARGEBACKED", "DELETED"] as const;
const EXTENDED_STATUS = [
    "OPEN",
    "DELETED",
    "PENDING_COMPLETION",
    "COMPLETED",
    "PARTIALLY_BILLED",
    "BILLED",
    "CHARGEBACKED",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const amountFilter = (what: string) => z.number().int().min(0).optional().describe(`${what} in minor units (cents)`);

export function registerSearchTools(server: McpServer, ctx: ToolContext): void {
    const { pcp } = ctx;

    readTool(
        server,
        "get_server_info",
        {
            title: "Server info",
            description:
                "Shows which PAYONE environment (sandbox or production) and merchant this server is connected to, " +
                "whether the current user may execute money-moving operations, and configured limits. " +
                "Call this first if you are unsure whether you are working with real money.",
            inputSchema: {},
        },
        async () =>
            ok({
                environment: pcp.environment,
                realMoney: pcp.environment === "production",
                apiHost: pcp.host,
                merchantId: pcp.merchantId,
                user: ctx.user.preferredUsername || ctx.user.sub,
                writeAccess: ctx.canWrite,
                maxAmountPerOperation: ctx.config.maxAmountPerOperation || "unlimited",
                amountConvention: "All amounts are integers in minor units (cents): 1999 = 19.99 EUR",
                currentTime: new Date().toISOString(),
            }),
    );

    readTool(
        server,
        "find_payment",
        {
            title: "Find payment",
            description:
                "Best first step for support questions. Searches checkouts by anything a customer or merchant might " +
                "know: order number (merchant reference), payment reference, PAYONE payment id, checkout id, customer " +
                "email, customer id or surname. Runs all matching searches in parallel and returns de-duplicated results.",
            inputSchema: {
                query: z.string().min(2).describe("Order number, email, surname, payment id, checkout id, ..."),
                size: z.number().int().min(1).max(50).default(10).describe("Max results per search strategy"),
            },
        },
        async ({ query, size }) => {
            const q = query.trim();
            const strategies: Array<[string, CheckoutFilter]> = [];
            if (UUID.test(q)) strategies.push(["checkoutId", { checkoutId: q }]);
            if (q.includes("@")) {
                strategies.push(["email", { email: q }]);
            } else {
                strategies.push(["merchantReference", { merchantReference: q }]);
                strategies.push(["paymentReference", { paymentReference: q }]);
                strategies.push(["paymentId", { paymentId: q }]);
                strategies.push(["merchantCustomerId", { merchantCustomerId: q }]);
                if (/^[\p{L}' -]+$/u.test(q)) strategies.push(["surname", { surname: q }]);
            }

            const results = await Promise.allSettled(
                strategies.map(([, filter]) => pcp.checkouts.getCheckoutsRequest(pcp.merchantId, buildCheckoutsQuery({ ...filter, size }))),
            );

            const found = new Map<string, { checkout: CheckoutResponse; matchedBy: string[] }>();
            results.forEach((r, i) => {
                if (r.status !== "fulfilled") return;
                for (const checkout of r.value.checkouts ?? []) {
                    const key = checkout.checkoutId ?? JSON.stringify(checkout.references);
                    const entry = found.get(key) ?? { checkout, matchedBy: [] };
                    entry.matchedBy.push(strategies[i][0]);
                    found.set(key, entry);
                }
            });

            const failed = results
                .map((r, i) => (r.status === "rejected" ? strategies[i][0] : undefined))
                .filter(Boolean);

            return ok({
                query: q,
                matches: found.size,
                results: [...found.values()].map(({ checkout, matchedBy }) => ({ matchedBy, ...compactCheckout(checkout) })),
                ...(failed.length ? { failedStrategies: failed } : {}),
                ...(found.size === 0 ? { hint: "Nothing found. Try another identifier, or list_checkouts with a date range." } : {}),
            });
        },
    );

    readTool(
        server,
        "list_checkouts",
        {
            title: "List checkouts",
            description:
                "Searches checkouts (orders/payments) with filters for dates, amounts, statuses, payment methods and " +
                "customer data. Amount filters use minor units. Example: open authorizations = fromOpenAmount=1 with " +
                "includeCheckoutStatus=[COMPLETED]. Chargebacks = fromChargebackAmount=1. For aggregated numbers use the " +
                "report_* tools instead of paging through results.",
            inputSchema: {
                size: z.number().int().min(1).max(100).default(20),
                offset: z.number().int().min(0).default(0),
                fromDate: z.string().optional().describe("ISO 8601, e.g. 2026-11-01T00:00:00Z"),
                toDate: z.string().optional().describe("ISO 8601"),
                merchantReference: z.string().optional().describe("Order number"),
                merchantCustomerId: z.string().optional(),
                paymentReference: z.string().optional(),
                paymentId: z.string().optional().describe("PAYONE payment transaction id"),
                checkoutId: z.string().optional(),
                email: z.string().optional(),
                firstName: z.string().optional(),
                surname: z.string().optional(),
                phoneNumber: z.string().optional(),
                companyInformation: z.string().optional().describe("Company name"),
                terminalId: z.string().optional().describe("POS terminal id"),
                includeCheckoutStatus: z.array(z.enum(CHECKOUT_STATUS)).optional(),
                includeExtendedCheckoutStatus: z.array(z.enum(EXTENDED_STATUS)).optional(),
                includePaymentChannel: z.array(z.enum(["ECOMMERCE", "POS"])).optional(),
                includePaymentProductId: z.array(z.number().int()).optional().describe("e.g. [840] for PayPal"),
                fromCheckoutAmount: amountFilter("Minimum checkout total"),
                toCheckoutAmount: amountFilter("Maximum checkout total"),
                fromOpenAmount: amountFilter("Minimum open (authorized, not captured) amount"),
                toOpenAmount: amountFilter("Maximum open amount"),
                fromCollectedAmount: amountFilter("Minimum collected amount"),
                toCollectedAmount: amountFilter("Maximum collected amount"),
                fromRefundAmount: amountFilter("Minimum refunded amount"),
                toRefundAmount: amountFilter("Maximum refunded amount"),
                fromChargebackAmount: amountFilter("Minimum chargeback amount"),
                toChargebackAmount: amountFilter("Maximum chargeback amount"),
                fromCancelledAmount: amountFilter("Minimum cancelled amount"),
                toCancelledAmount: amountFilter("Maximum cancelled amount"),
                detail: detailLevel,
            },
        },
        async ({ detail, ...filter }) => {
            const result = await pcp.checkouts.getCheckoutsRequest(pcp.merchantId, buildCheckoutsQuery(filter));
            if (detail === "full") return ok(result);
            const checkouts = result.checkouts ?? [];
            return ok({
                numberOfCheckouts: result.numberOfCheckouts,
                returned: checkouts.length,
                offset: filter.offset,
                hasMore: (result.numberOfCheckouts ?? 0) > filter.offset + checkouts.length,
                checkouts: checkouts.map((c) => compactCheckout(c)),
            });
        },
    );

    readTool(
        server,
        "get_checkout",
        {
            title: "Get checkout",
            description:
                "Full picture of one checkout: amounts (open/collected/refunded/chargeback), cart items with their ids " +
                "and statuses, all payment executions with events, and suggested next actions. " +
                "commerceCaseId is optional; it is resolved automatically.",
            inputSchema: {
                checkoutId: id("Checkout id"),
                commerceCaseId: id("Commerce case id").optional(),
                detail: detailLevel,
            },
        },
        async ({ checkoutId, commerceCaseId, detail }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            return ok(detail === "full" ? checkout : compactCheckout(checkout, { withDetails: true }));
        },
    );

    readTool(
        server,
        "list_commerce_cases",
        {
            title: "List commerce cases",
            description:
                "Lists commerce cases (customer + all their checkouts). Results have no guaranteed order; narrow them " +
                "with fromDate/toDate. To find a specific payment prefer find_payment.",
            inputSchema: {
                size: z.number().int().min(1).max(100).default(20),
                offset: z.number().int().min(0).default(0),
                fromDate: z.string().optional().describe("ISO 8601"),
                toDate: z.string().optional().describe("ISO 8601"),
                commerceCaseId: z.string().optional(),
                merchantReference: z.string().optional(),
                merchantCustomerId: z.string().optional(),
                includeCheckoutStatus: z.array(z.enum(CHECKOUT_STATUS)).optional(),
                includePaymentChannel: z.array(z.enum(["ECOMMERCE", "POS"])).optional(),
                detail: detailLevel,
            },
        },
        async ({ detail, ...filter }) => {
            const cases = await pcp.commerceCases.getCommerceCasesRequest(pcp.merchantId, buildCommerceCasesQuery(filter));
            if (detail === "full") return ok(cases);
            return ok({ returned: cases.length, offset: filter.offset, commerceCases: cases.map((c) => compactCommerceCase(c)) });
        },
    );

    readTool(
        server,
        "get_commerce_case",
        {
            title: "Get commerce case",
            description: "Customer data and all checkouts of one commerce case.",
            inputSchema: { commerceCaseId: id("Commerce case id"), detail: detailLevel },
        },
        async ({ commerceCaseId, detail }) => {
            const cc = await pcp.commerceCases.getCommerceCaseRequest(pcp.merchantId, commerceCaseId);
            return ok(detail === "full" ? cc : compactCommerceCase(cc, { withDetails: true }));
        },
    );
}
