import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assertAmountLimit, GuardError, ok, preview, readTool, ToolContext, writeTool } from "./common.js";
import { confirmField, currencyCode, id, minorAmount, operationReference } from "./schemas.js";
import { loadCheckout, resolveCaseId } from "../pcp/lookup.js";
import { compactPaymentInformation, formatMoney } from "../pcp/format.js";

const scope = {
    checkoutId: id("Checkout id"),
    commerceCaseId: id("Commerce case id").optional().describe("Optional, resolved automatically"),
};

export function registerPaymentInformationTools(server: McpServer, ctx: ToolContext): void {
    const { pcp } = ctx;

    writeTool(
        server,
        ctx,
        "create_payment_information",
        {
            title: "Record external payment",
            description:
                "Records a payment that happened outside the Commerce Platform on a checkout, e.g. a POS terminal " +
                "transaction, cash, or a payment processed by another provider. Moves no money itself.",
            inputSchema: {
                ...scope,
                amount: minorAmount,
                currencyCode,
                type: z.enum(["SALE", "RESERVATION", "CAPTURE", "REFUND", "REVERSAL", "CHARGEBACK", "CHARGEBACK_REVERSAL", "CREDIT_NOTE", "DEBIT_NOTE"]).default("SALE"),
                paymentChannel: z.enum(["ECOMMERCE", "POS"]).default("POS"),
                paymentProductId: z.number().int().min(0).describe("Payment product id of the external payment"),
                merchantReference: z.string().optional().describe("Reference from the terminal / external system"),
            },
            annotations: { destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, amount, currencyCode, type, paymentChannel, paymentProductId, merchantReference }) => {
            const caseId = await resolveCaseId(pcp, checkoutId, commerceCaseId);
            const result = await pcp.paymentInformation.createPaymentInformation(pcp.merchantId, caseId, checkoutId, {
                amountOfMoney: { amount, currencyCode },
                type: type as never,
                paymentChannel: paymentChannel as never,
                paymentProductId,
                ...(merchantReference ? { merchantReference } : {}),
            });
            return ok(compactPaymentInformation(result));
        },
    );

    readTool(
        server,
        "get_payment_information",
        {
            title: "Get payment information",
            description: "Details and events of a recorded external payment (payment information).",
            inputSchema: { ...scope, paymentInformationId: id("Payment information id") },
        },
        async ({ checkoutId, commerceCaseId, paymentInformationId }) => {
            const caseId = await resolveCaseId(pcp, checkoutId, commerceCaseId);
            const result = await pcp.paymentInformation.getPaymentInformation(pcp.merchantId, caseId, checkoutId, paymentInformationId);
            return ok(compactPaymentInformation(result));
        },
    );

    writeTool(
        server,
        ctx,
        "refund_payment_information",
        {
            title: "Refund external payment",
            description:
                "Refunds a payment recorded as payment information (e.g. a POS card payment). For girocard/SEPA the " +
                "account holder is required. Two-step: preview first, confirm=true after approval.",
            inputSchema: {
                ...scope,
                paymentInformationId: id("Payment information id"),
                amount: minorAmount,
                currencyCode: currencyCode.optional().describe("Defaults to the checkout currency"),
                merchantReference: operationReference,
                accountHolder: z.string().optional().describe("Required for refunds via credit transfer (girocard, SEPA)"),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, paymentInformationId, amount, currencyCode, merchantReference, accountHolder, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const pi = (checkout.paymentInformation ?? []).find((p) => p.paymentInformationId === paymentInformationId);
            if (!pi) throw new GuardError(`Payment information ${paymentInformationId} does not belong to checkout ${checkoutId}`);
            const currency = currencyCode ?? checkout.amountOfMoney?.currencyCode ?? "EUR";
            assertAmountLimit(ctx, amount, currency);

            if (!confirm) {
                return preview("refund external payment", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    amount: formatMoney(amount, currency),
                    payment: compactPaymentInformation(pi),
                });
            }

            const result = await pcp.paymentInformation.refundPaymentInformation(pcp.merchantId, checkout.commerceCaseId!, checkoutId, paymentInformationId, {
                amountOfMoney: { amount, currencyCode: currency },
                references: { merchantReference },
                ...(accountHolder ? { accountHolder } : {}),
            });
            return ok({ executed: true, result });
        },
    );
}
