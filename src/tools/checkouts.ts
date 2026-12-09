import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CompleteOrderRequest, PatchCheckoutRequest } from "pcp-server-nodejs-sdk";
import { z } from "zod";
import { assertNoRawCardData, GuardError, ok, preview, ToolContext, writeTool } from "./common.js";
import { amountOfMoney, checkoutReferences, confirmField, id, paymentMethodSpecificInput, shipping } from "./schemas.js";
import { buildCheckoutRequest, checkoutInput } from "./commerce-cases.js";
import { loadCheckout, resolveCaseId } from "../pcp/lookup.js";
import { compactCheckout, formatMoney, prune } from "../pcp/format.js";

const scope = {
    checkoutId: id("Checkout id"),
    commerceCaseId: id("Commerce case id").optional().describe("Optional, resolved automatically"),
};

export function registerCheckoutTools(server: McpServer, ctx: ToolContext): void {
    const { pcp } = ctx;

    writeTool(
        server,
        ctx,
        "create_checkout",
        {
            title: "Create checkout",
            description: "Adds a new checkout (order/basket) to an existing commerce case.",
            inputSchema: { commerceCaseId: id("Commerce case id"), ...checkoutInput },
            annotations: { destructiveHint: false },
        },
        async ({ commerceCaseId, ...checkout }) => {
            const result = await pcp.checkouts.createCheckoutRequest(pcp.merchantId, commerceCaseId, buildCheckoutRequest(checkout));
            return ok(
                prune({
                    checkoutId: result.checkoutId,
                    commerceCaseId,
                    status: result.checkoutStatus,
                    amount: result.amountOfMoney,
                    allowedPaymentActions: result.allowedPaymentActions,
                    items: (result.shoppingCart?.items ?? []).map((i) => ({
                        id: i.orderLineDetails?.id,
                        name: i.orderLineDetails?.productName ?? i.invoiceData?.description,
                        quantity: i.orderLineDetails?.quantity,
                    })),
                    paymentStatus: result.paymentResponse?.payment?.status,
                    redirectUrl: result.paymentResponse?.merchantAction?.redirectData?.redirectURL,
                    error: result.errorResponse?.errors,
                }),
            );
        },
    );

    writeTool(
        server,
        ctx,
        "update_checkout",
        {
            title: "Update checkout",
            description:
                "Changes a checkout that has no payment yet (isModifiable=true): amount, references, shipping, " +
                "payment method, or cart items. Cart items are patched: pass an item id to change it, quantity 0 removes it, " +
                "items without id are added.",
            inputSchema: {
                ...scope,
                amountOfMoney: amountOfMoney.optional(),
                references: checkoutReferences.optional(),
                shipping: shipping.optional(),
                items: z
                    .array(
                        z.object({
                            id: z.string().optional().describe("Existing item id; omit to add a new item"),
                            productName: z.string().optional(),
                            productCode: z.string().optional(),
                            productType: z.enum(["GOODS", "SHIPMENT", "HANDLING_FEE", "DISCOUNT"]).optional(),
                            productPrice: z.number().int().min(0).optional().describe("Unit price in cents"),
                            quantity: z.number().int().min(0).optional().describe("0 removes the item"),
                            taxAmount: z.number().int().min(0).optional(),
                        }),
                    )
                    .optional(),
                paymentMethodSpecificInput: paymentMethodSpecificInput.optional(),
            },
            annotations: { destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, items, paymentMethodSpecificInput, ...rest }) => {
            assertNoRawCardData(paymentMethodSpecificInput);
            const caseId = await resolveCaseId(pcp, checkoutId, commerceCaseId);
            const body: PatchCheckoutRequest = prune({
                ...rest,
                paymentMethodSpecificInput: paymentMethodSpecificInput as never,
                shoppingCart: items ? { items: items.map(({ productName, ...d }) => ({ orderLineDetails: { ...d, productName } })) } : undefined,
            }) as never;
            await pcp.checkouts.updateCheckoutRequest(pcp.merchantId, caseId, checkoutId, body);
            return ok({ updated: true, checkout: compactCheckout(await loadCheckout(pcp, checkoutId, caseId), { withDetails: true }) });
        },
    );

    writeTool(
        server,
        ctx,
        "remove_checkout",
        {
            title: "Delete checkout",
            description: "Deletes a checkout without any payment. Not possible once a payment exists. Two-step with confirm.",
            inputSchema: { ...scope, confirm: confirmField },
        },
        async ({ checkoutId, commerceCaseId, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            if ((checkout.paymentExecutions?.length ?? 0) > 0 || (checkout.paymentInformation?.length ?? 0) > 0) {
                throw new GuardError("Checkout has payments and cannot be deleted. Cancel or refund the payment instead.");
            }
            if (!confirm) {
                return preview("delete checkout", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    amount: formatMoney(checkout.amountOfMoney?.amount, checkout.amountOfMoney?.currencyCode),
                    status: checkout.checkoutStatus,
                });
            }
            await pcp.checkouts.removeCheckoutRequest(pcp.merchantId, checkout.commerceCaseId!, checkoutId);
            return ok({ executed: true, deleted: checkoutId });
        },
    );

    writeTool(
        server,
        ctx,
        "complete_checkout",
        {
            title: "Complete checkout",
            description:
                "Finalizes an order in status PENDING_COMPLETION (e.g. PAYONE Secured Installment: selected installment " +
                "option and bank account; PayPal express completion).",
            inputSchema: {
                ...scope,
                completePaymentMethodSpecificInput: z
                    .object({
                        paymentProduct3391SpecificInput: z
                            .object({
                                installmentOptionId: z.string(),
                                bankAccountInformation: z.object({ iban: z.string(), accountHolder: z.string(), bic: z.string().optional() }),
                            })
                            .passthrough()
                            .optional(),
                        paymentProduct840SpecificInput: z.object({}).passthrough().optional(),
                    })
                    .describe("CompletePaymentMethodSpecificInput"),
            },
            annotations: { destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, completePaymentMethodSpecificInput }) => {
            const caseId = await resolveCaseId(pcp, checkoutId, commerceCaseId);
            const body: CompleteOrderRequest = { completePaymentMethodSpecificInput: completePaymentMethodSpecificInput as never };
            const result = await pcp.checkouts.completeCheckoutRequest(pcp.merchantId, caseId, checkoutId, body);
            return ok(result);
        },
    );
}
