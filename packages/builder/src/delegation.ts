// ERC-7715 / ERC-7710 delegation and redemption builders for T4 (§5.8, §5.12, §7.2).
// All calldata is derived from typed, labeled intent slots — zero model text in calldata (§3.4).
import {
  type Address,
  type Hex,
  encodeFunctionData,
  parseAbi,
  encodeAbiParameters,
  parseAbiParameters,
  toFunctionSelector,
} from 'viem';
import type { TypedData } from '@acl/interfaces';

// ──────────────────────────────────────────────────────────
// ERC-7710 Delegation ABI
// ──────────────────────────────────────────────────────────
// abitype cannot parse an inline `tuple(...)` inside a struct body or nested in a function parameter: structs are
// referenced by the name declared above them. Same ABI encoding, parseable source. Without this, importing
// `@acl/builder` throws at module load (InvalidParameterError) — which nothing noticed while every caller reached
// `builder.ts` by direct file path and never loaded this module.
export const DELEGATION_MANAGER_ABI = parseAbi([
  // v1.3.0 Caveat has `args` (ignored in the hash, but part of the ABI): without it the selectors below are wrong.
  'struct Caveat { address enforcer; bytes terms; bytes args; }',
  'struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }',
  'function redeemDelegations(bytes[] delegations, bytes32[] modes, bytes[] executionCalldata)',
  'function disableDelegation(Delegation delegation)',
]);

/** Sepolia Delegation Framework addresses (§5.12). DelegationManager is v1.3, the one with code on Sepolia. */
export const SEPOLIA_DELEGATION_MANAGER: Address = '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3';
export const SEPOLIA_ALLOWED_TARGETS_ENFORCER: Address = '0x7F20f61b1f09b08D970938F6fa563634d65c4EeB';
export const SEPOLIA_ALLOWED_METHODS_ENFORCER: Address = '0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5';

export interface DelegationParams {
  delegate: Address;
  delegator: Address;
  /** `0xffffffff...` for open authority, or a previous delegation hash */
  authority: Hex;
  caveats: Array<{ enforcer: Address; terms: Hex }>;
  salt: bigint;
  chainId: number;
  delegationManagerAddress: Address;
}

export interface RedemptionParams {
  delegations: Hex[];
  /** ERC-7579 execution modes (e.g. '0x00...' for single execution) */
  modes: Hex[];
  executionCalldata: Hex[];
  delegationManagerAddress: Address;
}

export interface RevocationParams {
  delegation: {
    delegate: Address;
    delegator: Address;
    authority: Hex;
    caveats: Array<{ enforcer: Address; terms: Hex; args?: Hex }>;
    salt: bigint;
    signature: Hex;
  };
  delegationManagerAddress: Address;
}

export interface Erc7715PermissionRequestParams {
  chainId: number;
  address: Address;
  expiry: number;
  permissions: Array<{
    type: string;
    data: Record<string, unknown>;
  }>;
  signer: {
    type: 'account' | 'key';
    data: Record<string, unknown>;
  };
}

export interface T4MerchantDelegationInput {
  delegate: Address; // Session key address
  delegator: Address; // User account
  tokenAddress: Address; // e.g. USDC
  merchantRecipient: Address; // Bound merchant
  dailyLimitBaseUnits: bigint;
  assertionContractAddress: Address;
  calldataEnforcerAddress?: Address;
  salt?: bigint;
  chainId: number;
  delegationManagerAddress: Address;
}

/**
 * Builds EIP-712 typed data for an ERC-7710 delegation with caveats.
 * Returns typed data compatible with I5's TypedData schema.
 */
export function buildErc7710DelegationTypedData(params: DelegationParams): { typedData: TypedData } {
  const typedData: TypedData = {
    domain: {
      name: 'DelegationManager',
      version: '1',
      chainId: params.chainId,
      verifyingContract: params.delegationManagerAddress,
    },
    types: {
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
    },
    primaryType: 'Delegation',
    message: {
      delegate: params.delegate,
      delegator: params.delegator,
      authority: params.authority,
      caveats: params.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms })),
      salt: params.salt.toString(),
    },
  };
  return { typedData };
}

