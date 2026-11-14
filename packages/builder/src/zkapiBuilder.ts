import {
  type Address,
  type Hex,
  encodeFunctionData,
  parseAbi,
} from 'viem';
import type { CallObject } from './builder.ts';

export const ZKAPI_VAULT_ABI = parseAbi([
  'constructor(address _operator, uint256 _escapeCooldownBlocks)',
  'function deposit(bytes32 commitment) external payable returns (uint32 leafIndex)',
  'function mutualClose(bytes32 nullifier, address recipient, uint256 userAmount, uint256 operatorAmount, uint256 nonce, bytes operatorSig) external',
  'function initiateEscapeWithdrawal(bytes32 nullifier, address recipient, uint256 amount, bytes proof) external',
  'function finalizeEscapeWithdrawal(bytes32 nullifier) external',
  'function isNullifierSpent(bytes32 nullifier) external view returns (bool)',
  'function commitmentCount() external view returns (uint32)',
]);

export interface ZkApiDepositInput {
  vaultAddress: Address;
  commitment: Hex;
  amountWei: bigint;
}

export interface ZkApiMutualCloseInput {
  vaultAddress: Address;
  nullifier: Hex;
  recipient: Address;
  userAmountWei: bigint;
  operatorAmountWei: bigint;
  nonce: bigint;
  operatorSignature: Hex;
}

export interface ZkApiInitiateEscapeInput {
  vaultAddress: Address;
  nullifier: Hex;
  recipient: Address;
  amountWei: bigint;
  proof?: Hex;
}

export interface ZkApiFinalizeEscapeInput {
  vaultAddress: Address;
  nullifier: Hex;
}

/**
 * Builds calldata for a public deposit into ZkApiVault (§5.14).
 * Enforces that user signing authority is maintained and calldata is constructed
 * strictly outside the model.
 */
export function buildZkApiDeposit(input: ZkApiDepositInput): CallObject {
  if (input.amountWei <= 0n) {
    throw new Error('Deposit amount must be greater than 0');
  }
  return {
    to: input.vaultAddress,
    value: input.amountWei,
    data: encodeFunctionData({
      abi: ZKAPI_VAULT_ABI,
      functionName: 'deposit',
      args: [input.commitment],
    }),
  };
}

/**
 * Builds calldata for cooperative mutual settlement with operator signature.
 */
export function buildZkApiMutualClose(input: ZkApiMutualCloseInput): CallObject {
  return {
    to: input.vaultAddress,
    value: 0n,
    data: encodeFunctionData({
      abi: ZKAPI_VAULT_ABI,
      functionName: 'mutualClose',
      args: [
        input.nullifier,
        input.recipient,
        input.userAmountWei,
        input.operatorAmountWei,
        input.nonce,
        input.operatorSignature,
      ],
    }),
  };
}

/**
 * Builds calldata for trustless escape withdrawal initiation if operator is dead.
 */
export function buildZkApiInitiateEscape(input: ZkApiInitiateEscapeInput): CallObject {
  return {
    to: input.vaultAddress,
    value: 0n,
    data: encodeFunctionData({
      abi: ZKAPI_VAULT_ABI,
      functionName: 'initiateEscapeWithdrawal',
      args: [
        input.nullifier,
        input.recipient,
        input.amountWei,
        input.proof ?? '0x',
      ],
    }),
  };
}

/**
 * Builds calldata to finalize escape withdrawal after cooldown expires.
 */
export function buildZkApiFinalizeEscape(input: ZkApiFinalizeEscapeInput): CallObject {
  return {
    to: input.vaultAddress,
    value: 0n,
    data: encodeFunctionData({
      abi: ZKAPI_VAULT_ABI,
      functionName: 'finalizeEscapeWithdrawal',
      args: [input.nullifier],
    }),
  };
}
