import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiErrorResponseException, ApiException } from "pcp-server-nodejs-sdk";
import type { AppConfig } from "../config.js";
import type { PcpClient } from "../pcp/client.js";
import type { PatsyUser } from "../auth/keycloak.js";
import { formatMoney } from "../pcp/format.js";

export interface ToolContext {
    pcp: PcpClient;
    config: AppConfig;
    user: PatsyUser;
    /** true if this caller may use money-moving / mutating tools */
    canWrite: boolean;
}

type Shape = z.ZodRawShape;
type Handler<S extends Shape> = (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>;

interface ToolSpec<S extends Shape> {
    title: string;
    description: string;
    inputSchema: S;
    annotations?: ToolAnnotations;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export function ok(data: unknown): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function fail(message: string, details?: unknown): CallToolResult {
    const text = details === undefined ? message : `${message}\n${JSON.stringify(details, null, 2)}`;
    return { isError: true, content: [{ type: "text", text }] };
}

/** Returned by money-moving tools when called without confirm=true. Nothing has been executed. */
export function preview(action: string, details: Record<string, unknown>): CallToolResult {
    return ok({
        preview: true,
        executed: false,
        action,
        ...details,
        instruction:
            "Nothing was executed. Show this to the user and ask for explicit approval. " +
            "Only after the user agrees, call the same tool again with identical arguments and confirm=true.",
    });
}

export function errorToResult(error: unknown): CallToolResult {
    if (error instanceof ApiErrorResponseException) {
        const errors = error.getErrors().map((e) => ({
            code: e.errorCode,
            id: e.id,
            category: e.category,
            message: e.message,
            field: e.propertyName,
        }));
        return fail(`PCP API rejected the request (HTTP ${error.getStatusCode()})`, errors);
    }
    if (error instanceof ApiException) {
        const body = error.getResponseBody();
        return fail(
            `PCP API error (HTTP ${error.getStatusCode()})`,
            body ? body.slice(0, 2000) : error.message,
        );
    }
    if (error instanceof GuardError) {
        return fail(error.message);
    }
    return fail(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
}

/** A business-rule violation detected by this server before calling PCP. */
export class GuardError extends Error {}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

const SENSITIVE_KEY = /iban|bic|card|token|accountholder|password|secret|dateofbirth/i;

function redact(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? "***" : redact(v)]),
        );
    }
    return value;
}

export function audit(ctx: ToolContext, tool: string, args: unknown, outcome: "success" | "error", detail?: string) {
    console.info(
        JSON.stringify({
            audit: true,
            ts: new Date().toISOString(),
            user: ctx.user.preferredUsername || ctx.user.sub,
            merchantId: ctx.pcp.merchantId,
            environment: ctx.pcp.environment,
            tool,
            args: redact(args),
            outcome,
            detail,
        }),
    );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Read-only tool: always available. */
export function readTool<S extends Shape>(server: McpServer, name: string, spec: ToolSpec<S>, handler: Handler<S>) {
    server.registerTool(
        name,
        {
            title: spec.title,
            description: spec.description,
            inputSchema: spec.inputSchema,
            annotations: { readOnlyHint: true, openWorldHint: true, ...spec.annotations },
        },
        (async (args: z.infer<z.ZodObject<S>>) => {
            try {
                return await handler(args);
            } catch (error) {
                return errorToResult(error);
            }
        }) as never,
    );
}

/**
 * Mutating tool: only registered when the caller has write access, every execution is audited.
 * Tools moving money must additionally use `confirmField` + `preview()`.
 */
export function writeTool<S extends Shape>(
    server: McpServer,
    ctx: ToolContext,
    name: string,
    spec: ToolSpec<S>,
    handler: Handler<S>,
) {
    if (!ctx.canWrite) return;
    server.registerTool(
        name,
        {
            title: spec.title,
            description: spec.description,
            inputSchema: spec.inputSchema,
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, ...spec.annotations },
        },
        (async (args: z.infer<z.ZodObject<S>>) => {
            try {
                const result = await handler(args);
                const isPreview = (args as Record<string, unknown>).confirm === false;
                if (!isPreview) audit(ctx, name, args, result.isError ? "error" : "success");
                return result;
            } catch (error) {
                audit(ctx, name, args, "error", error instanceof Error ? error.message : String(error));
                return errorToResult(error);
            }
        }) as never,
    );
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

export function assertAmountLimit(ctx: ToolContext, amount: number, currency: string) {
    const max = ctx.config.maxAmountPerOperation;
    if (max > 0 && amount > max) {
        throw new GuardError(
            `Amount ${formatMoney(amount, currency)} exceeds the configured limit of ${formatMoney(max, currency)} per operation ` +
                "(MCP_MAX_AMOUNT_PER_OPERATION). Please execute this in the PAYONE portal.",
        );
    }
}

/** Raw card data must never pass through an LLM (PCI DSS). Only tokens are accepted. */
export function assertNoRawCardData(input: unknown) {
    const json = JSON.stringify(input ?? {});
    if (/"card"\s*:\s*\{/.test(json) || /"cardNumber"|"cvv"|"cvc"/i.test(json)) {
        throw new GuardError(
            "Raw card data is not accepted by this server (PCI DSS). Use a paymentProcessingToken from the PAYONE " +
                "hosted tokenization instead.",
        );
    }
}
