/**
 * Helios Light Client Configuration & Validation (Sepolia)
 *
 * Architecture references: §5.14, §5.15 (v2.1 M4):
 * - Light client verifies execution data against Ethereum consensus layer.
 * - Requires consensus endpoint, execution RPC, and weak-subjectivity checkpoint.
 * - Checkpoint MUST NOT be missing; validation refuses startup if checkpoint is empty.
 * - Pinned version field recorded for build-time provenance.
 * - UNVERIFIED Status: Helios Sepolia consensus sync support is marked UNVERIFIED
 *   until empirically confirmed with sync committee proofs from live logs.
 */

import { SEPOLIA_CHAIN_ID, ALLOWED_CHAIN_IDS } from './chain.ts';

export const PINNED_HELIOS_VERSION = '0.7.0' as const;

/**
 * Notice: While Helios Mainnet light-client verification is verified,
 * Helios support for Sepolia consensus (sync committees and fork transitions)
 * is marked UNVERIFIED per architecture §5.14 until confirmed from the pinned release.
 */
export const HELIOS_SEPOLIA_SUPPORT_STATUS = 'UNVERIFIED' as const;

export class HeliosConfigValidationError extends Error {
  constructor(message: string) {
    super(`HeliosConfigValidationError: ${message}`);
    this.name = 'HeliosConfigValidationError';
  }
}

export interface HeliosConfig {
  readonly network: 'sepolia' | 'anvil';
  readonly chainId: number;
  readonly consensusRpcUrl: string;
  readonly executionRpcUrl: string;
  readonly checkpoint: string;
  readonly internalRpcPort: number;
  readonly pinnedVersion: string;
  readonly supportStatus: 'UNVERIFIED' | 'VERIFIED';
}

export interface HeliosEnvOptions {
  readonly consensusRpcUrl?: string;
  readonly executionRpcUrl?: string;
  readonly checkpoint?: string;
  readonly internalRpcPort?: number;
  readonly network?: 'sepolia' | 'anvil';
  readonly chainId?: number;
}

/**
 * Reads Helios configuration from environment variables or provided options.
 */
export function loadHeliosConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): HeliosConfig {
  const consensusRpcUrl =
    env.SEPOLIA_CONSENSUS_RPC_URL ||
    env.HELIOS_CONSENSUS_RPC_URL ||
    '';

  const executionRpcUrl =
    env.SEPOLIA_RPC_URL ||
    env.HELIOS_EXECUTION_RPC_URL ||
    '';

  const checkpoint =
    env.SEPOLIA_CHECKPOINT ||
    env.HELIOS_CHECKPOINT ||
    '';

  const internalRpcPort =
    Number(env.HELIOS_INTERNAL_PORT) ||
    8546;

  return {
    network: 'sepolia',
    chainId: SEPOLIA_CHAIN_ID,
    consensusRpcUrl,
    executionRpcUrl,
    checkpoint,
    internalRpcPort,
    pinnedVersion: PINNED_HELIOS_VERSION,
    supportStatus: HELIOS_SEPOLIA_SUPPORT_STATUS,
  };
}

/**
 * Validates Helios configuration.
 *
 * Enforces:
 * - Refusal of missing or whitespace-only weak-subjectivity checkpoint.
 * - Strict 32-byte hex format for checkpoint hash.
 * - Non-empty consensus and execution RPC endpoints.
 * - Strict prohibition of Mainnet (Chain ID 1).
 * - Chain ID strictly within [31337, 11155111].
 */
export function validateHeliosConfig(config: HeliosConfig): void {
  // Prohibit Ethereum Mainnet
  if (config.chainId === 1) {
    throw new HeliosConfigValidationError(
      'Chain ID 1 (Ethereum Mainnet) is prohibited by safety rules'
    );
  }

  // Validate allowed chain IDs
  if (!ALLOWED_CHAIN_IDS.includes(config.chainId as 31337 | 11155111)) {
    throw new HeliosConfigValidationError(
      `Unsupported chain ID: ${config.chainId}. Allowed chains: ${ALLOWED_CHAIN_IDS.join(', ')}.`
    );
  }

  // Enforce required checkpoint
  if (!config.checkpoint || config.checkpoint.trim() === '') {
    throw new HeliosConfigValidationError(
      'Missing weak-subjectivity checkpoint. Helios refuses to start without a pinned trusted block root checkpoint.'
    );
  }

  // Checkpoint must be 32-byte hex hash (0x + 64 hex characters)
  if (!/^0x[0-9a-fA-F]{64}$/.test(config.checkpoint.trim())) {
    throw new HeliosConfigValidationError(
      `Invalid checkpoint format: "${config.checkpoint}". Must be a 32-byte hex string (0x followed by 64 hex characters).`
    );
  }

  // Enforce required consensus RPC
  if (!config.consensusRpcUrl || config.consensusRpcUrl.trim() === '') {
    throw new HeliosConfigValidationError(
      'Missing consensus RPC endpoint (SEPOLIA_CONSENSUS_RPC_URL). Helios requires a Beacon API endpoint to verify state proofs.'
    );
  }

  // Enforce required execution RPC
  if (!config.executionRpcUrl || config.executionRpcUrl.trim() === '') {
    throw new HeliosConfigValidationError(
      'Missing execution RPC endpoint (SEPOLIA_RPC_URL). Helios requires an upstream execution node to fetch calldata and receipts.'
    );
  }
}

/**
 * Builds the exact CLI flags to launch the pinned Helios binary on the internal port.
 */
export function buildHeliosCliArgs(config: HeliosConfig): string[] {
  validateHeliosConfig(config);

  return [
    '--network',
    config.network,
    '--consensus-rpc',
    config.consensusRpcUrl,
    '--execution-rpc',
    config.executionRpcUrl,
    '--checkpoint',
    config.checkpoint,
    '--rpc-port',
    String(config.internalRpcPort),
    '--rpc-bind-ip',
    '127.0.0.1',
  ];
}
