/**
 * Zod schemas mirroring the PCP request models (pcp-server-nodejs-sdk).
 * They give the LLM a precise contract instead of free-form JSON strings.
 */
import { z } from "zod";

export const id = (what: string) => z.string().min(1).describe(`${what} (UUID)`);

export const minorAmount = z
    .number()
    .int()
    .positive()
    .describe("Amount in minor units (cents), e.g. 1999 for 19.99 EUR");

export const currencyCode = z
    .string()
    .length(3)
    .transform((s) => s.toUpperCase())
    .describe("ISO 4217 currency code, e.g. EUR");

export const amountOfMoney = z.object({ amount: z.number().int().min(0).describe("Amount in minor units (cents)"), currencyCode });

export const confirmField = z
    .boolean()
    .default(false)
    .describe(
        "Safety switch. false (default) only returns a preview and executes nothing. " +
            "Set to true only after the user explicitly approved the previewed action.",
    );

export const operationReference = z
    .string()
    .min(1)
    .max(20)
    .describe(
        "Your unique reference for this operation (max 20 chars, unique per checkout). " +
            "PCP rejects a second operation with the same reference, which protects against accidental duplicates. " +
            "Reuse the same value when retrying the same operation.",
    );

export const cancellationReason = z
    .enum(["CONSUMER_REQUEST", "UNDELIVERABLE", "DUPLICATE", "FRAUDULENT", "ORDER_SHIPPED_IN_FULL", "AUTOMATED_SHIPMENT_FAILED"])
    .describe("Mandatory for PAYONE BNPL (3390, 3391, 3392), optional otherwise");

export const itemQuantities = z
    .array(
        z.object({
            id: id("Shopping cart item id, see items[].id in get_checkout"),
            quantity: z.number().int().positive(),
        }),
    )
    .min(1);

export const personalName = z.object({
    firstName: z.string().optional(),
    surname: z.string().optional(),
    title: z.string().optional(),
});

export const address = z.object({
    street: z.string().optional(),
    houseNumber: z.string().optional(),
    additionalInfo: z.string().optional(),
    zip: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    countryCode: z.string().length(2).optional().describe("ISO 3166-1 alpha-2"),
});

export const customer = z
    .object({
        merchantCustomerId: z.string().optional(),
        businessRelation: z.enum(["B2C", "B2B"]).optional().describe("Mandatory for PAYONE BNPL"),
        locale: z.string().optional().describe("Language code, e.g. de"),
        companyInformation: z.object({ name: z.string().optional() }).optional(),
        personalInformation: z
            .object({
                name: personalName.optional(),
                gender: z.enum(["MALE", "FEMALE", "UNKNOWN"]).optional(),
                dateOfBirth: z.string().optional().describe("YYYYMMDD"),
            })
            .optional(),
        contactDetails: z.object({ emailAddress: z.string().optional(), phoneNumber: z.string().optional() }).optional(),
        billingAddress: address.optional(),
        fiscalNumber: z.string().optional(),
    })
    .describe("Customer data of the Commerce Case");

export const shipping = z.object({ address: address.extend({ name: personalName.optional() }).optional() });

export const cartItem = z.object({
    invoiceData: z.object({ description: z.string().optional() }).optional(),
    orderLineDetails: z.object({
        productName: z.string().max(116).optional(),
        productCode: z.string().optional(),
        productType: z.enum(["GOODS", "SHIPMENT", "HANDLING_FEE", "DISCOUNT"]).optional(),
        productPrice: z.number().int().min(0).describe("Unit price in minor units (cents)"),
        quantity: z.number().int().positive(),
        taxAmount: z.number().int().min(0).optional().describe("Tax in minor units"),
        taxAmountPerUnit: z.boolean().optional(),
        productUrl: z.string().optional(),
        productImageUrl: z.string().optional(),
        productCategoryPath: z.string().optional(),
        merchantShopDeliveryReference: z.string().optional(),
    }),
});

export const checkoutReferences = z.object({
    merchantReference: z.string().optional().describe("Your order number"),
    merchantShopReference: z.string().optional().describe("Shop / touchpoint where the sale happened"),
});

export const paymentReferences = z.object({
    merchantReference: z
        .string()
        .min(1)
        .describe("Unique payment reference. Required for executing a payment; reusable only after a failed payment."),
    descriptor: z.string().max(22).optional().describe("Soft descriptor shown on the customer's statement"),
    merchantParameters: z.string().optional().describe("Additional JSON parameters, no personal data"),
});

/**
 * Payment method input. Kept open (passthrough) because PCP supports many products,
 * but raw card data is rejected server-side (see assertNoRawCardData).
 */
export const paymentMethodSpecificInput = z
    .object({
        paymentChannel: z.enum(["ECOMMERCE", "POS"]).optional(),
        redirectPaymentMethodSpecificInput: z
            .object({
                paymentProductId: z.number().int().optional().describe("e.g. 840 = PayPal"),
                requiresApproval: z.boolean().optional().describe("true (default) = authorize only, capture later"),
                redirectionData: z.object({ returnUrl: z.string().url() }).optional(),
            })
            .passthrough()
            .optional(),
        sepaDirectDebitPaymentMethodSpecificInput: z
            .object({ paymentProductId: z.number().int().optional().describe("771 = SEPA Direct Debit") })
            .passthrough()
            .optional(),
        financingPaymentMethodSpecificInput: z
            .object({
                paymentProductId: z.number().int().optional().describe("3390 Secured Invoice, 3391 Installment, 3392 Direct Debit"),
                requiresApproval: z.boolean().optional(),
            })
            .passthrough()
            .optional(),
        cardPaymentMethodSpecificInput: z
            .object({
                paymentProductId: z.number().int().optional(),
                paymentProcessingToken: z.string().optional().describe("Token from PAYONE hosted tokenization"),
                authorizationMode: z.enum(["PRE_AUTHORIZATION", "SALE"]).optional(),
                returnUrl: z.string().url().optional(),
            })
            .passthrough()
            .optional(),
        mobilePaymentMethodSpecificInput: z.object({}).passthrough().optional(),
        customerDevice: z
            .object({
                ipAddress: z.string().optional(),
                userAgent: z.string().optional(),
                acceptHeader: z.string().optional(),
                deviceToken: z.string().optional(),
            })
            .optional(),
    })
    .describe("Payment method input. Raw card numbers are rejected; use tokens.");

export const fundSplit = z.object({
    fundDistributions: z
        .array(
            z.object({
                accountId: z.string().describe("Beneficiary account id"),
                amount: minorAmount,
                type: z.enum(["SELLER_REVENUE", "COMMISSION_FEE", "SHIPPING_COSTS", "TAX", "PLATFORM_FEE", "OTHER"]),
                description: z.string().max(128).optional(),
                merchantReference: z.string().max(40).optional(),
                merchantParameters: z.string().max(1000).optional(),
            }),
        )
        .min(1),
});

export const detailLevel = z
    .enum(["compact", "full"])
    .default("compact")
    .describe("compact (default): condensed, token-efficient view. full: raw PCP response.");
