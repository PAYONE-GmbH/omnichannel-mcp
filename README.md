# PCP MCP Server

MCP (Model Context Protocol) server for the PAYONE Commerce Platform (PCP). It gives AI agents (Claude, n8n, any MCP client) a safe, task-oriented interface to the PCP via the [PCP Node.js SDK](https://github.com/PAYONE-GmbH/PCP-server-nodeJS-SDK).

Design goals:

- **Task-oriented tools** (`find_payment`, `report_open_authorizations`, …) next to the full API coverage
- **Typed input schemas** for every tool – no free-form JSON strings
- **Safe by default**: sandbox and read-only unless explicitly configured otherwise
- **Two-step confirmation** for every money-moving operation, plus amount limits and an audit log
- **Compact, LLM-friendly responses** (amounts in cents plus readable text, suggested next actions)

## Architecture

```
AI Agent / n8n / LLM Client
        │
        ▼ (MCP over Streamable HTTP, stateless)
┌──────────────────────────────────────────┐
│ PCP MCP Server (Express + MCP SDK)       │
│                                          │
│  Auth: API key / Keycloak JWT            │
│   └─> read or write rights per caller    │
│                                          │
│  One McpServer per request; mutating     │
│  tools are only registered with write    │
│                                          │
│  Tools · Prompts · Reference resource    │
│  Guards: confirm, limits, PCI, audit     │
│                                          │
│  PCP Node.js SDK                         │
└──────────────────────────────────────────┘
        │
        ▼ (HTTPS)
  PAYONE Commerce Platform API (sandbox / production)
```

## Tools

All amounts are integers in **minor units (cents)**: `1999` = 19.99 EUR. `commerceCaseId` is optional wherever a `checkoutId` is given; it is resolved automatically. Where a checkout has exactly one payment execution, `paymentExecutionId` can be omitted too.

### Read (always available)

| Tool | Description |
|---|---|
| `get_server_info` | Environment (sandbox/production), merchant, write access, limits |
| `find_payment` | Search by order number, email, surname, payment id, checkout id, customer id in one call |
| `list_checkouts` | All PCP filters incl. amount ranges (open, refund, chargeback), extended status, payment product |
| `get_checkout` | Amounts, items with ids/status, payments with events, suggested next actions |
| `list_commerce_cases` / `get_commerce_case` | Customer context with all checkouts |
| `get_payment_information` | Recorded external payment (e.g. POS) |
| `refresh_payment` | Sync payment status with the payment platform / provider (moves no money) |
| `report_open_authorizations` | Authorized but not captured money, oldest first, totals per currency |
| `report_chargebacks` | Chargebacks in a period, per currency and payment method |
| `report_transaction_summary` | Totals for a period grouped by method, status, channel or shop |

Every read tool accepts `detail: "full"` to get the raw PCP response instead of the compact view.

### Write (only with write access)

Tools marked 💶 move money. They first return a **preview** and execute only when called again with `confirm: true`. Operations that need a reference require a unique `merchantReference` per checkout, so PCP rejects accidental duplicates.

| Tool | Description |
|---|---|
| `create_commerce_case` | Customer + optional first checkout (cart, shipping, auto-execute) |
| `update_commerce_case` | Update customer data |
| `create_checkout` / `update_checkout` | Create / change a checkout (cart items patched by id) |
| `remove_checkout` 💶 | Delete a checkout without payments |
| `complete_checkout` | Finalize an order in PENDING_COMPLETION |
| `create_order` | Execute the payment for the cart (Order Management) |
| `deliver_order` 💶 | Ship items and capture their amount |
| `return_order` 💶 | Return delivered items and refund them |
| `cancel_order` 💶 | Cancel unshipped items and release the authorization |
| `create_payment` | Start a payment execution (returns redirect URL if needed) |
| `capture_payment` 💶 | Capture authorized money (full/partial) |
| `refund_payment` 💶 | Refund collected money (full/partial) |
| `cancel_payment` 💶 | Release an authorization |
| `complete_payment` / `pause_payment` | Complete or pause a payment execution |
| `create_fund_split` 💶 | Marketplace fund distribution |
| `create_payment_information` | Record an external payment (POS, cash, other PSP) |
| `refund_payment_information` 💶 | Refund an external payment |

### Prompts and resources

| Name | Purpose |
|---|---|
| `investigate_payment` | Support case: find a payment and explain it in plain language |
| `process_return` | Refund returned items (write access only) |
| `daily_closing` | Daily figures for accounting plus open issues |
| `review_open_authorizations` | Find captures at risk before authorizations expire |
| `pcp://reference/statuses` | Resource explaining statuses, amount fields and payment product ids |

## Safety

| Mechanism | Effect |
|---|---|
| `PCP_ENVIRONMENT=sandbox` (default) | Connects to the PCP pre-production API unless production is set explicitly |
| `MCP_ACCESS_MODE=read` (default) | No mutating tool is exposed at all |
| Per-caller rights | API key: `MCP_API_KEY_ACCESS`; Keycloak: role `patsy_write_general` |
| Preview + `confirm` | Money-moving tools execute nothing without `confirm: true` |
| Server-side checks | Capture ≤ open amount, refund ≤ collected − refunded − chargeback, items in the right status |
| `MCP_MAX_AMOUNT_PER_OPERATION` | Hard limit per operation |
| PCI guard | Raw card data is rejected; only tokens are accepted |
| Tool annotations | `readOnlyHint` / `destructiveHint` let MCP clients ask before calling |
| Audit log | Every executed write is logged as one JSON line (`"audit": true`) with user, tool, arguments (sensitive fields redacted) and outcome |

## Prerequisites

- Node.js 24+ (or Docker only)
- Docker & Docker Compose
- Traefik (as edge router in the target environment)
- PAYONE Commerce Platform API credentials

## Configuration

```bash
cp .env.example .env
```

### Required Variables

| Variable | Description |
|---|---|
| `PCP_API_KEY` | PCP API key |
| `PCP_API_SECRET` | PCP API secret |
| `PCP_MERCHANT_ID` | PCP merchant ID |
| `INTERNAL_API_KEY` and/or `KEYCLOAK_CLIENT_SECRET` | At least one authentication method |

### Optional Variables

| Variable | Default | Description |
|---|---|---|
| `PCP_ENVIRONMENT` | `sandbox` | `sandbox` or `production` |
| `PCP_API_HOST` | per environment | Overrides the host derived from `PCP_ENVIRONMENT` |
| `MCP_ACCESS_MODE` | `read` | `read` or `write`; upper bound for all callers |
| `MCP_API_KEY_ACCESS` | `read` | Rights of callers using `INTERNAL_API_KEY` |
| `MCP_MAX_AMOUNT_PER_OPERATION` | `0` | Max cents per money-moving operation, `0` = unlimited |
| `MCP_REPORT_MAX_RECORDS` | `2000` | Max checkouts loaded per report |
| `MCP_PORT` | `3100` | Container-internal server port |
| `CONTAINER_NAME_PREFIX` | `pcp-mcp` | Docker container name prefix |
| `TRAEFIK_ROUTER_SERVICE` | `pcp-mcp` | Traefik router name |
| `TRAEFIK_HOST_RULE_SERVICE` | `mcp.patsy-dev.payone-office.de` | Traefik host rule |
| `KEYCLOAK_URL` | `https://authorize.patsy-dev.payone-office.de` | Keycloak base URL |
| `KEYCLOAK_REALM` | `patsy` | Keycloak realm |
| `KEYCLOAK_CLIENT_ID` | `pcp-mcp` | Keycloak client ID |
| `KEYCLOAK_CLIENT_SECRET` | _(empty)_ | Enables Keycloak JWT validation |

> **Migration note:** earlier versions always used `https://commerce-api.payone.com`. Existing production deployments must now set `PCP_ENVIRONMENT=production`, and `MCP_ACCESS_MODE=write` plus `MCP_API_KEY_ACCESS=write` if write tools are needed.

## Authentication

Pass a Bearer token:

```
Authorization: Bearer <api-key-or-keycloak-jwt>
```

- **API key**: `INTERNAL_API_KEY`. Rights from `MCP_API_KEY_ACCESS`.
- **Keycloak**: JWT from the configured realm. Write access requires the realm role `patsy_write_general`.

Write access is only granted if `MCP_ACCESS_MODE=write` as well.

## Development

```bash
npm install
npm run dev
```

```bash
npm run typecheck
npm test        # tool tests against a mock PCP API + HTTP tests (auth, rights, parallel requests)
npm run build
npm start
```

## Deployment

### Docker Compose

```bash
cp .env.example .env
cp docker-compose.override.yml.example docker-compose.override.yml
# Edit .env with your credentials
bash service.sh build
bash service.sh run
```

### Service Commands

| Command | Description |
|---|---|
| `bash service.sh build` | Build the container image |
| `bash service.sh rebuild` | Build without cache |
| `bash service.sh run` | Start the container |
| `bash service.sh update` | Pull latest changes, rebuild, and restart |
| `bash service.sh restart` | Restart the container |
| `bash service.sh stop` | Stop and remove the container |

### Verify Deployment

```bash
curl -s https://mcp.patsy-dev.payone-office.de/health
```

Expected response:

```json
{"status":"ok","service":"pcp-mcp","environment":"sandbox","accessMode":"read"}
```

## Usage

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "payone": {
      "type": "http",
      "url": "https://mcp.patsy-dev.payone-office.de/mcp",
      "headers": { "Authorization": "Bearer <your-api-key>" }
    }
  }
}
```

### Tool Call Example

```bash
curl -s -X POST https://mcp.patsy-dev.payone-office.de/mcp \
  -H "Authorization: Bearer <your-api-key>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": { "name": "find_payment", "arguments": { "query": "ORDER-4711" } }
  }'
```

## Project Structure

```
src/
├── index.ts                 # Express server, auth, per-request MCP server
├── config.ts                # Validated configuration (env)
├── server.ts                # MCP server factory (tools depend on caller rights)
├── prompts.ts               # MCP prompts + reference resource
├── auth/
│   ├── keycloak.ts          # Keycloak JWT verification
│   └── token-manager.ts     # Keycloak token lifecycle
├── pcp/
│   ├── client.ts            # SDK clients for one merchant
│   ├── query-builder.ts     # Typed search filters
│   ├── lookup.ts            # Checkout resolution and pagination
│   └── format.ts            # Compact views, amounts, next actions
└── tools/
    ├── common.ts            # Registration, errors, preview, audit, guards
    ├── schemas.ts           # Zod schemas mirroring the PCP models
    ├── search.ts            # find_payment, list/get checkouts and cases
    ├── reports.ts           # report_* tools
    ├── commerce-cases.ts
    ├── checkouts.ts
    ├── payments.ts
    ├── order-management.ts
    └── payment-information.ts
test/
├── mock-pcp.ts              # In-memory PCP API mock
├── tools.test.ts            # Tool behaviour via MCP client
└── http.test.ts             # Auth, rights and concurrency over HTTP
```
