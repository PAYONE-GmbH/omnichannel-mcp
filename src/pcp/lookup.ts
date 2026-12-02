import type { CheckoutResponse } from "pcp-server-nodejs-sdk";
import type { PcpClient } from "./client.js";
import { buildCheckoutsQuery, CheckoutFilter } from "./query-builder.js";
import { GuardError } from "../tools/common.js";

const PAGE_SIZE = 100;

/** Loads a checkout; commerceCaseId is optional and resolved via the search endpoint when missing. */
export async function loadCheckout(pcp: PcpClient, checkoutId: string, commerceCaseId?: string): Promise<CheckoutResponse> {
    if (commerceCaseId) {
        return pcp.checkouts.getCheckoutRequest(pcp.merchantId, commerceCaseId, checkoutId);
    }
    const result = await pcp.checkouts.getCheckoutsRequest(pcp.merchantId, buildCheckoutsQuery({ checkoutId, size: 1 }));
    const checkout = result.checkouts?.[0];
    if (!checkout) {
        throw new GuardError(`Checkout ${checkoutId} not found for merchant ${pcp.merchantId}`);
    }
    return checkout;
}

/** Resolves the commerceCaseId of a checkout if the caller did not provide it. */
export async function resolveCaseId(pcp: PcpClient, checkoutId: string, commerceCaseId?: string): Promise<string> {
    if (commerceCaseId) return commerceCaseId;
    const checkout = await loadCheckout(pcp, checkoutId);
    if (!checkout.commerceCaseId) throw new GuardError(`Checkout ${checkoutId} has no commerceCaseId`);
    return checkout.commerceCaseId;
}

export interface CollectedCheckouts {
    checkouts: CheckoutResponse[];
    totalMatches: number;
    truncated: boolean;
}

/** Pages through the checkouts search until all matches (or maxRecords) are loaded. */
export async function collectCheckouts(pcp: PcpClient, filter: CheckoutFilter, maxRecords: number): Promise<CollectedCheckouts> {
    const checkouts: CheckoutResponse[] = [];
    let totalMatches = 0;
    let offset = 0;

    while (checkouts.length < maxRecords) {
        const size = Math.min(PAGE_SIZE, maxRecords - checkouts.length);
        const page = await pcp.checkouts.getCheckoutsRequest(pcp.merchantId, buildCheckoutsQuery({ ...filter, offset, size }));
        const items = page.checkouts ?? [];
        totalMatches = page.numberOfCheckouts ?? Math.max(totalMatches, offset + items.length);
        checkouts.push(...items);
        offset += items.length;
        if (items.length < size || offset >= totalMatches) break;
    }

    return { checkouts, totalMatches, truncated: checkouts.length < totalMatches };
}
