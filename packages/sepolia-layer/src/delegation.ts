/**
 * Fallback ERC-7710 Delegation EIP-712 Typed Data Builder
 *
 * Implements Architecture §5.12 (Session Path & SPIKE Fallback):
 * - Builds ERC-7710 delegation EIP-712 typed data when ERC-7715 is unsupported or requires Flask/Snap.
 * - Resolves domain (name, version, chainId, verifyingContract) from chain config & frameworkAddresses.
 * - Encodes caveats from §5.12: token, per-period cap, expiry, target allowlist, selector allowlist.
 * - Computes EIP-712 digest twice via two independent implementations:
 *     1) viem hashTypedData
 *     2) ethers v6 TypedDataEncoder.hash
 * - Fails with N_VERSION_DIGEST_MISMATCH if the two independent decoders disagree (architecture v2.1 M2).
 * - Chain allowlist: strictly 31337 and 11155111. Prohibits Mainnet (1).
 */

import {
  getAddress,
  isAddress,
  encodeAbiParameters,
  parseAbiParameters,
  hashTypedData,
  type Address,
  type Hex,
} from 'viem';
import { TypedDataEncoder } from 'ethers';
import { SEPOLIA_CHAIN_ID, ALLOWED_CHAIN_IDS } from './chain.js';
import { getFrameworkAddress } from './frameworkAddresses.js';

export interface CaveatConfig {
  /** Target token contract (e.g. USDC or WETH address) */
  readonly token: Address;
  /** Spending limit in base units per period (e.g. 100 USDC in 6 decimals = 100_000_000n) */
  readonly perPeriodCap: bigint;
  /** Period duration in seconds (defaults to 86,400s = 1 day) */
  readonly periodDurationSeconds?: bigint;
  /** Unix timestamp in seconds after which the delegation expires */
  readonly expiry: bigint;
  /** Allowlist of target contract addresses permitted to be invoked */
  readonly targetAllowlist: readonly Address[];
  /** Allowlist of 4-byte execution function selectors (e.g. 0xa9059cbb for transfer) */
  readonly selectorAllowlist: readonly Hex[];
  /** Optional custom caveat enforcer address overrides */
  readonly enforcerOverrides?: {
    readonly targetsEnforcer?: Address;
    readonly methodsEnforcer?: Address;
    readonly limitsEnforcer?: Address;
    readonly expiryEnforcer?: Address;
  };
}

export interface FallbackDelegationInput {
  /** Session key address generated on user device (delegate) */
  readonly delegate: Address;
  /** User smart account / upgraded EOA address (delegator) */
  readonly delegator: Address;
  /** Caveat configuration specifying spending and scope limits */
  readonly caveats: CaveatConfig;
  /** Delegation authority hash (defaults to 0xff...ff for root authority) */
  readonly authority?: Hex;
  /** Unique salt to distinguish delegations (defaults to 0n) */
  readonly salt?: bigint;
  /** Target chain ID (11155111 or 31337) */
  readonly chainId?: number;
}

export interface EncodedCaveat {
  readonly enforcer: Address;
  readonly terms: Hex;
  readonly label: string;
}

export interface Eip712DomainData {
  readonly name: string;
  readonly version: string;
  readonly chainId: number;
  readonly verifyingContract: Address;
}

export interface DelegationTypeProperty {
  readonly name: string;
  readonly type: string;
}

export interface DelegationTypedData {
  readonly domain: Eip712DomainData;
  readonly types: {
    readonly EIP712Domain?: readonly DelegationTypeProperty[];
    readonly Delegation: readonly DelegationTypeProperty[];
    readonly Caveat: readonly DelegationTypeProperty[];
  };
  readonly primaryType: 'Delegation';
  readonly message: {
    readonly delegate: Address;
    readonly delegator: Address;
    readonly authority: Hex;
    readonly caveats: readonly { readonly enforcer: Address; readonly terms: Hex }[];
    readonly salt: string;
  };
}

export interface BuiltFallbackDelegation {
  readonly typedData: DelegationTypedData;
  readonly digest: Hex;
  readonly viemDigest: Hex;
  readonly ethersDigest: Hex;
  readonly encodedCaveats: readonly EncodedCaveat[];
}

export const DELEGATION_EIP712_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
  Delegation: [
    { name: 'delegate', type: 'address' },
    { name: 'delegator', type: 'address' },
    { name: 'authority', type: 'bytes32' },
    { name: 'caveats', type: 'Caveat[]' },
    { name: 'salt', type: 'uint256' },
  ],
  Caveat: [
    { name: 'enforcer', type: 'address' },
    { name: 'terms', type: 'bytes' },
  ],
} as const;

/**
 * Encodes §5.12 caveats into raw ABI-encoded terms and associates them with corresponding enforcers.
 */
