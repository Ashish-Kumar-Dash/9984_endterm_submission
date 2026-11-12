#!/usr/bin/env node
/**
 * Stdio entry point for @acl/mcp-gateway.
 *
 * Invariant (MCP stdio framing):
 * stdout is STRICTLY reserved for framed JSON-RPC 2.0 messages.
 * All diagnostics and error traces MUST go to stderr (console.error) only.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AclWalletGateway } from './gateway.ts';

async function main() {
  // Diagnostic to stderr only
  console.error('[ACL MCP Gateway] Starting Zero-Authority Wallet Guard over stdio...');

  const gateway = new AclWalletGateway();
  const transport = new StdioServerTransport();

  await gateway.server.connect(transport);
  console.error('[ACL MCP Gateway] Connected to stdio transport. Ready for client handshake.');
}

main().catch((err) => {
  console.error('[ACL MCP Gateway] Fatal error:', err);
  process.exit(1);
});

