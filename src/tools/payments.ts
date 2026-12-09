import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CheckoutResponse, PaymentExecutionRequest, CompletePaymentRequest, RefreshType } from "pcp-server-nodejs-sdk";
import { z } from "zod";
import { assertAmountLimit, assertNoRawCardData, GuardError, ok, preview, readTool, ToolContext, writeTool } from "./common.js";
import {
    cancellationReason,
    confirmField,
    currencyCode,
    fundSplit,
    id,
    minorAmount,
    operationReference,
    paymentMethodSpecificInput,
    paymentReferences,
} from "./schemas.js";
import { loadCheckout } from "../pcp/lookup.js";
import { checkoutAmounts, compactCheckout, compactPaymentExecution, formatMoney, prune } from "../pcp/format.js";

/** Picks the payment execution to operate on; if the checkout has exactly one, the id may be omitted. */
export function pickExecution(checkout: CheckoutResponse, paymentExecutionId?: string): string {
    const executions = checkout.paymentExecutions ?? [];
    if (paymentExecutionId) {
        if (!executions.some((e) => e.paymentExecutionId === paymentExecutionId)) {
            throw new GuardError(`Payment execution ${paymentExecutionId} does not belong to checkout ${checkout.checkoutId}`);
        }
        return paymentExecutionId;
    }
    if (executions.length === 1 && executions[0].paymentExecutionId) return executions[0].paymentExecutionId;
    if (executions.length === 0) throw new GuardError(`Checkout ${checkout.checkoutId} has no payment execution`);
    throw new GuardError(
        `Checkout ${checkout.checkoutId} has ${executions.length} payment executions; specify paymentExecutionId: ` +
            executions.map((e) => e.paymentExecutionId).join(", "),
    );
}

const scope = {
    checkoutId: id("Checkout id"),
    commerceCaseId: id("Commerce case id").optional().describe("Optional, resolved automatically"),
};
const executionScope = {
    ...scope,
    paymentExecutionId: id("Payment execution id").optional().describe("Optional if the checkout has exactly one payment execution"),
};

async function afterState(ctx: ToolContext, checkout: CheckoutResponse) {
    try {
        const reloaded = await loadCheckout(ctx.pcp, checkout.checkoutId!, checkout.commerceCaseId);
        return compactCheckout(reloaded);
    } catch {
        return undefined;
    }
}

