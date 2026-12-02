import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CreateCommerceCaseRequest } from "pcp-server-nodejs-sdk";
import { z } from "zod";
import { assertNoRawCardData, ok, ToolContext, writeTool } from "./common.js";
import { amountOfMoney, cartItem, checkoutReferences, customer, id, paymentMethodSpecificInput, paymentReferences, shipping } from "./schemas.js";
import { compactCustomer, prune } from "../pcp/format.js";

/** Checkout payload shared by create_commerce_case and create_checkout. */
export const checkoutInput = {
    amountOfMoney: amountOfMoney
        .optional()
        .describe("Checkout total in cents. Omit to let PCP calculate it from the cart (productPrice x quantity)."),
    references: checkoutReferences.optional(),
    shipping: shipping.optional(),
    items: z.array(cartItem).optional().describe("Shopping cart. Required for Order Management (deliver/return per item)."),
    autoExecuteOrder: z
        .boolean()
        .default(false)
        .describe("true = immediately execute the payment (requires paymentMethodSpecificInput and orderReferences)"),
    paymentMethodSpecificInput: paymentMethodSpecificInput.optional(),
    orderReferences: paymentReferences.optional().describe("Payment references, needed with autoExecuteOrder"),
};

type CheckoutArgs = {
    amountOfMoney?: { amount: number; currencyCode: string };
    references?: { merchantReference?: string; merchantShopReference?: string };
    shipping?: unknown;
    items?: unknown[];
    autoExecuteOrder: boolean;
    paymentMethodSpecificInput?: unknown;
    orderReferences?: { merchantReference: string; descriptor?: string; merchantParameters?: string };
};

export function buildCheckoutRequest(a: CheckoutArgs) {
    assertNoRawCardData(a.paymentMethodSpecificInput);
    const wantsOrder = a.autoExecuteOrder || a.paymentMethodSpecificInput || a.orderReferences;
    return prune({
        amountOfMoney: a.amountOfMoney,
        references: a.references,
        shipping: a.shipping,
        shoppingCart: a.items ? { items: a.items } : undefined,
        autoExecuteOrder: a.autoExecuteOrder || undefined,
        orderRequest: wantsOrder
            ? {
                  orderType: "FULL",
                  orderReferences: a.orderReferences,
                  paymentMethodSpecificInput: a.paymentMethodSpecificInput,
              }
            : undefined,
    }) as never;
}

export function registerCommerceCaseTools(server: McpServer, ctx: ToolContext): void {
    const { pcp } = ctx;

    writeTool(
        server,
        ctx,
        "create_commerce_case",
        {
            title: "Create commerce case",
            description:
                "Creates a commerce case (customer context), optionally together with its first checkout. " +
                "Typical flow: create_commerce_case (with checkout) -> create_order or create_payment -> deliver_order.",
            inputSchema: {
                merchantReference: z.string().max(40).optional().describe("Your reference for the case, e.g. customer or basket id"),
                customer: customer.optional(),
                checkout: z.object(checkoutInput).optional().describe("Optional first checkout"),
            },
            annotations: { destructiveHint: false },
        },
        async ({ merchantReference, customer, checkout }) => {
            const body: CreateCommerceCaseRequest = prune({
                merchantReference,
                customer: customer as never,
                checkout: checkout ? buildCheckoutRequest(checkout) : undefined,
            });
            const result = await pcp.commerceCases.createCommerceCaseRequest(pcp.merchantId, body);
            const co = result.checkout;
            return ok(
                prune({
                    commerceCaseId: result.commerceCaseId,
                    merchantReference: result.merchantReference,
                    customer: compactCustomer(result.customer),
                    checkout: co
                        ? {
                              checkoutId: co.checkoutId,
                              status: co.checkoutStatus,
                              amount: co.amountOfMoney,
                              allowedPaymentActions: co.allowedPaymentActions,
                              items: (co.shoppingCart?.items ?? []).map((i) => ({
                                  id: i.orderLineDetails?.id,
                                  name: i.orderLineDetails?.productName ?? i.invoiceData?.description,
                                  quantity: i.orderLineDetails?.quantity,
                              })),
                              paymentStatus: co.paymentResponse?.payment?.status,
                              redirectUrl: co.paymentResponse?.merchantAction?.redirectData?.redirectURL,
                              error: co.errorResponse?.errors,
                          }
                        : undefined,
                }),
            );
        },
    );

    writeTool(
        server,
        ctx,
        "update_commerce_case",
        {
            title: "Update commerce case customer",
            description: "Updates the customer data of a commerce case (e.g. corrected address or email).",
            inputSchema: { commerceCaseId: id("Commerce case id"), customer },
            annotations: { destructiveHint: false, idempotentHint: true },
        },
        async ({ commerceCaseId, customer }) => {
            await pcp.commerceCases.updateCommerceCaseRequest(pcp.merchantId, commerceCaseId, { customer: customer as never });
            return ok({ updated: true, commerceCaseId });
        },
    );
}
