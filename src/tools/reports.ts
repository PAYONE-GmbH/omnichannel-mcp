import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CheckoutResponse } from "pcp-server-nodejs-sdk";
import { z } from "zod";
import { ok, readTool, ToolContext } from "./common.js";
import { collectCheckouts } from "../pcp/lookup.js";
import { checkoutAmounts, extendedStatus, formatMoney, paymentProductLabel } from "../pcp/format.js";

const DAY = 24 * 60 * 60 * 1000;

const isoDate = z.string().describe("ISO 8601, e.g. 2026-11-01T00:00:00Z");

function firstAuthorization(checkout: CheckoutResponse): string | undefined {
    const times = (checkout.paymentExecutions ?? [])
        .flatMap((pe) => pe.events ?? [])
        .filter((e) => e.type === "RESERVATION" || e.type === "SALE")
        .map((e) => e.creationDateTime)
        .filter((t): t is string => Boolean(t))
        .sort();
    return times[0] ?? checkout.paymentExecutions?.[0]?.creationDateTime ?? checkout.creationDateTime;
}

function methodOf(checkout: CheckoutResponse): string {
    const pe = checkout.paymentExecutions?.[0];
    const id =
        pe?.cardPaymentMethodSpecificInput?.paymentProductId ??
        pe?.redirectPaymentMethodSpecificInput?.paymentProductId ??
        pe?.sepaDirectDebitPaymentMethodSpecificInput?.paymentProductId ??
        pe?.financingPaymentMethodSpecificInput?.paymentProductId ??
        checkout.paymentInformation?.[0]?.paymentProductId;
    return paymentProductLabel(id) ?? "unknown";
}

/** Sums per currency, so mixed-currency merchants get correct totals. */
class Totals {
    private data = new Map<string, Record<string, number>>();
    add(currency: string, key: string, amount: number) {
        const row = this.data.get(currency) ?? {};
        row[key] = (row[key] ?? 0) + amount;
        this.data.set(currency, row);
    }
    toJSON() {
        return Object.fromEntries(
            [...this.data.entries()].map(([cur, row]) => [
                cur || "n/a",
                Object.fromEntries(Object.entries(row).map(([k, v]) => [k, k === "count" ? v : formatMoney(v, cur)])),
            ]),
        );
    }
}

function coverage(truncated: boolean, loaded: number, total: number) {
    return truncated
        ? { complete: false, loaded, totalMatches: total, note: "Result truncated at MCP_REPORT_MAX_RECORDS; narrow the date range." }
        : { complete: true, loaded };
}

