import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "./tools/common.js";
import { PAYMENT_PRODUCTS } from "./pcp/format.js";

function userPrompt(text: string) {
    return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

const SAFETY =
    "Rules: never execute money-moving tools (capture, refund, cancel, deliver, return) without first showing the " +
    "preview to the user and getting explicit approval. Amounts in tools are cents. Check get_server_info if unsure " +
    "whether this is sandbox or production.";

export function registerPrompts(server: McpServer, ctx: ToolContext): void {
    server.registerPrompt(
        "investigate_payment",
        {
            title: "Investigate a customer's payment",
            description: "Support case: find a payment and explain its state in plain language.",
            argsSchema: {
                identifier: z.string().describe("Order number, email, surname or payment id"),
                question: z.string().optional().describe("What the customer asked, e.g. 'charged twice?'"),
            },
        },
        ({ identifier, question }) =>
            userPrompt(
                `A customer inquiry needs to be clarified. Identifier: "${identifier}".` +
                    (question ? ` Customer question: "${question}".` : "") +
                    "\n1. Use find_payment with the identifier. If several matches, list them briefly and pick the relevant one(s)." +
                    "\n2. Use get_checkout for details. If the status looks stale, use refresh_payment." +
                    "\n3. Answer in plain language: what was ordered, what was authorized, captured, refunded, charged back, and when." +
                    " Explicitly answer the customer question (e.g. duplicate charges = two payment events with the same amount)." +
                    "\n4. Suggest the next step, but do not execute anything." +
                    `\n${SAFETY}`,
            ),
    );

    if (ctx.canWrite) {
        server.registerPrompt(
            "process_return",
            {
                title: "Process a return",
                description: "Refund returned items of an order, item by item where possible.",
                argsSchema: {
                    identifier: z.string().describe("Order number or checkout id"),
                    returnedItems: z.string().optional().describe("Which items came back, e.g. '2x T-Shirt M'"),
                },
            },
            ({ identifier, returnedItems }) =>
                userPrompt(
                    `Process a return for order "${identifier}".` +
                        (returnedItems ? ` Returned items: ${returnedItems}.` : " Ask which items were returned if unclear.") +
                        "\n1. find_payment, then get_checkout to see items with ids and statuses." +
                        "\n2. If allowedPaymentActions contains ORDER_MANAGEMENT, use return_order with the matching item ids; " +
                        "otherwise use refund_payment with the summed amount and a unique merchantReference." +
                        "\n3. Call the tool without confirm to get a preview, show it to the user, wait for approval, then repeat with confirm=true." +
                        "\n4. Report the new state of the checkout." +
                        `\n${SAFETY}`,
                ),
        );
    }

    server.registerPrompt(
        "daily_closing",
        {
            title: "Daily closing",
            description: "Summary of a day's payments for accounting, plus open issues.",
            argsSchema: { date: z.string().optional().describe("Day as YYYY-MM-DD, default: yesterday") },
        },
        ({ date }) => {
            const day = date ?? new Date(Date.now() - 86400000).toISOString().slice(0, 10);
            return userPrompt(
                `Create the daily closing for ${day}.` +
                    `\n1. report_transaction_summary with fromDate=${day}T00:00:00Z and toDate=${day}T23:59:59Z, grouped by method.` +
                    "\n2. report_open_authorizations with olderThanDays=5 to flag captures at risk." +
                    `\n3. report_chargebacks for ${day}.` +
                    "\nPresent: a short table of totals per payment method, then a list of action items (old authorizations, chargebacks)." +
                    " Mention if any report was truncated.",
            );
        },
    );

    server.registerPrompt(
        "review_open_authorizations",
        {
            title: "Review open authorizations",
            description: "Find authorized but uncaptured money before authorizations expire.",
            argsSchema: { olderThanDays: z.string().optional().describe("Default 5") },
        },
        ({ olderThanDays }) =>
            userPrompt(
                `Run report_open_authorizations with olderThanDays=${olderThanDays ?? "5"}. ` +
                    "Group the result by urgency (age), give the total amount at risk per currency, and for each entry suggest " +
                    "whether it should be captured (deliver_order / capture_payment) or released (cancel_order / cancel_payment). " +
                    "Do not execute anything without explicit approval per order." +
                    `\n${SAFETY}`,
            ),
    );

    server.registerResource(
        "pcp-reference",
        "pcp://reference/statuses",
        {
            title: "PCP status and amount reference",
            description: "Meaning of checkout/payment statuses, amount fields and payment product ids.",
            mimeType: "text/markdown",
        },
        async (uri) => ({
            contents: [
                {
                    uri: uri.href,
                    mimeType: "text/markdown",
                    text: REFERENCE,
                },
            ],
        }),
    );
}

const REFERENCE = `# PAYONE Commerce Platform – reference

## Amounts
All amounts are integers in minor units (cents): 1999 = 19.99 EUR.
- total: checkout amount
- open: authorized/reserved but not yet captured (can be captured or released)
- collected: captured money
- refunded: refunded to the customer
- cancelled: released authorizations
- chargeback: reclaimed by the customer via their bank/card issuer

## Checkout status
- OPEN: no payment yet
- PENDING_COMPLETION: payment waits for a completion step (complete_checkout / complete_payment)
- COMPLETED: payment authorized, nothing captured yet
- BILLED: money (partially) collected. Extended: PARTIALLY_BILLED, PARTIALLY_REFUNDED, REFUNDED
- CHARGEBACKED: chargeback occurred
- DELETED: checkout deleted

## Item status (Order Management)
ORDERED -> DELIVERED (captured) -> RETURNED (refunded); ORDERED -> CANCELLED (released).

## Order Management vs. Payment Execution
A checkout lists allowedPaymentActions. Once a Payment Execution endpoint (capture_payment, refund_payment, ...)
was used, Order Management (deliver_order, return_order, cancel_order) is no longer available for that checkout.

## Payment product ids (selection)
${Object.entries(PAYMENT_PRODUCTS)
    .map(([id, name]) => `- ${id}: ${name}`)
    .join("\n")}
Full list: https://docs.payone.com/pcp/commerce-platform-payment-methods
`;