export function registerPaymentTools(server: McpServer, ctx: ToolContext): void {
    const { pcp } = ctx;

    writeTool(
        server,
        ctx,
        "capture_payment",
        {
            title: "Capture payment",
            description:
                "Collects money that was previously authorized. Without amount the full open amount is captured. " +
                "Use deliver_order instead if the checkout uses ORDER_MANAGEMENT and you want item-level tracking. " +
                "Two-step: call without confirm to get a preview, then with confirm=true after the user approved.",
            inputSchema: {
                ...executionScope,
                amount: minorAmount.optional().describe("Partial capture amount in cents; omit for the full open amount"),
                isFinal: z.boolean().default(false).describe("true = release the remaining authorized amount after this capture"),
                merchantReference: operationReference,
                cancellationReason: cancellationReason.optional().describe("Required for BNPL if isFinal with a partial amount"),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId, amount, isFinal, merchantReference, cancellationReason, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const a = checkoutAmounts(checkout);
            const captureAmount = amount ?? a.open;
            if (captureAmount <= 0) throw new GuardError(`Nothing to capture: open amount is ${formatMoney(a.open, a.currency)}`);
            if (captureAmount > a.open) {
                throw new GuardError(`Cannot capture ${formatMoney(captureAmount, a.currency)}: only ${formatMoney(a.open, a.currency)} is open`);
            }
            assertAmountLimit(ctx, captureAmount, a.currency);

            if (!confirm) {
                return preview("capture", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    amount: formatMoney(captureAmount, a.currency),
                    openAfter: formatMoney(isFinal ? 0 : a.open - captureAmount, a.currency),
                    releasesRemainder: isFinal && captureAmount < a.open ? formatMoney(a.open - captureAmount, a.currency) : undefined,
                    paymentExecutionId: executionId,
                });
            }

            const result = await pcp.payments.capturePayment(pcp.merchantId, checkout.commerceCaseId!, checkoutId, executionId, {
                amount: amount,
                isFinal,
                references: { merchantReference },
                ...(cancellationReason ? { cancellationReason: cancellationReason as never } : {}),
            });
            return ok({ executed: true, status: result.status, paymentId: result.id, checkout: await afterState(ctx, checkout) });
        },
    );

    writeTool(
        server,
        ctx,
        "refund_payment",
        {
            title: "Refund payment",
            description:
                "Refunds collected money to the customer (full or partial). For item-level returns on ORDER_MANAGEMENT " +
                "checkouts prefer return_order. Two-step: preview first, then confirm=true after user approval.",
            inputSchema: {
                ...executionScope,
                amount: minorAmount.describe("Refund amount in cents"),
                currencyCode: currencyCode.optional().describe("Defaults to the checkout currency"),
                merchantReference: operationReference,
                returnReason: z.string().max(255).optional().describe("e.g. Customer complained"),
                captureReference: z
                    .string()
                    .max(20)
                    .optional()
                    .describe("Reference of the capture to refund against, if the checkout has several captures"),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId, amount, currencyCode, merchantReference, returnReason, captureReference, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const a = checkoutAmounts(checkout);
            const currency = currencyCode ?? a.currency;
            if (currency !== a.currency) throw new GuardError(`Checkout currency is ${a.currency}, not ${currency}`);
            if (amount > a.refundable) {
                throw new GuardError(
                    `Cannot refund ${formatMoney(amount, currency)}: only ${formatMoney(a.refundable, currency)} is refundable ` +
                        `(collected ${formatMoney(a.collected, currency)}, already refunded ${formatMoney(a.refunded, currency)})`,
                );
            }
            assertAmountLimit(ctx, amount, currency);

            if (!confirm) {
                return preview("refund", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    amount: formatMoney(amount, currency),
                    refundableAfter: formatMoney(a.refundable - amount, currency),
                    returnReason,
                    paymentExecutionId: executionId,
                });
            }

            const result = await pcp.payments.refundPayment(pcp.merchantId, checkout.commerceCaseId!, checkoutId, executionId, {
                amountOfMoney: { amount, currencyCode: currency },
                references: { merchantReference, ...(captureReference ? { captureReference } : {}) },
                ...(returnReason ? { return: { returnReason } } : {}),
            });
            return ok({ executed: true, status: result.status, paymentId: result.id, checkout: await afterState(ctx, checkout) });
        },
    );

    writeTool(
        server,
        ctx,
        "cancel_payment",
        {
            title: "Cancel payment (release authorization)",
            description:
                "Releases authorized but not yet captured money (reversal). Without amount the whole open amount is " +
                "released. Does not refund captured money; use refund_payment for that. Two-step with confirm.",
            inputSchema: {
                ...executionScope,
                amount: minorAmount.optional().describe("Partial amount in cents; omit for the whole open amount"),
                cancellationReason: cancellationReason.optional(),
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId, amount, cancellationReason, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const a = checkoutAmounts(checkout);
            const cancelAmount = amount ?? a.open;
            if (cancelAmount <= 0) throw new GuardError("Nothing to cancel: no open amount");
            if (cancelAmount > a.open) {
                throw new GuardError(`Cannot cancel ${formatMoney(cancelAmount, a.currency)}: only ${formatMoney(a.open, a.currency)} is open`);
            }
            assertAmountLimit(ctx, cancelAmount, a.currency);

            if (!confirm) {
                return preview("cancel authorization", {
                    environment: pcp.environment,
                    checkout: checkout.references?.merchantReference ?? checkoutId,
                    amount: formatMoney(cancelAmount, a.currency),
                    cancellationReason,
                    paymentExecutionId: executionId,
                });
            }

            const result = await pcp.payments.cancelPayment(pcp.merchantId, checkout.commerceCaseId!, checkoutId, executionId, {
                ...(amount ? { amount } : {}),
                ...(cancellationReason ? { cancellationReason: cancellationReason as never } : {}),
            });
            return ok({ executed: true, status: result.payment?.status, checkout: await afterState(ctx, checkout) });
        },
    );

    writeTool(
        server,
        ctx,
        "create_payment",
        {
            title: "Create payment execution",
            description:
                "Starts a payment for a checkout with a given payment method (Payment Execution API). " +
                "If the response contains a redirect URL (e.g. PayPal), the customer must open it. " +
                "Raw card data is rejected (PCI); card payments require a paymentProcessingToken.",
            inputSchema: {
                ...scope,
                paymentReferences,
                amount: minorAmount.optional().describe("Defaults to the checkout amount; may be lower for partial payments"),
                paymentMethodSpecificInput,
                fundSplit: fundSplit.optional(),
            },
        },
        async ({ checkoutId, commerceCaseId, paymentReferences, amount, paymentMethodSpecificInput, fundSplit }) => {
            assertNoRawCardData(paymentMethodSpecificInput);
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const currency = checkout.amountOfMoney?.currencyCode ?? "EUR";
            const body: PaymentExecutionRequest = {
                paymentMethodSpecificInput: paymentMethodSpecificInput as never,
                paymentExecutionSpecificInput: {
                    paymentReferences,
                    ...(amount ? { amountOfMoney: { amount, currencyCode: currency } } : {}),
                    ...(fundSplit ? { fundSplit: fundSplit as never } : {}),
                },
            };
            const result = await pcp.payments.createPayment(pcp.merchantId, checkout.commerceCaseId!, checkoutId, body);
            return ok(
                prune({
                    paymentExecutionId: result.paymentExecutionId,
                    status: result.payment?.status,
                    paymentId: result.payment?.id,
                    customerAction: result.merchantAction?.actionType,
                    redirectUrl: result.merchantAction?.redirectData?.redirectURL,
                }),
            );
        },
    );

    writeTool(
        server,
        ctx,
        "complete_payment",
        {
            title: "Complete payment",
            description:
                "Finalizes a payment execution that waits for completion (status PENDING_COMPLETION), e.g. PAYONE " +
                "Secured Installment or redirect payments. The body follows CompletePaymentRequest.",
            inputSchema: {
                ...executionScope,
                request: z
                    .object({
                        financingPaymentMethodSpecificInput: z.object({}).passthrough().optional(),
                        redirectPaymentMethodSpecificInput: z.object({}).passthrough().optional(),
                        order: z.object({}).passthrough().optional(),
                        device: z.object({}).passthrough().optional(),
                    })
                    .describe("CompletePaymentRequest"),
            },
            annotations: { destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId, request }) => {
            assertNoRawCardData(request);
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const result = await pcp.payments.completePayment(
                pcp.merchantId,
                checkout.commerceCaseId!,
                checkoutId,
                executionId,
                request as CompletePaymentRequest,
            );
            return ok(result);
        },
    );

    writeTool(
        server,
        ctx,
        "pause_payment",
        {
            title: "Pause payment",
            description: "Pauses a payment execution (e.g. stops dunning for PAYONE BNPL while a dispute is clarified).",
            inputSchema: { ...executionScope },
            annotations: { destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const result = await pcp.payments.pausePayment(pcp.merchantId, checkout.commerceCaseId!, checkoutId, executionId, {});
            return ok(result);
        },
    );

    readTool(
        server,
        "refresh_payment",
        {
            title: "Refresh payment status",
            description:
                "Synchronizes the status of a payment execution with the payment platform (PAYMENT_EVENTS) or with " +
                "the external provider (PAYMENT_PROVIDER_DETAILS, BNPL). Use when a status looks outdated. Moves no money.",
            inputSchema: {
                ...executionScope,
                refreshType: z.enum(["PAYMENT_EVENTS", "PAYMENT_PROVIDER_DETAILS"]).default("PAYMENT_EVENTS"),
            },
            annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId, refreshType }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const result = await pcp.payments.refreshPayment(pcp.merchantId, checkout.commerceCaseId!, checkoutId, executionId, {
                refreshType: refreshType as RefreshType,
            });
            return ok(compactPaymentExecution(result));
        },
    );

    writeTool(
        server,
        ctx,
        "create_fund_split",
        {
            title: "Create fund split",
            description: "Marketplace only: distributes the funds of a payment event to sellers/partners.",
            inputSchema: {
                ...executionScope,
                paymentEventId: id("Payment event id, see events[].paymentEventId in get_checkout"),
                fundSplit,
                confirm: confirmField,
            },
        },
        async ({ checkoutId, commerceCaseId, paymentExecutionId, paymentEventId, fundSplit, confirm }) => {
            const checkout = await loadCheckout(pcp, checkoutId, commerceCaseId);
            const executionId = pickExecution(checkout, paymentExecutionId);
            const currency = checkout.amountOfMoney?.currencyCode;
            if (!confirm) {
                return preview("fund split", {
                    environment: pcp.environment,
                    paymentEventId,
                    distributions: fundSplit.fundDistributions.map((d) => `${d.type} ${formatMoney(d.amount, currency)} -> ${d.accountId}`),
                });
            }
            const result = await pcp.payments.createFundSplit(pcp.merchantId, checkout.commerceCaseId!, checkoutId, executionId, paymentEventId, {
                fundSplit: fundSplit as never,
            });
            return ok({ executed: true, result });
        },
    );
}
