/**
 * CLI Token Registry Checker for Sepolia Layer
 *
 * Invoked via:
 *   pnpm --filter sepolia-layer sepolia:check-registry
 *
 * Verifies that active data/sepolia.tokens.json contains strictly verified,
 * non-null, EIP-55 checksummed addresses with matched chainId.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTokenRegistry } from './registry.ts';
import { CHAIN_ID_SEPOLIA } from './chain.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, '../data');
const ACTIVE_REGISTRY_PATH = path.join(DATA_DIR, 'sepolia.tokens.json');
const TEMPLATE_PATH = path.join(DATA_DIR, 'sepolia.tokens.template.json');

export function runCheckRegistry(): { success: boolean; message: string } {
  console.log(`[Check Registry] Validating Sepolia token registry...`);

  if (!fs.existsSync(ACTIVE_REGISTRY_PATH)) {
    const errorMsg =
      `Active token registry file not found: ${ACTIVE_REGISTRY_PATH}\n` +
      `Safety Rule: Automated agents do not guess or fabricate token addresses.\n` +
      `Please follow MANUAL_STEPS.md [MS-004] to copy "${TEMPLATE_PATH}" to "${ACTIVE_REGISTRY_PATH}" ` +
      `and fill in official issuer-verified EIP-55 checksummed addresses.`;
    return { success: false, message: errorMsg };
  }

  let rawJson: unknown;
  try {
    const fileContent = fs.readFileSync(ACTIVE_REGISTRY_PATH, 'utf-8');
    rawJson = JSON.parse(fileContent);
  } catch (err) {
    return {
      success: false,
      message: `Failed to read or parse JSON from ${ACTIVE_REGISTRY_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const registry = loadTokenRegistry(rawJson, CHAIN_ID_SEPOLIA);
    const tokens = registry.toArray();

    if (tokens.length === 0) {
      return { success: false, message: 'Registry is empty. At least one token entry is required.' };
    }

    console.log(`[Check Registry] Successfully validated ${tokens.length} tokens for Sepolia (${CHAIN_ID_SEPOLIA}):`);
    for (const t of tokens) {
      console.log(`  - ${t.symbol.padEnd(6)} | Decimals: ${t.decimals.toString().padStart(2)} | Address: ${t.address} | Source: ${t.sourceNote}`);
    }

    return {
      success: true,
      message: `Token registry validation passed: all ${tokens.length} token entries are verified, EIP-55 checksummed, and chainId matched.`,
    };
  } catch (err) {
    return {
      success: false,
      message: `Token registry validation failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// Standalone execution
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  const result = runCheckRegistry();
  if (result.success) {
    console.log(`\nSUCCESS: ${result.message}`);
    process.exit(0);
  } else {
    console.error(`\nFAILURE: ${result.message}`);
    process.exit(1);
  }
}

