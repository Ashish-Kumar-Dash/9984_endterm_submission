/**
 * MetaMask Delegation Framework Address Resolution & On-Chain Code Verification
 *
 * Enforces:
 * - Runtime resolution from pinned @metamask/smart-accounts-kit (or @metamask/delegation-deployments) if present.
 * - Resolution of verified addresses from official MetaMask documentation & repository configurations.
 * - Strict throwing of UnverifiedFrameworkContractError for any unverified or missing contract.
 * - On-chain bytecode verification helper via eth_getCode.
 * - Strict prohibition of Ethereum Mainnet (Chain ID 1).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress, keccak256, type Address, type Hex } from 'viem';
import type { EIP1193Provider } from './capabilities.ts';
import { SEPOLIA_CHAIN_ID, ALLOWED_CHAIN_IDS } from './chain.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type ConfidenceLevel = 'HIGH (VERIFIED)' | 'MEDIUM (DOCS)' | 'UNVERIFIED';

export interface FrameworkContractMetadata {
  readonly name: string;
  readonly address: Address | null;
  readonly source: string;
  readonly confidence: ConfidenceLevel;
  readonly notes?: string;
}

export class UnverifiedFrameworkContractError extends Error {
  readonly contractName: string;

  constructor(contractName: string, reason?: string) {
    super(
      `Contract "${contractName}" is UNVERIFIED: ${
        reason ?? 'not verifiable from pinned @metamask/smart-accounts-kit or official docs'
      }`
    );
    this.name = 'UnverifiedFrameworkContractError';
    this.contractName = contractName;
  }
}

/**
 * Known official Sepolia deployments from official documentation and repository configurations.
 * Any contract with address `null` or marked UNVERIFIED must throw when resolved.
 */
