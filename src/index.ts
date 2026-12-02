import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig, AppConfig } from "./config.js";
import { createPcpMcpServer } from "./server.js";
import { PcpClient } from "./pcp/client.js";
import { PatsyUser, ROLE_WRITE, verifyToken } from "./auth/keycloak.js";

interface AuthResult {
    user: PatsyUser;
    canWrite: boolean;
}

class AuthError extends Error {}

async function authenticate(config: AppConfig, authHeader: string | undefined): Promise<AuthResult> {
    if (!authHeader?.startsWith("Bearer ")) {
        throw new AuthError("Missing or invalid Authorization header");
    }
    const token = authHeader.slice(7);
    const serverAllowsWrite = config.accessMode === "write";

    if (config.internalApiKey && token === config.internalApiKey) {
        return {
            user: {
                azp: "pcp-mcp",
                sub: "pcp-api-key-user",
                preferredUsername: "pcp-mcp-api-key",
                fullName: "PCP MCP API Key User",
                email: "",
                roles: [],
                groups: [],
            },
            canWrite: serverAllowsWrite && config.apiKeyAccess === "write",
        };
    }

    if (!config.keycloak.clientSecret) {
        throw new AuthError("Invalid API key");
    }

    const user = await verifyToken(token).catch((e: unknown) => {
        throw new AuthError(e instanceof Error ? e.message : "Invalid token");
    });
    return { user, canWrite: serverAllowsWrite && user.roles.includes(ROLE_WRITE) };
}

function main() {
    const config = loadConfig();
    const pcp = new PcpClient(config.pcp);

    const app = express();
    app.use(express.json({ limit: "1mb" }));

    app.post("/mcp", async (req, res) => {
        let auth: AuthResult;
        try {
            auth = await authenticate(config, req.headers.authorization);
        } catch (error) {
            console.warn("Auth failed:", error instanceof Error ? error.message : error);
            res.status(401).json({ error: "Authentication failed" });
            return;
        }

        // Stateless mode: a fresh server + transport per request. Sharing one McpServer across
        // concurrent requests is not supported by the SDK, and the tool set depends on the caller's rights.
        const server = createPcpMcpServer({ pcp, config, user: auth.user, canWrite: auth.canWrite });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
            void transport.close();
            void server.close();
        });

        try {
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (error) {
            console.error("MCP request failed:", error);
            if (!res.headersSent) {
                res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
            }
        }
    });

    // Stateless server: no SSE stream and no sessions to delete.
    const methodNotAllowed = (_req: express.Request, res: express.Response) => {
        res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
    };
    app.get("/mcp", methodNotAllowed);
    app.delete("/mcp", methodNotAllowed);

    app.get("/health", (_req, res) => {
        res.json({
            status: "ok",
            service: "pcp-mcp",
            environment: config.pcp.environment,
            accessMode: config.accessMode,
        });
    });

    app.listen(config.port, () => {
        console.info(
            `PCP MCP Server listening on port ${config.port} ` +
                `(PCP ${config.pcp.environment} @ ${config.pcp.host}, merchant ${config.pcp.merchantId}, access mode ${config.accessMode})`,
        );
        if (config.pcp.environment === "production" && config.accessMode === "write") {
            console.warn("WARNING: write access against PRODUCTION is enabled. Money-moving tools are available.");
        }
    });
}

try {
    main();
} catch (err) {
    console.error("Failed to start PCP MCP Service:", err instanceof Error ? err.message : err);
    process.exit(1);
}
