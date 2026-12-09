/**
 * Central, validated configuration. Everything that comes from the environment is read here once.
 */

export type PcpEnvironment = "sandbox" | "production";
export type AccessMode = "read" | "write";

export const PCP_HOSTS: Record<PcpEnvironment, string> = {
    sandbox: "https://api.preprod.commerce.payone.com",
    production: "https://commerce-api.payone.com",
};

export interface AppConfig {
    port: number;
    pcp: {
        apiKey: string;
        apiSecret: string;
        merchantId: string;
        environment: PcpEnvironment;
        host: string;
    };
    /** Upper bound for what any connected client may do. "read" hides all money-moving tools. */
    accessMode: AccessMode;
    /** Access level granted to callers authenticating with the static INTERNAL_API_KEY. */
    apiKeyAccess: AccessMode;
    internalApiKey: string;
    /** Max amount (minor units, e.g. cents) for a single capture/refund/cancel. 0 = no limit. */
    maxAmountPerOperation: number;
    /** Hard cap on records loaded for reports (pagination stops there). */
    reportMaxRecords: number;
    keycloak: {
        url: string;
        realm: string;
        clientId: string;
        clientSecret: string;
    };
}

function env(name: string, fallback = ""): string {
    const value = process.env[name];
    return value === undefined || value.trim() === "" ? fallback : value.trim();
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
    const value = env(name, fallback).toLowerCase() as T;
    if (!allowed.includes(value)) {
        throw new Error(`${name} must be one of ${allowed.join(", ")} (got "${value}")`);
    }
    return value;
}

function int(name: string, fallback: number): number {
    const raw = env(name);
    if (!raw) return fallback;
    const value = Number.parseInt(raw, 10);
    if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${name} must be a non-negative integer (got "${raw}")`);
    }
    return value;
}

export function loadConfig(): AppConfig {
    const environment = oneOf<PcpEnvironment>("PCP_ENVIRONMENT", ["sandbox", "production"], "sandbox");

    const config: AppConfig = {
        port: int("MCP_PORT", 3100),
        pcp: {
            apiKey: env("PCP_API_KEY"),
            apiSecret: env("PCP_API_SECRET"),
            merchantId: env("PCP_MERCHANT_ID"),
            environment,
            host: env("PCP_API_HOST", PCP_HOSTS[environment]),
        },
        accessMode: oneOf<AccessMode>("MCP_ACCESS_MODE", ["read", "write"], "read"),
        apiKeyAccess: oneOf<AccessMode>("MCP_API_KEY_ACCESS", ["read", "write"], "read"),
        internalApiKey: env("INTERNAL_API_KEY"),
        maxAmountPerOperation: int("MCP_MAX_AMOUNT_PER_OPERATION", 0),
        reportMaxRecords: int("MCP_REPORT_MAX_RECORDS", 2000),
        keycloak: {
            url: env("KEYCLOAK_URL", "https://authorize.patsy-dev.payone-office.de"),
            realm: env("KEYCLOAK_REALM", "patsy"),
            clientId: env("KEYCLOAK_CLIENT_ID", "pcp-mcp"),
            clientSecret: env("KEYCLOAK_CLIENT_SECRET"),
        },
    };

    const missing = (["apiKey", "apiSecret", "merchantId"] as const).filter((k) => !config.pcp[k]);
    if (missing.length > 0) {
        throw new Error("PCP_API_KEY, PCP_API_SECRET and PCP_MERCHANT_ID must be set");
    }
    if (!config.internalApiKey && !config.keycloak.clientSecret) {
        throw new Error("Configure at least one authentication method: INTERNAL_API_KEY or KEYCLOAK_CLIENT_SECRET");
    }

    return config;
}
