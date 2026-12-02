import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "./tools/common.js";
import { registerSearchTools } from "./tools/search.js";
import { registerReportTools } from "./tools/reports.js";
import { registerCommerceCaseTools } from "./tools/commerce-cases.js";
import { registerCheckoutTools } from "./tools/checkouts.js";
import { registerPaymentTools } from "./tools/payments.js";
import { registerOrderManagementTools } from "./tools/order-management.js";
import { registerPaymentInformationTools } from "./tools/payment-information.js";
import { registerPrompts } from "./prompts.js";

/**
 * Builds an MCP server for one caller. The tool set depends on the caller's rights:
 * without write access, no mutating tool is registered at all.
 */
export function createPcpMcpServer(ctx: ToolContext): McpServer {
    const env = ctx.pcp.environment === "production" ? "PRODUCTION (real money)" : "SANDBOX (test data)";
    const server = new McpServer(
        { name: "pcp", version: "2.0.0" },
        {
            instructions:
                `PAYONE Commerce Platform for merchant ${ctx.pcp.merchantId}, environment: ${env}. ` +
                `Access: ${ctx.canWrite ? "read + write" : "read-only"}. ` +
                "Start support questions with find_payment, details with get_checkout, figures with report_* tools. " +
                "All amounts are in cents. Money-moving tools work in two steps: call without confirm to get a preview, " +
                "show it to the user, and only call again with confirm=true after explicit approval. " +
                "Every operation reference (merchantReference) must be unique per checkout; reuse it only to retry the same operation.",
        },
    );

    registerSearchTools(server, ctx);
    registerReportTools(server, ctx);
    registerCommerceCaseTools(server, ctx);
    registerCheckoutTools(server, ctx);
    registerPaymentTools(server, ctx);
    registerOrderManagementTools(server, ctx);
    registerPaymentInformationTools(server, ctx);
    registerPrompts(server, ctx);

    return server;
}