export function registerReportTools(server: McpServer, ctx: ToolContext): void {
    const { pcp, config } = ctx;

    readTool(
        server,
        "report_open_authorizations",
        {
            title: "Report: open authorizations",
            description:
                "Finds money that was authorized but not yet captured, oldest first. Authorizations expire (often after " +
                "~7 days for cards, depending on scheme and method), so old entries risk lost revenue. Use this for " +
                "'which orders haven't been captured yet?'.",
            inputSchema: {
                olderThanDays: z.number().min(0).default(0).describe("Only authorizations at least this many days old"),
                lookbackDays: z.number().int().min(1).max(365).default(30).describe("How far back to search"),
                limit: z.number().int().min(1).max(200).default(50).describe("Max entries listed (totals cover all)"),
            },
        },
        async ({ olderThanDays, lookbackDays, limit }) => {
            const now = Date.now();
            const { checkouts, totalMatches, truncated } = await collectCheckouts(
                pcp,
                { fromDate: new Date(now - lookbackDays * DAY).toISOString(), fromOpenAmount: 1 },
                config.reportMaxRecords,
            );

            const totals = new Totals();
            const entries = checkouts
                .filter((c) => (c.paymentExecutions?.length ?? 0) > 0 || (c.paymentInformation?.length ?? 0) > 0)
                .map((c) => {
                    const a = checkoutAmounts(c);
                    const authorizedAt = firstAuthorization(c);
                    const ageDays = authorizedAt ? Math.floor((now - Date.parse(authorizedAt)) / DAY) : undefined;
                    return { c, a, authorizedAt, ageDays };
                })
                .filter((e) => (e.ageDays ?? 0) >= olderThanDays)
                .sort((x, y) => (y.ageDays ?? 0) - (x.ageDays ?? 0));

            for (const e of entries) {
                totals.add(e.a.currency, "open", e.a.open);
                totals.add(e.a.currency, "count", 1);
            }

            return ok({
                criteria: { olderThanDays, lookbackDays },
                count: entries.length,
                totals: totals.toJSON(),
                entries: entries.slice(0, limit).map(({ c, a, authorizedAt, ageDays }) => ({
                    checkoutId: c.checkoutId,
                    commerceCaseId: c.commerceCaseId,
                    merchantReference: c.references?.merchantReference,
                    method: methodOf(c),
                    open: formatMoney(a.open, a.currency),
                    authorizedAt,
                    ageDays,
                    status: extendedStatus(c),
                })),
                coverage: coverage(truncated, checkouts.length, totalMatches),
            });
        },
    );

    readTool(
        server,
        "report_chargebacks",
        {
            title: "Report: chargebacks",
            description: "Lists checkouts with chargebacks in a period, with totals per currency and per payment method.",
            inputSchema: {
                fromDate: isoDate,
                toDate: isoDate.optional(),
                limit: z.number().int().min(1).max(200).default(50),
            },
        },
        async ({ fromDate, toDate, limit }) => {
            const { checkouts, totalMatches, truncated } = await collectCheckouts(
                pcp,
                { fromDate, toDate, fromChargebackAmount: 1 },
                config.reportMaxRecords,
            );
            const totals = new Totals();
            const byMethod: Record<string, number> = {};
            for (const c of checkouts) {
                const a = checkoutAmounts(c);
                totals.add(a.currency, "chargeback", a.chargeback);
                totals.add(a.currency, "count", 1);
                const m = methodOf(c);
                byMethod[m] = (byMethod[m] ?? 0) + 1;
            }
            return ok({
                period: { fromDate, toDate: toDate ?? "now" },
                count: checkouts.length,
                totals: totals.toJSON(),
                countByMethod: byMethod,
                entries: checkouts.slice(0, limit).map((c) => {
                    const a = checkoutAmounts(c);
                    return {
                        checkoutId: c.checkoutId,
                        merchantReference: c.references?.merchantReference,
                        created: c.creationDateTime,
                        method: methodOf(c),
                        chargeback: formatMoney(a.chargeback, a.currency),
                        total: formatMoney(a.total, a.currency),
                    };
                }),
                coverage: coverage(truncated, checkouts.length, totalMatches),
            });
        },
    );

    readTool(
        server,
        "report_transaction_summary",
        {
            title: "Report: transaction summary",
            description:
                "Aggregated figures for a period (e.g. daily closing): number of checkouts, totals of authorized-open, " +
                "collected, refunded, cancelled and chargeback amounts per currency, broken down by payment method and " +
                "status. Checkouts are selected by creation date. Amounts reflect their current state.",
            inputSchema: {
                fromDate: isoDate,
                toDate: isoDate.optional(),
                groupBy: z.enum(["method", "status", "channel", "shop"]).default("method"),
            },
        },
        async ({ fromDate, toDate, groupBy }) => {
            const { checkouts, totalMatches, truncated } = await collectCheckouts(pcp, { fromDate, toDate }, config.reportMaxRecords);
            const totals = new Totals();
            const groups = new Map<string, Totals>();

            for (const c of checkouts) {
                if (c.checkoutStatus === "DELETED") continue;
                const a = checkoutAmounts(c);
                const key =
                    groupBy === "method"
                        ? methodOf(c)
                        : groupBy === "status"
                          ? (extendedStatus(c) ?? "unknown")
                          : groupBy === "channel"
                            ? (c.paymentExecutions?.[0]?.paymentChannel ?? c.paymentInformation?.[0]?.paymentChannel ?? "unknown")
                            : (c.references?.merchantShopReference ?? "unknown");
                const group = groups.get(key) ?? new Totals();
                for (const t of [totals, group]) {
                    t.add(a.currency, "count", 1);
                    t.add(a.currency, "total", a.total);
                    t.add(a.currency, "open", a.open);
                    t.add(a.currency, "collected", a.collected);
                    t.add(a.currency, "refunded", a.refunded);
                    t.add(a.currency, "cancelled", a.cancelled);
                    t.add(a.currency, "chargeback", a.chargeback);
                }
                groups.set(key, group);
            }

            return ok({
                period: { fromDate, toDate: toDate ?? "now" },
                totals: totals.toJSON(),
                groupedBy: groupBy,
                groups: Object.fromEntries([...groups.entries()].map(([k, t]) => [k, t.toJSON()])),
                coverage: coverage(truncated, checkouts.length, totalMatches),
            });
        },
    );
}
