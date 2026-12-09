/**
 * Turns verbose PCP responses into compact, LLM-friendly views.
 *
 * Conventions used in every compact view:
 *  - amounts are integers in minor units (cents), exactly as the PCP API expects them as input
 *  - every amount block carries its currency and a human-readable `text` line
 *  - only fields that are actually set are emitted (no null noise)
 */
import type {
    CheckoutResponse,
    CommerceCaseResponse,
    Customer,
    PaymentEvent,
    PaymentExecution,
    PaymentInformationResponse,
    CartItemResult,
} from "pcp-server-nodejs-sdk";

export const PAYMENT_PRODUCTS: Record<number, string> = {
    771: "SEPA Direct Debit",
    840: "PayPal",
    3390: "PAYONE Secured Invoice",
    3391: "PAYONE Secured Installment",
    3392: "PAYONE Secured Direct Debit",
};

export function paymentProductLabel(id: number | undefined): string | undefined {
    if (id === undefined || id === null) return undefined;
    return PAYMENT_PRODUCTS[id] ? `${PAYMENT_PRODUCTS[id]} (${id})` : `Product ${id}`;
}

export function formatMoney(minor: number | undefined, currency: string | undefined): string {
    const value = (minor ?? 0) / 100;
    return `${value.toFixed(2)} ${currency ?? ""}`.trim();
}

/** Remove undefined, null, empty arrays and empty objects recursively. */
export function prune<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map(prune).filter((v) => v !== undefined) as T;
    }
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            const pruned = prune(v);
            if (pruned === undefined || pruned === null) continue;
            if (Array.isArray(pruned) && pruned.length === 0) continue;
            if (typeof pruned === "object" && !Array.isArray(pruned) && Object.keys(pruned).length === 0) continue;
            out[k] = pruned;
        }
        return out as T;
    }
    return value;
}

export interface CheckoutAmounts {
    currency: string;
    total: number;
    open: number;
    collected: number;
    cancelled: number;
    refunded: number;
    chargeback: number;
    /** collected minus refunded minus chargeback: what can still be refunded */
    refundable: number;
    text: string;
}

export function checkoutAmounts(checkout: CheckoutResponse): CheckoutAmounts {
    const currency = checkout.amountOfMoney?.currencyCode ?? "";
    const s = checkout.statusOutput ?? {};
    const total = checkout.amountOfMoney?.amount ?? 0;
    const open = s.openAmount ?? 0;
    const collected = s.collectedAmount ?? 0;
    const cancelled = s.cancelledAmount ?? 0;
    const refunded = s.refundedAmount ?? 0;
    const chargeback = s.chargebackAmount ?? 0;
    const refundable = Math.max(0, collected - refunded - chargeback);

    const parts = [
        `total ${formatMoney(total, currency)}`,
        `open ${formatMoney(open, currency)}`,
        `collected ${formatMoney(collected, currency)}`,
    ];
    if (cancelled) parts.push(`cancelled ${formatMoney(cancelled, currency)}`);
    if (refunded) parts.push(`refunded ${formatMoney(refunded, currency)}`);
    if (chargeback) parts.push(`chargeback ${formatMoney(chargeback, currency)}`);

    return { currency, total, open, collected, cancelled, refunded, chargeback, refundable, text: parts.join(" · ") };
}

/** Same logic as the platform's extendedCheckoutStatus (see SDK docs), derived locally. */
export function extendedStatus(checkout: CheckoutResponse): string | undefined {
    const status = checkout.checkoutStatus as string | undefined;
    if (status !== "BILLED") return status;
    const a = checkoutAmounts(checkout);
    if (a.open > 0) return "PARTIALLY_BILLED";
    if (a.collected === 0 && a.refunded > 0) return "REFUNDED";
    if (a.refunded > 0 && a.collected > 0) return "PARTIALLY_REFUNDED";
    if (a.refunded === 0 && a.total !== a.collected + a.cancelled) return "PARTIALLY_BILLED";
    return "BILLED";
}

function executionProductId(pe: PaymentExecution): number | undefined {
    return (
        pe.cardPaymentMethodSpecificInput?.paymentProductId ??
        pe.redirectPaymentMethodSpecificInput?.paymentProductId ??
        pe.sepaDirectDebitPaymentMethodSpecificInput?.paymentProductId ??
        pe.financingPaymentMethodSpecificInput?.paymentProductId ??
        pe.mobilePaymentMethodSpecificInput?.paymentProductId ??
        undefined
    );
}

function compactEvent(e: PaymentEvent) {
    return prune({
        type: e.type,
        status: e.paymentStatus,
        amount: e.amountOfMoney?.amount,
        amountText: e.amountOfMoney ? formatMoney(e.amountOfMoney.amount, e.amountOfMoney.currencyCode) : undefined,
        at: e.creationDateTime,
        merchantReference: e.merchantReference,
        cancellationReason: e.cancellationReason,
        returnReason: e.returnReason,
        paymentEventId: e.paymentEventId,
    });
}

export function compactPaymentExecution(pe: PaymentExecution) {
    const productId = executionProductId(pe);
    return prune({
        paymentExecutionId: pe.paymentExecutionId,
        paymentId: pe.paymentId,
        method: paymentProductLabel(productId),
        paymentProductId: productId,
        channel: pe.paymentChannel,
        merchantReference: pe.references?.merchantReference,
        created: pe.creationDateTime,
        lastUpdated: pe.lastUpdated,
        events: (pe.events ?? []).map(compactEvent),
        fundSplits: pe.fundSplits?.length ? pe.fundSplits.length : undefined,
    });
}

