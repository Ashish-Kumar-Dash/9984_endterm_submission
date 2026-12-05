# Using `@acl/mcp-gateway` with Claude Code, Cursor, and Codex

`@acl/mcp-gateway` is a **zero-authority MCP stdio server** that lets external AI coding agents (Claude Code, Cursor, Codex) propose Ethereum transfers to the local Heimdall app without holding keys, approving transactions, or signing.

Every proposal enters the orchestrator tagged as `AGENT_PROPOSED` (`untrusted: true`), passes deterministic validation (`@acl/sanitizer`, `@acl/lookalike`, `@acl/policy`, `@acl/builder`, `@acl/verifier`), and stops at `AWAITING_CONFIRM` until **the user** explicitly confirms or rejects it in the `@acl/ui` web interface.

---

## 1. Prerequisites

- **Node.js 24.15 or newer, below 27** (`engines` in `package.json`; required to run the TypeScript `.ts` entry points directly)
- **Foundry (`anvil`, `cast`)** if testing on a local Anvil chain (`31337`)

---

## 2. Start the Wallet Stack & MCP Bridge

The `@acl/ui` API server (`packages/ui/src/server.ts`) automatically starts the loopback MCP proposal bridge (`startProposalBridgeServer`) on `127.0.0.1:43123` (configurable via `ACL_GATEWAY_PORT`).

### Option A: Local Anvil (`chainId: 31337`, no LLM needed for MCP proposals)

1. **Terminal 1 — Start Anvil:**
   ```bash
   pnpm anvil
   ```

2. **Terminal 2 — Deploy test tokens & start the UI API server + MCP bridge:**
   ```bash
   pnpm anvil:setup
   ACL_GATEWAY_TOKEN=my-local-gateway-token node --conditions=acl-test-build packages/ui/src/server.ts anvil --stub
   ```
   - Omit `--stub` to use the chat box with a local model as well (`llama-server` or Ollama configured in `.env`).
   - A fixed `ACL_GATEWAY_TOKEN` keeps the MCP client configuration valid across server restarts. If it is omitted, `server.ts` generates a random token per launch and prints `ACL_GATEWAY_SINK_URL` and `ACL_GATEWAY_SINK_TOKEN` to stdout.

3. **Terminal 3 — Start the React UI:**
   ```bash
   pnpm app:ui
   ```
   Open the `http://127.0.0.1:5173/#token=...` link printed by Terminal 2.

### Option B: Sepolia with MetaMask (`chainId: 11155111`)

1. Start the API server + MCP bridge on Sepolia:
   ```bash
   ACL_GATEWAY_TOKEN=my-local-gateway-token node packages/ui/src/server.ts sepolia --stub
   ```
2. Start the React UI (`pnpm app:ui`), open the printed `#token=...` URL, and press **Connect wallet**.
   *(Before MetaMask is connected, `prepare_transfer` fails closed with `WALLET_NOT_CONNECTED`.)*

---

## 3. Connecting an AI coding agent

All MCP clients spawn `packages/mcp-gateway/src/index.ts` over **stdio** (`stdout` is strictly reserved for JSON-RPC 2.0 frames; diagnostics go to `stderr`).

### Claude Code

Add a `.mcp.json` file in the root of the project where you run Claude Code. Replace `/abs/path/to/repo` with the absolute
path of your clone of this repository (the folder `git clone` created, `9984_endterm_submission` by default), and use
`"11155111"` for Sepolia:

```json
{
  "mcpServers": {
    "acl-wallet": {
      "command": "node",
      "args": ["/abs/path/to/repo/source/packages/mcp-gateway/src/index.ts"],
      "env": {
        "ACL_GATEWAY_SINK_URL": "http://127.0.0.1:43123",
        "ACL_GATEWAY_SINK_TOKEN": "my-local-gateway-token",
        "ACL_GATEWAY_CHAIN_ID": "31337"
      }
    }
  }
}
```

Alternatively, register it with the Claude Code CLI:

```bash
claude mcp add acl-wallet \
  -e ACL_GATEWAY_SINK_URL=http://127.0.0.1:43123 \
  -e ACL_GATEWAY_SINK_TOKEN=my-local-gateway-token \
  -e ACL_GATEWAY_CHAIN_ID=31337 \
  -- node /abs/path/to/repo/source/packages/mcp-gateway/src/index.ts
```

### Cursor

Add the same `mcpServers` block to `.cursor/mcp.json` (project-level) or `~/.cursor/mcp.json` (global), then enable `acl-wallet` in Cursor's MCP settings.

### Codex

Add an `acl-wallet` MCP server entry in `~/.codex/config.toml`:

```toml
[mcp_servers.acl-wallet]
command = "node"
args = ["/abs/path/to/repo/source/packages/mcp-gateway/src/index.ts"]

[mcp_servers.acl-wallet.env]
ACL_GATEWAY_SINK_URL = "http://127.0.0.1:43123"
ACL_GATEWAY_SINK_TOKEN = "my-local-gateway-token"
ACL_GATEWAY_CHAIN_ID = "31337"
```

---

## 4. End-to-End Flow

Once the client is connected, prompt the agent (for example: *"Send 0.05 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8"*):

1. **`list_capabilities`**: The agent discovers supported chains (`31337`, `11155111`), supported tokens (`ETH` and the network registry's `USDC`, `WETH`, `USDT`, `DAI`, `LINK`, `UNI`; `prepare_transfer` accepts exactly the advertised set), and sees it has no signing or approval authority.
2. **`prepare_transfer`**:
   - Validates `0x` recipient format (ENS names are rejected with `ENS_UNSUPPORTED`), token/chain support, exact decimal precision, secrets (`@acl/sanitizer`), look-alikes (`@acl/lookalike`), and policy limits (`@acl/policy`).
   - Sends the proposal over loopback HTTP (`x-acl-gateway-token`) to `server.ts`, which queues it via `Orchestrator.submitProposal()` and returns `{ request_id, status: "AWAITING_CONFIRM" }`.
   - The app then applies the user's own limits, contacts and history, which the gateway never sees. A proposal those checks stop is **held**, not refused (`OrchestratorProposalSink`): the agent gets the same `AWAITING_CONFIRM`, and later `EXPIRED` (or `REJECTED` if the user dismisses it), exactly as for a proposal the user never answers. The user sees it marked "stopped by your settings (the agent was not told)", and it can never be confirmed. Before that change it returned `SUBMIT_FAILED`, which let an agent binary-search the user's limits.
   - One request runs at a time. A proposal sent while a request is running is refused with `BUSY` and must be sent again after that request finishes. While a proposal is being prepared, the UI's own requests are refused (409) in the same way.
3. **Human confirmation in `@acl/ui`**:
   - The UI polls `/api/proposals`, displays the proposal in the chat thread with its `RenderModel`, explicit `AGENT_PROPOSED` taint warning (`REQUIRE_EXPLICIT_TAINT_CONFIRM`), and audit trace.
   - Press **Sign** (on Anvil, `AnvilTestSigner` signs) or **Sign in MetaMask** (Sepolia), or **Reject**.
4. **`get_request_status`**: The agent can poll `get_request_status(request_id)` to observe `AWAITING_CONFIRM`, `SENT_TO_WALLET`, `REJECTED`, `DENIED`, or `EXPIRED`. A held proposal never reports `DENIED`: what stopped it is for the user only.

---

## 5. Security Boundaries & Current Limits

- **Zero agent authority**: There is no `sign`, `approve`, or raw RPC tool. `ALLOW_AUTO` is never permitted for `AGENT_PROPOSED` requests (R3/R9).
- **Loopback + token isolation**: The HTTP proposal bridge binds `127.0.0.1` only, validates `x-acl-gateway-token` with constant-time comparison, and exposes only submit (`/proposals`), status (`/proposals/status`) and the read-only lookup behind `explain_tx` (`/explain`); there is no confirm route.
- **Rate limiting**: The bridge enforces a server-side rate limit (default 30 proposals per 60 seconds) that persists even if the MCP stdio process restarts.
- **Daily budget**: `prepare_transfer` refuses (R4) a proposal that would take the agent past its rolling 24-hour
  allowance per token (`TokenLimits.daily`, default the hard cap). Proposals still waiting or sent count; ones the user
  rejected, that expired or that the app denied give their amount back. This is an early check held in the gateway's
  memory (a restart starts a new window); the binding limit is the user's own daily limit, which the app checks on every
  proposal against what was actually sent in the last 24 hours (also a rolling window).
- **The gateway's own early checks use built-in values, not the user's settings**: the stdio entry point
  (`packages/mcp-gateway/src/index.ts`) passes no limits and no contacts, so `prepare_transfer`'s first policy check
  runs with the defaults in `gateway.ts` (for example 1 ETH per transaction and a 10 ETH hard cap, 100 and 1,000 USDC)
  and its look-alike check knows one built-in contact. The user's own limits, contacts and preferences are applied by the app
  when the proposal reaches the orchestrator.
- **Current stubs / limits**:
  - `explain_tx` looks the hash up on the app's own node and returns the fields the verifier decodes (action, from, to,
    amount, risk flags). No model is called; any decoded text that is not an address, a number or the action label is
    withheld. Without the app it answers `WALLET_NOT_CONNECTED`.
  - ENS names are rejected (`ENS_UNSUPPORTED`); pass `0x` addresses.