export const OFFICIAL_SEPOLIA_FRAMEWORK_REGISTRY: Record<string, FrameworkContractMetadata> = {
  // The DelegationManager the app uses: v1.3.0, the same address as DelegationManager_v1_3. An earlier entry here,
  // 0xDb6f1920A889355780Af7570498428a801B65896, has no code on Sepolia (eth_getCode, 2026-11-17).
  DelegationManager: {
    name: 'DelegationManager',
    address: getAddress('0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md; code checked on Sepolia; packages/builder/src/permission.ts',
    confidence: 'HIGH (VERIFIED)',
    notes: 'Canonical Sepolia DelegationManager (v1.3.0).',
  },

  // Alternative v1.3.0 Singleton Deployment
  DelegationManager_v1_3: {
    name: 'DelegationManager_v1_3',
    address: getAddress('0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'HIGH (VERIFIED)',
    notes: 'Deterministic CREATE2 deployment across all v1.3.0 EVM chains.',
  },

  // DeleGator implementations
  MultiSigDeleGatorImpl: {
    name: 'MultiSigDeleGatorImpl',
    address: getAddress('0x56a9EdB16a0105eb5a4C54f4C062e2868844f3A7'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'MultiSig DeleGator implementation contract.',
  },

  HybridDeleGatorImpl: {
    name: 'HybridDeleGatorImpl',
    address: getAddress('0x48dBe696A4D990079e039489bA2053B36E8FFEC4'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Hybrid DeleGator implementation contract.',
  },

  SimpleFactory: {
    name: 'SimpleFactory',
    address: getAddress('0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Factory contract for DeleGator instances.',
  },

  // Caveat Enforcers verified from official MetaMask docs
  AllowedTargetsEnforcer: {
    name: 'AllowedTargetsEnforcer',
    address: getAddress('0x7F20f61b1f09b08D970938F6fa563634d65c4EeB'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Restricts target contract addresses for delegated calls.',
  },

  AllowedMethodsEnforcer: {
    name: 'AllowedMethodsEnforcer',
    address: getAddress('0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Restricts 4-byte function selectors for delegated calls.',
  },

  AllowedCalldataEnforcer: {
    name: 'AllowedCalldataEnforcer',
    address: getAddress('0xc2b0d624c1c4319760C96503BA27C347F3260f55'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Enforces calldata parameter restrictions.',
  },

  BlockNumberEnforcer: {
    name: 'BlockNumberEnforcer',
    address: getAddress('0x5d9818dF0AE3f66e9c3D0c5029DAF99d1823ca6c'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Restricts valid block window for delegation execution.',
  },

  DeployedEnforcer: {
    name: 'DeployedEnforcer',
    address: getAddress('0x24ff2AA430D53a8CD6788018E902E098083dcCd2'),
    source: 'MetaMask Delegation Framework v1.3.0 Deployments.md',
    confidence: 'MEDIUM (DOCS)',
    notes: 'Ensures target contract is already deployed before delegation.',
  },

  // Known UNVERIFIED enforcers from architecture §5.9 item 6
  BalanceChangeEnforcer: {
    name: 'BalanceChangeEnforcer',
    address: null,
    source: 'architecture.md §5.9 item 6 (SPIKE proposal, not yet deployed)',
    confidence: 'UNVERIFIED',
    notes: 'Post-execution balance change hook proposed in architecture §5.9.6.',
  },

  ERC20SpendingLimitEnforcer: {
    name: 'ERC20SpendingLimitEnforcer',
    address: null,
    source: 'Proposed caveat enforcer',
    confidence: 'UNVERIFIED',
    notes: 'Unverified spending limit enforcer placeholder.',
  },
};

/**
 * Searches filesystem or node module paths for pinned @metamask/smart-accounts-kit deployments.
 */
export function inspectNodeModulesForKit(): Record<string, Address> | null {
  const possiblePaths = [
    path.resolve(__dirname, '../../../node_modules/@metamask/smart-accounts-kit'),
    path.resolve(__dirname, '../../../node_modules/@metamask/delegation-deployments'),
    path.resolve(__dirname, '../node_modules/@metamask/smart-accounts-kit'),
  ];

  for (const basePath of possiblePaths) {
    if (fs.existsSync(basePath)) {
      // Look for deployments.json or similar data file
      const deploymentCandidates = [
        path.join(basePath, 'dist/deployments/11155111.json'),
        path.join(basePath, 'dist/deployments.json'),
        path.join(basePath, 'deployments/11155111.json'),
        path.join(basePath, 'deployments.json'),
      ];

      for (const dPath of deploymentCandidates) {
        if (fs.existsSync(dPath)) {
          try {
            const raw = fs.readFileSync(dPath, 'utf-8');
            const data = JSON.parse(raw);
            const res: Record<string, Address> = {};
            for (const [key, val] of Object.entries(data)) {
              if (typeof val === 'string' && isAddress(val)) {
                res[key] = getAddress(val);
              }
            }
            if (Object.keys(res).length > 0) {
              return res;
            }
          } catch {
            // Ignore parse errors and continue
          }
        }
      }
    }
  }

  return null;
}

/**
 * Resolves the address of a MetaMask Delegation Framework contract for Sepolia.
 *
 * Rules:
 * - Checks pinned @metamask/smart-accounts-kit at runtime if present in node_modules.
 * - Falls back to verified official docs registry.
 * - If contract is marked UNVERIFIED, missing, or has null address, throws UnverifiedFrameworkContractError.
 * - Chain ID must be in allowlist (11155111 or 31337). Rejects Mainnet (1).
 */
export function getFrameworkAddress(
  contractName: string,
  chainId: number = SEPOLIA_CHAIN_ID
): Address {
  if (chainId === 1) {
    throw new Error('Chain ID 1 (Ethereum Mainnet) is prohibited by safety rules');
  }

  if (!ALLOWED_CHAIN_IDS.includes(chainId as 31337 | 11155111)) {
    throw new Error(`Unsupported chain ID: ${chainId}. Allowed: ${ALLOWED_CHAIN_IDS.join(', ')}.`);
  }

  // 1. Check runtime package if present
  const kitDeployments = inspectNodeModulesForKit();
  if (kitDeployments && kitDeployments[contractName]) {
    return kitDeployments[contractName];
  }

  // 2. Check official docs registry
  const entry = OFFICIAL_SEPOLIA_FRAMEWORK_REGISTRY[contractName];
  if (!entry) {
    throw new UnverifiedFrameworkContractError(
      contractName,
      'Contract name is completely unknown and not registered in official MetaMask framework registry'
    );
  }

  if (entry.confidence === 'UNVERIFIED' || entry.address === null) {
    throw new UnverifiedFrameworkContractError(
      contractName,
      `Contract is explicitly marked UNVERIFIED (${entry.source}). Cannot resolve address.`
    );
  }

  return entry.address;
}

/**
 * Returns all verified framework contracts.
 */
export function getAllVerifiedFrameworkAddresses(
  chainId: number = SEPOLIA_CHAIN_ID
): Record<string, Address> {
  if (chainId === 1) {
    throw new Error('Chain ID 1 (Ethereum Mainnet) is prohibited by safety rules');
  }

  const result: Record<string, Address> = {};
  for (const [name, meta] of Object.entries(OFFICIAL_SEPOLIA_FRAMEWORK_REGISTRY)) {
    if (meta.confidence !== 'UNVERIFIED' && meta.address !== null) {
      result[name] = meta.address;
    }
  }

  // Overlay any package discoveries
  const kit = inspectNodeModulesForKit();
  if (kit) {
    Object.assign(result, kit);
  }

  return result;
}

export interface OnChainCodeCheckResult {
  readonly contract: string;
  readonly address: Address;
  readonly hasCode: boolean;
  readonly codeLength: number;
  readonly codeHash: Hex;
}

/**
 * Checks on-chain contract code using eth_getCode via an EIP-1193 provider.
 */
export async function checkContractCodeOnChain(
  contract: string,
  address: Address,
  provider: EIP1193Provider
): Promise<OnChainCodeCheckResult> {
  const code = (await provider.request({
    method: 'eth_getCode',
    params: [address, 'latest'],
  })) as string;

  const hasCode = typeof code === 'string' && code !== '0x' && code !== '0x0' && code.length > 2;
  const codeHex = (hasCode ? code : '0x') as Hex;
  const codeLength = hasCode ? (codeHex.length - 2) / 2 : 0;
  const codeHash = hasCode ? keccak256(codeHex) : ('0x0000000000000000000000000000000000000000000000000000000000000000' as Hex);

  return {
    contract,
    address,
    hasCode,
    codeLength,
    codeHash,
  };
}

/**
 * Checks on-chain code for all verified framework addresses.
 */
export async function checkAllFrameworkAddressesOnChain(
  provider: EIP1193Provider,
  addresses?: Record<string, Address>
): Promise<Record<string, OnChainCodeCheckResult>> {
  const targetAddresses = addresses ?? getAllVerifiedFrameworkAddresses();
  const results: Record<string, OnChainCodeCheckResult> = {};

  for (const [contractName, address] of Object.entries(targetAddresses)) {
    results[contractName] = await checkContractCodeOnChain(contractName, address, provider);
  }

  return results;
}
