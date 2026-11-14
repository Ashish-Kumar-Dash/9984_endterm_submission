/**
 * Deployment Configuration and Verification Loader for Sepolia Layer
 *
 * Enforces:
 * - Refusal of null or missing deployment entries (template protection).
 * - Chain ID strictly within [31337, 11155111].
 * - Strict prohibition of Mainnet (chainId 1).
 * - Code existence check when an EIP-1193 provider is supplied.
 * - EIP-55 checksummed addresses for all contracts.
 */

import fs from 'node:fs';
import { getAddress, isAddress, keccak256, type Address, type Hex } from 'viem';
import { z } from 'zod';
import type { EIP1193Provider } from './capabilities.ts';
import { ALLOWED_CHAIN_IDS } from './chain.ts';

export const DeploymentRecordSchema = z.object({
  address: z
    .string()
    .refine((val) => isAddress(val, { strict: false }), {
      message: 'Invalid Ethereum address format',
    })
    .transform((val) => getAddress(val) as Address),
  txHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'Invalid 32-byte transaction hash')
    .optional(),
  deployer: z
    .string()
    .refine((val) => isAddress(val, { strict: false }), {
      message: 'Invalid deployer address format',
    })
    .transform((val) => getAddress(val) as Address)
    .optional(),
  factory: z
    .string()
    .refine((val) => isAddress(val, { strict: false }), {
      message: 'Invalid factory address format',
    })
    .transform((val) => getAddress(val) as Address)
    .optional(),
  salt: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'Invalid 32-byte salt')
    .optional(),
  codeHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'Invalid 32-byte code hash')
    .optional(),
  verified: z.boolean().optional(),
  source: z.string().optional(),
});

export type DeploymentRecord = z.infer<typeof DeploymentRecordSchema>;

export const DeploymentManifestSchema = z.object({
  chainId: z.number().int().positive(),
  contracts: z.record(z.string(), DeploymentRecordSchema),
});

export type DeploymentManifest = z.infer<typeof DeploymentManifestSchema>;

/**
 * Recursively scans an object to detect null values.
 */
function containsNullValue(obj: unknown): boolean {
  if (obj === null) {
    return true;
  }
  if (typeof obj !== 'object' || obj === undefined) {
    return false;
  }
  for (const value of Object.values(obj as Record<string, unknown>)) {
    if (value === null) {
      return true;
    }
    if (typeof value === 'object' && containsNullValue(value)) {
      return true;
    }
  }
  return false;
}

export interface LoadDeploymentsOptions {
  provider?: EIP1193Provider;
}

/**
 * Validates and loads a deployment manifest.
 *
 * Refuses:
 * - Any record containing null fields (such as template files).
 * - Wrong chainId or chainId mismatch.
 * - Mainnet chainId (1).
 * - Contracts with no deployed code when a provider is supplied.
 */
export async function loadDeployments(
  data: unknown,
  expectedChainId: number,
  options?: LoadDeploymentsOptions
): Promise<DeploymentManifest> {
  // Prohibit Mainnet (1) unconditionally
  if (expectedChainId === 1) {
    throw new Error('Chain ID 1 (Ethereum Mainnet) is prohibited by safety rules');
  }

  // Validate expectedChainId against allowlist
  if (!ALLOWED_CHAIN_IDS.includes(expectedChainId as 31337 | 11155111)) {
    throw new Error(
      `Unsupported chain ID: ${expectedChainId}. Allowed chains: ${ALLOWED_CHAIN_IDS.join(', ')}.`
    );
  }

  if (data === null || data === undefined || typeof data !== 'object') {
    throw new Error('Deployment data must be a non-null object');
  }

  // Check for null values anywhere in the structure (protects against template placeholders)
  if (containsNullValue(data)) {
    throw new Error(
      'Deployment data contains null entries or addresses; template must be populated with verified deployed contract addresses'
    );
  }

  // Normalize structure: support either { chainId, contracts: { ... } } or { chainId, ...contracts }
  const rawObj = data as Record<string, unknown>;
  let normalizedContracts: Record<string, unknown> = {};

  if (rawObj.contracts && typeof rawObj.contracts === 'object' && !Array.isArray(rawObj.contracts)) {
    normalizedContracts = rawObj.contracts as Record<string, unknown>;
  } else {
    for (const [key, value] of Object.entries(rawObj)) {
      if (key !== 'chainId' && typeof value === 'object' && value !== null) {
        normalizedContracts[key] = value;
      }
    }
  }

  const rawChainId = rawObj.chainId;
  if (typeof rawChainId !== 'number') {
    throw new Error('Deployment data is missing valid numeric chainId');
  }

  if (rawChainId === 1) {
    throw new Error('Chain ID 1 (Ethereum Mainnet) is prohibited by safety rules');
  }

  if (rawChainId !== expectedChainId) {
    throw new Error(
      `Chain ID mismatch: expected ${expectedChainId}, got ${rawChainId}`
    );
  }

  if (Object.keys(normalizedContracts).length === 0) {
    throw new Error('Deployment manifest contains no contract entries');
  }

  // Parse through Zod schema
  const parsed = DeploymentManifestSchema.parse({
    chainId: rawChainId,
    contracts: normalizedContracts,
  });

  // Verify code existence if provider is supplied
  if (options?.provider) {
    for (const [contractName, record] of Object.entries(parsed.contracts)) {
      let code: string;
      try {
        code = (await options.provider.request({
          method: 'eth_getCode',
          params: [record.address, 'latest'],
        })) as string;
      } catch (err) {
        throw new Error(
          `Failed to fetch code for contract ${contractName} at ${record.address}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }

      if (!code || code === '0x' || code === '0x0') {
        throw new Error(
          `Contract ${contractName} at ${record.address} has no deployed bytecode on chain ${expectedChainId}`
        );
      }

      if (record.codeHash) {
        const computedHash = keccak256(code as Hex);
        if (computedHash.toLowerCase() !== record.codeHash.toLowerCase()) {
          throw new Error(
            `Contract ${contractName} code hash mismatch: expected ${record.codeHash}, got ${computedHash}`
          );
        }
      }
    }
  }

  return parsed;
}

/**
 * Loads deployments from a JSON file path.
 */
export async function loadDeploymentsFromFile(
  filePath: string,
  expectedChainId: number,
  options?: LoadDeploymentsOptions
): Promise<DeploymentManifest> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Deployment file not found at path: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse deployment JSON at ${filePath}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return loadDeployments(parsed, expectedChainId, options);
}