export function buildDelegationCaveats(
  caveats: CaveatConfig,
  chainId: number = SEPOLIA_CHAIN_ID
): EncodedCaveat[] {
  const result: EncodedCaveat[] = [];

  // 1. Target Allowlist Caveat
  const targetsEnforcer =
    caveats.enforcerOverrides?.targetsEnforcer ??
    getFrameworkAddress('AllowedTargetsEnforcer', chainId);

  const normalizedTargets = caveats.targetAllowlist.map((t) => getAddress(t));
  const targetsTerms = encodeAbiParameters(
    parseAbiParameters('address[] targets'),
    [normalizedTargets]
  );
  result.push({
    enforcer: targetsEnforcer,
    terms: targetsTerms,
    label: 'TargetAllowlist',
  });

  // 2. Selector (Method) Allowlist Caveat
  const methodsEnforcer =
    caveats.enforcerOverrides?.methodsEnforcer ??
    getFrameworkAddress('AllowedMethodsEnforcer', chainId);

  const formattedSelectors = caveats.selectorAllowlist.map((s) => {
    if (!/^0x[0-9a-fA-F]{8}$/.test(s)) {
      throw new Error(`Invalid 4-byte selector: ${s}. Must be 0x followed by 8 hex characters.`);
    }
    return s as `0x${string}`;
  });
  const methodsTerms = encodeAbiParameters(
    parseAbiParameters('bytes4[] selectors'),
    [formattedSelectors]
  );
  result.push({
    enforcer: methodsEnforcer,
    terms: methodsTerms,
    label: 'SelectorAllowlist',
  });

  // 3. Expiry Timestamp Caveat
  const expiryEnforcer =
    caveats.enforcerOverrides?.expiryEnforcer ??
    getFrameworkAddress('BlockNumberEnforcer', chainId);

  const expiryTerms = encodeAbiParameters(
    parseAbiParameters('uint256 expiry'),
    [caveats.expiry]
  );
  result.push({
    enforcer: expiryEnforcer,
    terms: expiryTerms,
    label: 'Expiry',
  });

  // 4. Token & Spending Limit Caveat (Token, Per-Period Cap, Period Duration)
  const limitsEnforcer =
    caveats.enforcerOverrides?.limitsEnforcer ??
    getFrameworkAddress('AllowedCalldataEnforcer', chainId);

  const periodDuration = caveats.periodDurationSeconds ?? 86400n;
  const tokenChecksum = getAddress(caveats.token);

  const limitsTerms = encodeAbiParameters(
    parseAbiParameters('address token, uint256 perPeriodCap, uint256 periodDuration'),
    [tokenChecksum, caveats.perPeriodCap, periodDuration]
  );
  result.push({
    enforcer: limitsEnforcer,
    terms: limitsTerms,
    label: 'TokenAndSpendingLimit',
  });

  return result;
}

/**
 * Computes EIP-712 typed data digest independently using both Viem and Ethers v6 TypedDataEncoder.
 * Throws if the two independent decoders disagree (architecture v2.1 M2).
 */
export function computeNVersionDigest(typedData: DelegationTypedData): {
  digest: Hex;
  viemDigest: Hex;
  ethersDigest: Hex;
} {
  // 1. Viem implementation
  const viemDigest = hashTypedData({
    domain: typedData.domain,
    types: typedData.types as any,
    primaryType: typedData.primaryType,
    message: typedData.message,
  } as any);

  // 2. Ethers v6 TypedDataEncoder implementation
  const ethersTypes: Record<string, Array<{ name: string; type: string }>> = {};
  for (const [key, fields] of Object.entries(typedData.types)) {
    if (key !== 'EIP712Domain' && fields) {
      ethersTypes[key] = fields.map((f) => ({ name: f.name, type: f.type }));
    }
  }

  const ethersDigest = TypedDataEncoder.hash(
    typedData.domain,
    ethersTypes,
    typedData.message
  ) as Hex;

  // N-Version equivalence assertion
  if (viemDigest.toLowerCase() !== ethersDigest.toLowerCase()) {
    throw new Error(
      `N_VERSION_DIGEST_MISMATCH: Viem digest (${viemDigest}) and Ethers v6 TypedDataEncoder digest (${ethersDigest}) disagree!`
    );
  }

  return {
    digest: viemDigest,
    viemDigest,
    ethersDigest,
  };
}

/**
 * Builds ERC-7710 delegation EIP-712 typed data with caveats and verified N-version digest.
 */
export function buildFallbackDelegation(
  input: FallbackDelegationInput
): BuiltFallbackDelegation {
  const chainId = input.chainId ?? SEPOLIA_CHAIN_ID;

  if (chainId === 1) {
    throw new Error('Chain ID 1 (Ethereum Mainnet) is prohibited by safety rules');
  }

  if (!ALLOWED_CHAIN_IDS.includes(chainId as 31337 | 11155111)) {
    throw new Error(`Unsupported chain ID: ${chainId}. Allowed: ${ALLOWED_CHAIN_IDS.join(', ')}.`);
  }

  if (!isAddress(input.delegate)) {
    throw new Error(`Invalid delegate address: ${input.delegate}`);
  }
  if (!isAddress(input.delegator)) {
    throw new Error(`Invalid delegator address: ${input.delegator}`);
  }

  const delegate = getAddress(input.delegate);
  const delegator = getAddress(input.delegator);
  const delegationManager = getFrameworkAddress('DelegationManager', chainId);

  // Encode caveats
  const encodedCaveats = buildDelegationCaveats(input.caveats, chainId);

  const domain: Eip712DomainData = {
    name: 'DelegationManager',
    version: '1',
    chainId,
    verifyingContract: delegationManager,
  };

  const authority: Hex =
    input.authority ??
    '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

  const typedData: DelegationTypedData = {
    domain,
    types: DELEGATION_EIP712_TYPES,
    primaryType: 'Delegation',
    message: {
      delegate,
      delegator,
      authority,
      caveats: encodedCaveats.map((c) => ({
        enforcer: c.enforcer,
        terms: c.terms,
      })),
      salt: (input.salt ?? 0n).toString(),
    },
  };

  const digests = computeNVersionDigest(typedData);

  return {
    typedData,
    digest: digests.digest,
    viemDigest: digests.viemDigest,
    ethersDigest: digests.ethersDigest,
    encodedCaveats,
  };
}
