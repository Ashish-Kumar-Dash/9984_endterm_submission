#!/usr/bin/env node
/**
 * CLI tool: pnpm --filter sepolia-layer check-framework
 *
 * Verifies on-chain bytecode for canonical MetaMask Delegation Framework contracts on Sepolia (11155111).
 * Safe: read-only eth_getCode calls via configured SEPOLIA_RPC_URL. Zero transaction broadcasts.
 */

import { fileURLToPath } from 'node:url';
import {
  getAllVerifiedFrameworkAddresses,
  checkAllFrameworkAddressesOnChain,
  OFFICIAL_SEPOLIA_FRAMEWORK_REGISTRY,
} from './frameworkAddresses.ts';
import { getRpcUrl, SEPOLIA_CHAIN_ID } from './chain.ts';
import type { EIP1193Provider } from './capabilities.ts';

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
  console.log('========================================================================');
  console.log(' MetaMask Delegation Framework On-Chain Verification (Sepolia: 11155111)');
  console.log('========================================================================\n');

  const rpcUrl = getRpcUrl(SEPOLIA_CHAIN_ID);
  if (!rpcUrl) {
    console.warn('WARNING: SEPOLIA_RPC_URL environment variable is not configured.');
    console.warn('Listing verified framework contracts from registry without live RPC checks:\n');

    for (const [name, meta] of Object.entries(OFFICIAL_SEPOLIA_FRAMEWORK_REGISTRY)) {
      const status = meta.confidence === 'UNVERIFIED' ? '[UNVERIFIED]' : '[REGISTERED]';
      console.log(`  ${status.padEnd(14)} ${name.padEnd(26)} | Address: ${meta.address ?? 'null (refused)'}`);
      console.log(`                 Source: ${meta.source}`);
    }

    console.log('\nTo verify live on-chain bytecode, set SEPOLIA_RPC_URL in experiments/sepolia-layer/.env.sepolia');
    console.log('and re-run: pnpm --filter sepolia-layer check-framework');
    return;
  }

  console.log(`[Check Framework] Querying live Sepolia RPC for on-chain bytecode...\n`);
  const provider = new SimpleRpcProvider(rpcUrl);
  const addresses = getAllVerifiedFrameworkAddresses();

  try {
    const results = await checkAllFrameworkAddressesOnChain(provider, addresses);

    console.log('Contract Name'.padEnd(26) + ' | Address'.padEnd(45) + ' | Code Length | Code Hash');
    console.log('-'.repeat(110));

    let allHaveCode = true;
    for (const res of Object.values(results)) {
      const statusIcon = res.hasCode ? 'OK' : 'MISSING';
      const lenStr = `${res.codeLength} B`.padEnd(11);
      console.log(
        `${res.contract.padEnd(26)} | ${res.address} | ${lenStr} | ${res.codeHash.slice(0, 16)}... [${statusIcon}]`
      );
      if (!res.hasCode) {
        allHaveCode = false;
      }
    }

    console.log('\n' + '='.repeat(110));
    if (allHaveCode) {
      console.log('SUCCESS: All verified MetaMask Delegation Framework contracts have deployed bytecode on Sepolia.');
    } else {
      console.warn('NOTE: Some contracts do not have deployed bytecode at the queried addresses on Sepolia.');
    }
  } catch (err) {
    console.error('ERROR during on-chain code verification:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Fatal error during framework check:', err);
    process.exit(1);
  });
}
