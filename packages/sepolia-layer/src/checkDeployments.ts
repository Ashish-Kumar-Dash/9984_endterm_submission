#!/usr/bin/env node
/**
 * CLI tool: pnpm --filter sepolia-layer sepolia:check-deployments
 *
 * Validates the Sepolia deployment manifest against Zod schema,
 * checks for template null entries, and if RPC is configured, verifies on-chain code existence.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeployments, type DeploymentManifest } from './deployments.ts';
import { getRpcUrl, SEPOLIA_CHAIN_ID } from './chain.ts';
import type { EIP1193Provider } from './capabilities.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEPLOYMENTS_DIR = path.resolve(__dirname, '../deployments');
const TEMPLATE_PATH = path.join(DEPLOYMENTS_DIR, 'sepolia.template.json');
const ACTIVE_DEPLOYMENTS_PATH = path.join(DEPLOYMENTS_DIR, 'sepolia.json');

class SimpleRpcProvider implements EIP1193Provider {
  private readonly rpcUrl: string;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  async request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: args.method,
        params: args.params ?? [],
      }),
    });
    if (!res.ok) {
      throw new Error(`RPC HTTP error: ${res.status} ${res.statusText}`);
    }
    const data = (await res.json()) as { error?: { message: string }; result?: unknown };
    if (data.error) {
      throw new Error(`RPC JSON error: ${data.error.message}`);
    }
    return data.result;
  }
}

async function main(): Promise<void> {
  console.log('[Check Deployments] Validating Sepolia deployment records...');

  if (!fs.existsSync(ACTIVE_DEPLOYMENTS_PATH)) {
    console.error(
      `ERROR: Active deployment file does not exist at ${ACTIVE_DEPLOYMENTS_PATH}.\n` +
      `Copy ${TEMPLATE_PATH} to ${ACTIVE_DEPLOYMENTS_PATH} and populate after running RUNBOOK.md.\n` +
      `See docs/sepolia/MANUAL_STEPS.md [MS-005] & [MS-006].`
    );
    process.exit(1);
  }

  const rawJson = fs.readFileSync(ACTIVE_DEPLOYMENTS_PATH, 'utf-8');
  let data: unknown;
  try {
    data = JSON.parse(rawJson);
  } catch (err) {
    console.error(`ERROR: Invalid JSON in ${ACTIVE_DEPLOYMENTS_PATH}:`, err);
    process.exit(1);
  }

  let provider: EIP1193Provider | undefined;
  const rpcUrl = getRpcUrl(SEPOLIA_CHAIN_ID);
  if (rpcUrl) {
    console.log(`[Check Deployments] Querying on-chain code via configured RPC endpoint...`);
    provider = new SimpleRpcProvider(rpcUrl);
  } else {
    console.log(`[Check Deployments] SEPOLIA_RPC_URL not set in env; performing offline schema & address format validation.`);
  }

  try {
    const manifest: DeploymentManifest = await loadDeployments(data, SEPOLIA_CHAIN_ID, { provider });
    console.log(`[Check Deployments] Successfully validated deployments for Sepolia (${manifest.chainId}):`);
    for (const [name, rec] of Object.entries(manifest.contracts)) {
      console.log(`  - ${name.padEnd(20)} | Address: ${rec.address} | Verified: ${rec.verified ?? false}`);
    }
    console.log('\nSUCCESS: Sepolia deployment manifest is valid.');
  } catch (err) {
    console.error(`ERROR: Deployment check failed:`, err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Fatal error during deployment check:', err);
    process.exit(1);
  });
}
