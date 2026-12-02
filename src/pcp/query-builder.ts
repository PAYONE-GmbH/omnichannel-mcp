import {
    GetCommerceCasesQuery,
    GetCheckoutsQuery,
    StatusCheckout,
    PaymentChannel,
    ExtendedCheckoutStatus,
} from "pcp-server-nodejs-sdk";

export interface CommerceCaseFilter {
    offset?: number;
    size?: number;
    fromDate?: string;
    toDate?: string;
    commerceCaseId?: string;
    merchantReference?: string;
    merchantCustomerId?: string;
    includeCheckoutStatus?: string[];
    includePaymentChannel?: string[];
}

export interface CheckoutFilter {
    offset?: number;
    size?: number;
    fromDate?: string;
    toDate?: string;
    fromCheckoutAmount?: number;
    toCheckoutAmount?: number;
    fromOpenAmount?: number;
    toOpenAmount?: number;
    fromCollectedAmount?: number;
    toCollectedAmount?: number;
    fromCancelledAmount?: number;
    toCancelledAmount?: number;
    fromRefundAmount?: number;
    toRefundAmount?: number;
    fromChargebackAmount?: number;
    toChargebackAmount?: number;
    checkoutId?: string;
    merchantReference?: string;
    merchantCustomerId?: string;
    includePaymentProductId?: number[];
    includeCheckoutStatus?: string[];
    includeExtendedCheckoutStatus?: string[];
    includePaymentChannel?: string[];
    paymentReference?: string;
    paymentId?: string;
    firstName?: string;
    surname?: string;
    email?: string;
    phoneNumber?: string;
    dateOfBirth?: string;
    companyInformation?: string;
    terminalId?: string;
    reportingToken?: string;
}

export function buildCommerceCasesQuery(p: CommerceCaseFilter): GetCommerceCasesQuery {
    const q = new GetCommerceCasesQuery();
    if (p.offset != null) q.setOffset(p.offset);
    if (p.size != null) q.setSize(p.size);
    if (p.fromDate != null) q.setFromDate(p.fromDate);
    if (p.toDate != null) q.setToDate(p.toDate);
    if (p.commerceCaseId != null) q.setCommerceCaseId(p.commerceCaseId);
    if (p.merchantReference != null) q.setMerchantReference(p.merchantReference);
    if (p.merchantCustomerId != null) q.setMerchantCustomerId(p.merchantCustomerId);
    if (p.includeCheckoutStatus != null) q.setIncludeCheckoutStatus(p.includeCheckoutStatus.map((s) => s as StatusCheckout));
    if (p.includePaymentChannel != null) q.setIncludePaymentChannel(p.includePaymentChannel.map((s) => s as PaymentChannel));
    return q;
}

export function buildCheckoutsQuery(p: CheckoutFilter): GetCheckoutsQuery {
    const q = new GetCheckoutsQuery();
    if (p.offset != null) q.setOffset(p.offset);
    if (p.size != null) q.setSize(p.size);
    if (p.fromDate != null) q.setFromDate(p.fromDate);
    if (p.toDate != null) q.setToDate(p.toDate);
    if (p.fromCheckoutAmount != null) q.setFromCheckoutAmount(p.fromCheckoutAmount);
    if (p.toCheckoutAmount != null) q.setToCheckoutAmount(p.toCheckoutAmount);
    if (p.fromOpenAmount != null) q.setFromOpenAmount(p.fromOpenAmount);
    if (p.toOpenAmount != null) q.setToOpenAmount(p.toOpenAmount);
    if (p.fromCollectedAmount != null) q.setFromCollectedAmount(p.fromCollectedAmount);
    if (p.toCollectedAmount != null) q.setToCollectedAmount(p.toCollectedAmount);
    if (p.fromCancelledAmount != null) q.setFromCancelledAmount(p.fromCancelledAmount);
    if (p.toCancelledAmount != null) q.setToCancelledAmount(p.toCancelledAmount);
    if (p.fromRefundAmount != null) q.setFromRefundAmount(p.fromRefundAmount);
    if (p.toRefundAmount != null) q.setToRefundAmount(p.toRefundAmount);
    if (p.fromChargebackAmount != null) q.setFromChargebackAmount(p.fromChargebackAmount);
    if (p.toChargebackAmount != null) q.setToChargebackAmount(p.toChargebackAmount);
    if (p.checkoutId != null) q.setCheckoutId(p.checkoutId);
    if (p.merchantReference != null) q.setMerchantReference(p.merchantReference);
    if (p.merchantCustomerId != null) q.setMerchantCustomerId(p.merchantCustomerId);
    if (p.includePaymentProductId != null) q.setIncludePaymentProductId(p.includePaymentProductId);
    if (p.includeCheckoutStatus != null) q.setIncludeCheckoutStatus(p.includeCheckoutStatus.map((s) => s as StatusCheckout));
    if (p.includeExtendedCheckoutStatus != null)
        q.setIncludeExtendedCheckoutStatus(p.includeExtendedCheckoutStatus.map((s) => s as ExtendedCheckoutStatus));
    if (p.includePaymentChannel != null) q.setIncludePaymentChannel(p.includePaymentChannel.map((s) => s as PaymentChannel));
    if (p.paymentReference != null) q.setPaymentReference(p.paymentReference);
    if (p.paymentId != null) q.setPaymentId(p.paymentId);
    if (p.firstName != null) q.setFirstName(p.firstName);
    if (p.surname != null) q.setSurname(p.surname);
    if (p.email != null) q.setEmail(p.email);
    if (p.phoneNumber != null) q.setPhoneNumber(p.phoneNumber);
    if (p.dateOfBirth != null) q.setDateOfBirth(p.dateOfBirth);
    if (p.companyInformation != null) q.setCompanyInformation(p.companyInformation);
    if (p.terminalId != null) q.setTerminalId(p.terminalId);
    if (p.reportingToken != null) q.setReportingToken(p.reportingToken);
    return q;
}
