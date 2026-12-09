import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CheckoutResponse, OrderRequest } from "pcp-server-nodejs-sdk";
import { z } from "zod";
import { assertAmountLimit, assertNoRawCardData, GuardError, ok, preview, ToolContext, writeTool } from "./common.js";
import { cancellationReason, confirmField, fundSplit, id, itemQuantities, paymentMethodSpecificInput, paymentReferences } from "./schemas.js";
import { loadCheckout } from "../pcp/lookup.js";
import { checkoutAmounts, compactCheckout, formatMoney, prune } from "../pcp/format.js";

type ItemStatus = "ORDERED" | "DELIVERED" | "CANCELLED" | "RETURNED" | "WAITING_FOR_PAYMENT";

const scope = {
    checkoutId: id("Checkout id"),
    commerceCaseId: id("Commerce case id").optional().describe("Optional, resolved automatically"),
};

const itemsField = itemQuantities
    .optional()
    .describe("Items and quantities for a partial operation. Omit to apply to all eligible items (FULL).");

interface ItemLine {
    id: string;
    name: string;
    quantity: number;
    amount: number;
}

function assertOrderManagement(checkout: CheckoutResponse) {
    const allowed = (checkout.allowedPaymentActions ?? []) as string[];
    if (!allowed.includes("ORDER_MANAGEMENT")) {
        throw new GuardError(
            "Order management is not available for this checkout (a Payment Execution endpoint was already used). " +
                "Use capture_payment / refund_payment / cancel_payment instead.",
        );
    }
}

/** Validates the requested items against the cart and the required item status, and prices them. */
function resolveItems(checkout: CheckoutResponse, requiredStatus: ItemStatus, requested?: { id: string; quantity: number }[]): ItemLine[] {
    const cart = checkout.shoppingCart?.items ?? [];
    const available = cart.map((item) => {
        const d = item.orderLineDetails;
        const inStatus = (d?.status ?? [])
            .filter((s) => s.cartItemStatus === requiredStatus)
            .reduce((sum, s) => sum + (s.quantity ?? 0), 0);
        return {
            id: d?.id ?? "",
            name: d?.productName ?? item.invoiceData?.description ?? d?.productCode ?? "item",
            price: d?.productPrice ?? 0,
            inStatus,
        };
    });

    const lines = requested
        ? requested.map((r) => {
              const item = available.find((a) => a.id === r.id);
              if (!item) throw new GuardError(`Item ${r.id} is not part of checkout ${checkout.checkoutId}`);
              if (r.quantity > item.inStatus) {
                  throw new GuardError(`Item "${item.name}": only ${item.inStatus} unit(s) in status ${requiredStatus}, requested ${r.quantity}`);
              }
              return { id: item.id, name: item.name, quantity: r.quantity, amount: r.quantity * item.price };
          })
        : available
              .filter((a) => a.inStatus > 0)
              .map((a) => ({ id: a.id, name: a.name, quantity: a.inStatus, amount: a.inStatus * a.price }));

    if (lines.length === 0) throw new GuardError(`No items in status ${requiredStatus} on checkout ${checkout.checkoutId}`);
    return lines;
}

function describe(lines: ItemLine[], currency: string) {
    return {
        items: lines.map((l) => `${l.quantity}x ${l.name} = ${formatMoney(l.amount, currency)}`),
        estimatedAmount: formatMoney(
            lines.reduce((s, l) => s + l.amount, 0),
            currency,
        ),
    };
}

async function after(ctx: ToolContext, checkout: CheckoutResponse) {
    try {
        return compactCheckout(await loadCheckout(ctx.pcp, checkout.checkoutId!, checkout.commerceCaseId), { withDetails: true });
    } catch {
        return undefined;
    }
}

