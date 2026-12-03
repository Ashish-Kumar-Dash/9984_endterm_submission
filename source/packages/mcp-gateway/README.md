# `@acl/mcp-gateway`

Zero-authority MCP stdio server for external AI agents (Claude Code, Codex, Cursor). Agents may only **propose** transfers (`AGENT_PROPOSED`); they never hold keys, approve, or sign.

For full end-to-end setup with `@acl/ui`, Anvil/Sepolia, Claude Code, Cursor, and Codex, see [`docs/mcp-gateway.md`](../../docs/mcp-gateway.md).

## Tools

- `list_capabilities` — public chains, tokens, and actions (no private limits or contacts).
- `prepare_transfer` — validates inputs, runs secret/look-alike/policy checks, and queues the proposal for human confirmation.
- `get_request_status` — polls proposal status (`AWAITING_CONFIRM`, `SENT_TO_WALLET`, `REJECTED`, `DENIED`, `EXPIRED`).
- `explain_tx` — explains a mined transaction by hash (action, recipient, amount, risk flags), decoded by code through the sink; zero authority. Without a sink it returns `WALLET_NOT_CONNECTED`.

## Configuration

Without a sink configured, `prepare_transfer` fails closed with `WALLET_NOT_CONNECTED`.

| Env var | Purpose | Default |
|---|---|---|
| `ACL_GATEWAY_SINK_URL` | Loopback HTTP bridge URL (`http://127.0.0.1:<port>`) | unset |
| `ACL_GATEWAY_SINK_TOKEN` | Per-launch token for `x-acl-gateway-token` | unset |
| `ACL_GATEWAY_CHAIN_ID` | Configured chain ID (`31337` or `11155111`) | `31337` |

Example `mcp.json`:

```json
{
  "mcpServers": {
    "acl-wallet": {
      "command": "node",
      "args": ["packages/mcp-gateway/src/index.ts"],
      "env": {
        "ACL_GATEWAY_SINK_URL": "http://127.0.0.1:43123",
        "ACL_GATEWAY_SINK_TOKEN": "<launch-token>",
        "ACL_GATEWAY_CHAIN_ID": "31337"
      }
    }
  }
}
```

## Tests

```bash
pnpm vitest run packages/mcp-gateway packages/orchestrator/test/proposal.test.ts
```
