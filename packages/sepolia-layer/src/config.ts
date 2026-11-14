/**
 * Artifact and Deployment Configuration for Sepolia Layer
 *
 * Scope & Safety:
 * - Read-only reference to compiled OutcomeAssertions artifact.
 * - Pinned CREATE2 factory: 0x4e59b44847b379578588920cA78FbF26c0B4956C (EIP-2470 Singleton).
 * - Fixed salt: keccak256("ef-access-layer.OutcomeAssertions.v1").
 * - Chain allowlist: strictly 31337 and 11155111.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCreate2Address, keccak256, type Address, type Hex } from 'viem';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Relative paths to repository root artifacts
const REPO_ROOT = path.resolve(__dirname, '../../../');
export const ASSERTIONS_ARTIFACT_REL_PATH = 'out/OutcomeAssertions.sol/OutcomeAssertions.json';
export const ASSERTIONS_SOURCE_REL_PATH = 'packages/assertions/contracts/OutcomeAssertions.sol';

export const OUTCOME_ASSERTIONS_ARTIFACT_PATH = path.join(REPO_ROOT, ASSERTIONS_ARTIFACT_REL_PATH);
export const OUTCOME_ASSERTIONS_SOURCE_PATH = path.join(REPO_ROOT, ASSERTIONS_SOURCE_REL_PATH);
export const OUTCOME_ASSERTIONS_FALLBACK_ARTIFACT_PATH = path.resolve(
  __dirname,
  '../data/OutcomeAssertions.artifact.json'
);

/**
 * Canonical EIP-2470 Singleton Factory address across all EVM chains.
 */
export const CANONICAL_CREATE2_FACTORY: Address =
  '0x4e59b44847b379578588920cA78FbF26c0B4956C';

/**
 * Fixed salt for OutcomeAssertions deployment (§5.9.8).
 */
export const OUTCOME_ASSERTIONS_SALT: Hex = keccak256(
  new TextEncoder().encode('ef-access-layer.OutcomeAssertions.v1')
);

export interface ContractArtifact {
  readonly abi: readonly unknown[];
  readonly bytecode: {
    readonly object: Hex;
  };
  readonly deployedBytecode: {
    readonly object: Hex;
  };
}

/**
 * Loads the compiled OutcomeAssertions artifact.
 * Returns null if the artifact does not exist (UNVERIFIED state).
 */
export function getOutcomeAssertionsArtifact(): ContractArtifact | null {
  const targetPath = fs.existsSync(OUTCOME_ASSERTIONS_ARTIFACT_PATH)
    ? OUTCOME_ASSERTIONS_ARTIFACT_PATH
    : fs.existsSync(OUTCOME_ASSERTIONS_FALLBACK_ARTIFACT_PATH)
    ? OUTCOME_ASSERTIONS_FALLBACK_ARTIFACT_PATH
    : null;

  if (!targetPath) {
    return null;
  }
  try {
    const raw = fs.readFileSync(targetPath, 'utf-8');
    return JSON.parse(raw) as ContractArtifact;
  } catch {
    return null;
  }
}

/**
 * Computes the deterministic CREATE2 address for OutcomeAssertions using
 * the canonical singleton factory, fixed salt, and creation bytecode.
 */
export function predictOutcomeAssertionsAddress(creationBytecode: Hex): Address {
  return getCreate2Address({
    from: CANONICAL_CREATE2_FACTORY,
    salt: OUTCOME_ASSERTIONS_SALT,
    bytecode: creationBytecode,
  });
}