export function registerOrderManagementTools(server: McpServer, ctx: ToolContext): void {
    const { pcp } = ctx;

    writeTool(
        server,
        ctx,
        "create_order",
        {
            title: "Create order (authorize)",
            description:
                "Executes the payment for the cart of a checkout (full or selected items) via Order Management. " +
                "If the checkout already contains payment method input it is reused. Returns a redirect URL if the " +
                "customer must approve (e.g. PayPal). Raw card data is rejected (PCI).",
            inputSchema: {
                ...scope,
                orderReferences: paymentReferences,
                items: itemsField,
                paymentMethodSpecificInput: paymentMethodSpecificInput.optional(),
                fundSplit: fundSplit.optional(),
            },
            annotations: { destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, orderReferences, items, paymentMethodSpecificInput, fundSplit }) => {
            assertNoRawCardData(paymentMethodSpecificInput);
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            assertOrderManagement(checkout);
            const body: OrderRequest = {
                orderType: (items ? "PARTIAL" : "FULL") as never,
                orderReferences,
                ...(items ? { items } : {}),
                ...(paymentMethodSpecificInput ? { paymentMethodSpecificInput: paymentMethodSpecificInput as never } : {}),
                ...(fundSplit ? { fundSplit: fundSplit as never } : {}),
            };
            const result = await pcp.orders.createOrder(pcp.merchantId, checkout.commerceCaseId!, checkoutId, body);
            const payment = result.createPaymentResponse;
            return ok(
                prune({
                    paymentExecutionId: payment?.paymentExecutionId,
                    status: payment?.payment?.status,
                    customerAction: payment?.merchantAction?.actionType,
                    redirectUrl: payment?.merchantAction?.redirectData?.redirectURL,
                    checkout: await after(ctx, checkout),
                }),
            );
        },
    );

    writeTool(
        server,
        ctx,
        "deliver_order",
        {
            title: "Deliver order (ship + capture)",
            description:
                "Marks items as shipped and automatically captures the matching amount. Omit items to ship everything " +
                "that is ORDERED. Item ids come from get_checkout. Two-step: preview first, confirm=true after approval.",
            inputSchema: {
                ...scope,
                items: itemsField,
                isFinal: z
                    .boolean()
                    .default(false)
                    .describe("Partial only: true = cancel all items not shipped yet and release their amount"),
                cancellationReason: cancellationReason.optional().describe("Required for BNPL when partial + isFinal"),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, items, isFinal, cancellationReason, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            assertOrderManagement(checkout);
            const lines = resolveItems(checkout, "ORDERED", items);
            const { currency } = checkoutAmounts(checkout);
            assertAmountLimit(ctx, lines.reduce((s, l) => s + l.amount, 0), currency);

            if (!confirm) {
                return preview("deliver + capture", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    type: items ? "PARTIAL" : "FULL",
                    ...describe(lines, currency),
                    cancelsRemainingItems: items ? isFinal : undefined,
                });
            }

            const result = await pcp.orders.deliverOrder(pcp.merchantId, checkout.commerceCaseId!, checkoutId, {
                deliverType: (items ? "PARTIAL" : "FULL") as never,
                ...(items ? { deliverItems: items, isFinal } : {}),
                ...(cancellationReason ? { cancellationReason: cancellationReason as never } : {}),
            });
            return ok({
                executed: true,
                captureStatus: result.capturePaymentResponse?.status,
                checkout: await after(ctx, checkout),
            });
        },
    );

    writeTool(
        server,
        ctx,
        "return_order",
        {
            title: "Return order (refund items)",
            description:
                "Marks delivered items as returned and automatically refunds their amount. Omit items to return " +
                "everything DELIVERED. Two-step: preview first, confirm=true after approval.",
            inputSchema: {
                ...scope,
                items: itemsField,
                returnReason: z.string().max(255).optional(),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, items, returnReason, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            assertOrderManagement(checkout);
            const lines = resolveItems(checkout, "DELIVERED", items);
            const { currency } = checkoutAmounts(checkout);
            assertAmountLimit(ctx, lines.reduce((s, l) => s + l.amount, 0), currency);

            if (!confirm) {
                return preview("return + refund", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    type: items ? "PARTIAL" : "FULL",
                    ...describe(lines, currency),
                    returnReason,
                });
            }

            const result = await pcp.orders.returnOrder(pcp.merchantId, checkout.commerceCaseId!, checkoutId, {
                returnType: (items ? "PARTIAL" : "FULL") as never,
                ...(items ? { returnItems: items } : {}),
                ...(returnReason ? { returnReason } : {}),
            });
            return ok({
                executed: true,
                refundStatus: result.returnPaymentResponse?.status,
                checkout: await after(ctx, checkout),
            });
        },
    );

    writeTool(
        server,
        ctx,
        "cancel_order",
        {
            title: "Cancel order (items not shipped)",
            description:
                "Cancels ordered but not yet shipped items and releases the authorized amount. Omit items to cancel " +
                "everything ORDERED. Two-step: preview first, confirm=true after approval.",
            inputSchema: {
                ...scope,
                items: itemsField,
                cancellationReason: cancellationReason.optional(),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, items, cancellationReason, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            assertOrderManagement(checkout);
            const lines = resolveItems(checkout, "ORDERED", items);
            const { currency } = checkoutAmounts(checkout);

            if (!confirm) {
                return preview("cancel items", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    type: items ? "PARTIAL" : "FULL",
                    ...describe(lines, currency),
                    cancellationReason,
                });
            }

            const result = await pcp.orders.cancelOrder(pcp.merchantId, checkout.commerceCaseId!, checkoutId, {
                cancelType: (items ? "PARTIAL" : "FULL") as never,
                ...(items ? { cancelItems: items } : {}),
                ...(cancellationReason ? { cancellationReason: cancellationReason as never } : {}),
            });
            return ok({
                executed: true,
                status: result.cancelPaymentResponse?.payment?.status,
                checkout: await after(ctx, checkout),
            });
        },
    );
}
