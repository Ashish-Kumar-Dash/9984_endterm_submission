// ERC-7715 / ERC-7710 delegation and redemption builders for T4 (§5.8, §5.12).
// All calldata is derived from typed, labeled intent slots — zero model text in calldata (§3.4).
import { type Address, type Hex, encodeFunctionData, parseAbi } from 'viem';
import type { TypedData } from '@acl/interfaces';

// ──────────────────────────────────────────────────────────
// ERC-7710 Delegation ABI
// ──────────────────────────────────────────────────────────
// abitype cannot parse an inline `tuple(...)` inside a struct body or nested in a function parameter: structs are
// referenced by the name declared above them. Same ABI encoding, parseable source. Without this, importing
// `@acl/builder` throws at module load (InvalidParameterError) — which nothing noticed while every caller reached
// `builder.ts` by direct file path and never loaded this module.
export const DELEGATION_MANAGER_ABI = parseAbi([
  'struct Caveat { address enforcer; bytes terms; }',
  'struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }',
  'function redeemDelegations(bytes[] delegations, bytes32[] modes, bytes[] executionCalldata)',
  'function disableDelegation(Delegation delegation)',
]);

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
    caveats: Array<{ enforcer: Address; terms: Hex }>;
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
        caveats: params.delegation.caveats,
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

