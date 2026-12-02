import {
    CheckoutApiClient,
    CommerceCaseApiClient,
    CommunicatorConfiguration,
    OrderManagementCheckoutActionsApiClient,
    PaymentExecutionApiClient,
    PaymentInformationApiClient,
} from "pcp-server-nodejs-sdk";
import type { PcpEnvironment } from "../config.js";

export interface PcpConfig {
    apiKey: string;
    apiSecret: string;
    merchantId: string;
    host: string;
    environment: PcpEnvironment;
}

/**
 * Thin holder for the SDK clients of one merchant. The SDK clients are stateless,
 * so one instance can safely be shared across requests.
 */
export class PcpClient {
    public readonly merchantId: string;
    public readonly environment: PcpEnvironment;
    public readonly host: string;

    public readonly commerceCases: CommerceCaseApiClient;
    public readonly checkouts: CheckoutApiClient;
    public readonly orders: OrderManagementCheckoutActionsApiClient;
    public readonly payments: PaymentExecutionApiClient;
    public readonly paymentInformation: PaymentInformationApiClient;

    constructor(pcpConfig: PcpConfig) {
        this.merchantId = pcpConfig.merchantId;
        this.environment = pcpConfig.environment;
        this.host = pcpConfig.host;

        const config = new CommunicatorConfiguration(pcpConfig.apiKey, pcpConfig.apiSecret, pcpConfig.host);
        this.commerceCases = new CommerceCaseApiClient(config);
        this.checkouts = new CheckoutApiClient(config);
        this.orders = new OrderManagementCheckoutActionsApiClient(config);
        this.payments = new PaymentExecutionApiClient(config);
        this.paymentInformation = new PaymentInformationApiClient(config);
    }
}
