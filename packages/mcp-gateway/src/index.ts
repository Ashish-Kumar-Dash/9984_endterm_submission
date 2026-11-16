#!/usr/bin/env node
/**
 * Stdio entry point for @acl/mcp-gateway.
 *
 * Invariant (MCP stdio framing):
 * stdout is STRICTLY reserved for framed JSON-RPC 2.0 messages.
 * All diagnostics and error traces MUST go to stderr (console.error) only.
 */
import { SUPPORTED_NETWORKS } from '@acl/config';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AclWalletGateway } from './gateway.ts';
import { HttpProposalSink } from './http-sink.ts';

async function main() {
  // Diagnostic to stderr only
  console.error('[ACL MCP Gateway] Starting Zero-Authority Wallet Guard over stdio...');

  const sinkUrl = process.env.ACL_GATEWAY_SINK_URL;
  const sinkToken = process.env.ACL_GATEWAY_SINK_TOKEN;
  const rawChainId = process.env.ACL_GATEWAY_CHAIN_ID;
  const configuredChainId = rawChainId === undefined ? 31337 : Number(rawChainId);
  if (!Number.isInteger(configuredChainId) || !SUPPORTED_NETWORKS[configuredChainId]) {
    throw new Error(`Invalid ACL_GATEWAY_CHAIN_ID: ${String(rawChainId)}`);
  }

  const sink = sinkUrl && sinkToken ? new HttpProposalSink({ url: sinkUrl, token: sinkToken }) : undefined;
  if (!sink) {
    console.error('[ACL MCP Gateway] No ACL_GATEWAY_SINK_URL/ACL_GATEWAY_SINK_TOKEN set; prepare_transfer will fail closed (WALLET_NOT_CONNECTED).');
  }

  const gateway = new AclWalletGateway({ sink, configuredChainId });
  const transport = new StdioServerTransport();

  await gateway.server.connect(transport);
  console.error('[ACL MCP Gateway] Connected to stdio transport. Ready for client handshake.');
}

main().catch((err) => {
  console.error('[ACL MCP Gateway] Fatal error:', err);
  process.exit(1);
});