/**
 * @deprecated Session permissions use `caveatsFor` in permission.ts: OutcomeAssertions is not a caveat enforcer, and
 * the recipient binding there is the real AllowedCalldataEnforcer.
 *
 * Builds T4 Ongoing Permission Caveats (§5.12, §7.2 Blast-Radius Bound):
 * 1. Binds target == tokenAddress (USDC).
 * 2. Enforces calldata recipient == merchantRecipient (args[0] == 0xMerchant).
 * 3. Enforces OutcomeAssertions pre/post hook on-chain.
 * Even if an attacker compromises the session key, on-chain caveats prevent sending to 0xAttacker!
 */
export function buildT4MerchantDelegationCaveats(input: T4MerchantDelegationInput): Array<{
  enforcer: Address;
  terms: Hex;
}> {
  const caveats: Array<{ enforcer: Address; terms: Hex }> = [];

  // 1. Recipient Parameter Caveat: bytes 4..36 == merchantRecipient
  if (input.calldataEnforcerAddress) {
    const calldataTerms = encodeAbiParameters(
      parseAbiParameters('uint256 offset, address expectedAddress'),
      [4n, input.merchantRecipient]
    );
    caveats.push({
      enforcer: input.calldataEnforcerAddress,
      terms: calldataTerms,
    });
  }

  // 2. OutcomeAssertions Hook Caveat: ICaveatEnforcer
  const assertionSpec = {
    taskKind: 3, // TRANSFER_UPTO (Session bounded transfer limit)
    user: input.delegator,
    token: input.tokenAddress,
    recipientOrSpender: input.merchantRecipient,
    expectedAmount: input.dailyLimitBaseUnits,
    ethGasBudgetWei: 0n,
    expectedUserCodeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470' as Hex,
    watchedAllowances: [],
  };

  const assertionTerms = encodeAbiParameters(
    parseAbiParameters([
      'uint8 taskKind, address user, address token, address recipientOrSpender, uint256 expectedAmount, uint256 ethGasBudgetWei, bytes32 expectedUserCodeHash, (address,address)[] watchedAllowances',
    ]),
    [
      assertionSpec.taskKind,
      assertionSpec.user,
      assertionSpec.token,
      assertionSpec.recipientOrSpender,
      assertionSpec.expectedAmount,
      assertionSpec.ethGasBudgetWei,
      assertionSpec.expectedUserCodeHash,
      assertionSpec.watchedAllowances,
    ]
  );

  caveats.push({
    enforcer: input.assertionContractAddress,
    terms: assertionTerms,
  });

  return caveats;
}

/**
 * Builds the `redeemDelegations(delegations, modes, executionCalldata)` calldata
 * for submission to the DelegationManager.
 */
export function buildRedemptionCall(params: RedemptionParams): {
  to: Address;
  value: bigint;
  data: Hex;
} {
  const data = encodeFunctionData({
    abi: DELEGATION_MANAGER_ABI,
    functionName: 'redeemDelegations',
    args: [params.delegations, params.modes, params.executionCalldata],
  });
  return { to: params.delegationManagerAddress, value: 0n, data };
}

/**
 * Builds the `disableDelegation(delegation)` calldata for on-chain revocation.
 */
export function buildRevocationCall(params: RevocationParams): {
  to: Address;
  value: bigint;
  data: Hex;
} {
  const data = encodeFunctionData({
    abi: DELEGATION_MANAGER_ABI,
    functionName: 'disableDelegation',
    args: [
      {
        delegate: params.delegation.delegate,
        delegator: params.delegation.delegator,
        authority: params.delegation.authority,
        caveats: params.delegation.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args ?? ('0x' as Hex) })),
        salt: params.delegation.salt,
        signature: params.delegation.signature,
      },
    ],
  });
  return { to: params.delegationManagerAddress, value: 0n, data };
}

/**
 * Builds the `wallet_grantPermissions` ERC-7715 request object (not calldata).
 * This is the structured JSON for MetaMask's ERC-7715 permission request flow.
 */
export function buildErc7715PermissionRequest(params: Erc7715PermissionRequestParams): {
  method: 'wallet_grantPermissions';
  params: [
    {
      chainId: `0x${string}`;
      address: Address;
      expiry: number;
      permissions: Erc7715PermissionRequestParams['permissions'];
      signer: Erc7715PermissionRequestParams['signer'];
    },
  ];
} {
  return {
    method: 'wallet_grantPermissions',
    params: [
      {
        chainId: `0x${params.chainId.toString(16)}` as `0x${string}`,
        address: params.address,
        expiry: params.expiry,
        permissions: params.permissions,
        signer: params.signer,
      },
    ],
  };
}