export function compactPaymentInformation(pi: PaymentInformationResponse) {
    return prune({
        paymentInformationId: pi.paymentInformationId,
        method: paymentProductLabel(pi.paymentProductId),
        paymentProductId: pi.paymentProductId,
        channel: pi.paymentChannel,
        terminalId: pi.terminalId,
        merchantReference: pi.merchantReference,
        created: pi.creationDateTime,
        events: (pi.events ?? []).map(compactEvent),
    });
}

function compactItem(item: CartItemResult) {
    const d = item.orderLineDetails;
    const statuses = (d?.status ?? [])
        .filter((s) => s.cartItemStatus)
        .map((s) => `${s.quantity ?? 0}x ${s.cartItemStatus}`)
        .join(", ");
    return prune({
        id: d?.id,
        name: d?.productName ?? item.invoiceData?.description,
        productCode: d?.productCode,
        type: d?.productType,
        quantity: d?.quantity,
        unitPrice: d?.productPrice,
        status: statuses || undefined,
    });
}

/** Suggestions for the agent: which follow-up tools make sense for this checkout. */
export function nextActions(checkout: CheckoutResponse): string[] {
    const a = checkoutAmounts(checkout);
    const allowed = (checkout.allowedPaymentActions ?? []) as string[];
    const orderMgmt = allowed.includes("ORDER_MANAGEMENT");
    const hints: string[] = [];
    const hasPayment = (checkout.paymentExecutions?.length ?? 0) > 0 || (checkout.paymentInformation?.length ?? 0) > 0;

    if (!hasPayment && checkout.checkoutStatus === "OPEN") {
        hints.push(orderMgmt ? "No payment yet: create_order (or create_payment)" : "No payment yet: create_payment");
    }
    if (a.open > 0 && hasPayment) {
        hints.push(
            orderMgmt
                ? `${formatMoney(a.open, a.currency)} authorized but not captured: deliver_order to capture, cancel_order to release`
                : `${formatMoney(a.open, a.currency)} authorized but not captured: capture_payment or cancel_payment`,
        );
    }
    if (a.refundable > 0) {
        hints.push(
            orderMgmt
                ? `${formatMoney(a.refundable, a.currency)} refundable: return_order (per item) or refund_payment`
                : `${formatMoney(a.refundable, a.currency)} refundable: refund_payment`,
        );
    }
    if (checkout.checkoutStatus === "PENDING_COMPLETION") {
        hints.push("Payment waits for completion: complete_payment / complete_checkout");
    }
    if (a.chargeback > 0) {
        hints.push(`Chargeback of ${formatMoney(a.chargeback, a.currency)} on this checkout`);
    }
    return hints;
}

export function compactCheckout(checkout: CheckoutResponse, opts: { withDetails?: boolean } = {}) {
    const amounts = checkoutAmounts(checkout);
    const shippingName = checkout.shipping?.address?.name;
    const base = {
        checkoutId: checkout.checkoutId,
        commerceCaseId: checkout.commerceCaseId,
        merchantReference: checkout.references?.merchantReference,
        shopReference: checkout.references?.merchantShopReference,
        merchantCustomerId: checkout.merchantCustomerId,
        created: checkout.creationDateTime,
        status: checkout.checkoutStatus,
        extendedStatus: extendedStatus(checkout),
        paymentStatus: checkout.statusOutput?.paymentStatus,
        amounts,
    };

    if (!opts.withDetails) {
        const methods = [
            ...(checkout.paymentExecutions ?? []).map((pe) => paymentProductLabel(executionProductId(pe))),
            ...(checkout.paymentInformation ?? []).map((pi) => paymentProductLabel(pi.paymentProductId)),
        ].filter(Boolean);
        return prune({ ...base, amounts: amounts.text, methods: [...new Set(methods)] });
    }

    return prune({
        ...base,
        isModifiable: checkout.statusOutput?.isModifiable,
        allowedPaymentActions: checkout.allowedPaymentActions,
        shipTo: shippingName ? [shippingName.firstName, shippingName.surname].filter(Boolean).join(" ") : undefined,
        items: (checkout.shoppingCart?.items ?? []).map(compactItem),
        paymentExecutions: (checkout.paymentExecutions ?? []).map(compactPaymentExecution),
        paymentInformation: (checkout.paymentInformation ?? []).map(compactPaymentInformation),
        nextActions: nextActions(checkout),
    });
}

export function compactCustomer(customer: Customer | undefined) {
    if (!customer) return undefined;
    const name = customer.personalInformation?.name;
    return prune({
        merchantCustomerId: customer.merchantCustomerId,
        name: name ? [name.firstName, name.surname].filter(Boolean).join(" ") || undefined : undefined,
        company: customer.companyInformation?.name,
        email: customer.contactDetails?.emailAddress,
        phone: customer.contactDetails?.phoneNumber,
        businessRelation: customer.businessRelation,
        country: customer.billingAddress?.countryCode,
    });
}

export function compactCommerceCase(cc: CommerceCaseResponse, opts: { withDetails?: boolean } = {}) {
    return prune({
        commerceCaseId: cc.commerceCaseId,
        merchantReference: cc.merchantReference,
        created: cc.creationDateTime,
        customer: compactCustomer(cc.customer),
        checkouts: (cc.checkouts ?? []).map((c) => compactCheckout(c, opts)),
    });
}
