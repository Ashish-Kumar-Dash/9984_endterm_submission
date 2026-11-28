import { type Address, type Hex, decodeFunctionData, decodeAbiParameters, isAddressEqual, parseAbiParameters, parseAbi, recoverTypedDataAddress } from 'viem';
import type { UnsignedPayload } from '@acl/interfaces';
import type { CallObject } from '../../builder/src/builder.ts';

const ERC7579_BATCH_ABI = parseAbi([
  'struct Execution { address target; uint256 value; bytes callData; }',
  'function execute(bytes32 mode, bytes executionCalldata)',
]);

const MULTICALL_ABI = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[])',
]);

/**
 * Decodes smart account inner calls from a mined transaction's calldata.
 * Supports ERC-7579 batch execution and standard Multicall3 aggregate3.
 */
export function decodeMinedBatchCalls(input: Hex): CallObject[] | undefined {
  if (!input || input === '0x' || input.length < 10) return undefined;

  // 1. ERC-7579 execute(bytes32 mode, bytes executionCalldata)
  try {
    const decoded7579 = decodeFunctionData({
      abi: ERC7579_BATCH_ABI,
      data: input,
    });
    if (decoded7579.functionName === 'execute' && Array.isArray(decoded7579.args)) {
      const [_mode, executionCalldata] = decoded7579.args as [Hex, Hex];
      try {
        const executions = decodeAbiParameters(
          parseAbiParameters('(address target, uint256 value, bytes callData)[]'),
          executionCalldata
        )[0] as Array<{ target: Address; value: bigint; callData: Hex }>;
        return executions.map((e) => ({
          to: e.target,
          value: e.value,
          data: e.callData,
        }));
      } catch {
        // Fallback: ERC-7579 single execution packing: target (20 bytes) ++ value (32 bytes) ++ callData
        if (executionCalldata && executionCalldata.length >= 106) {
          const target = ('0x' + executionCalldata.slice(2, 42)) as Address;
          const value = BigInt('0x' + executionCalldata.slice(42, 106));
          const callData = ('0x' + executionCalldata.slice(106)) as Hex;
          return [{ to: target, value, data: callData }];
        }
      }
    }
  } catch {
    // Try other formats
  }

  // 2. Multicall3 aggregate3
  try {
    const decoded = decodeFunctionData({
      abi: MULTICALL_ABI,
      data: input,
    });
    if (decoded.functionName === 'aggregate3' && Array.isArray(decoded.args)) {
      const calls = decoded.args[0] as Array<{ target: Address; allowFailure: boolean; callData: Hex }>;
      return calls.map((c) => ({
        to: c.target,
        value: 0n,
        data: c.callData,
      }));
    }
  } catch {
    // Not standard multicall
  }

  return undefined;
}

export function verifyK6MinedTransaction(
  minedTx: { chainId: number; from?: Address | null; to: Address | null; value: bigint; input: Hex; maxFeePerGas?: bigint | null; effectiveGasPrice?: bigint | null },
  expectedChainId: number,
  expectedCalls: CallObject[],
  decodedBatchCallsFromSmartAccount?: CallObject[],
  expectedFrom?: Address,
  maxFeeCapWei?: bigint
): { k6Pass: boolean; reason?: string } {
  if (minedTx.chainId !== expectedChainId) {
    return { k6Pass: false, reason: 'Mined chainId mismatch' };
  }
  if (expectedFrom !== undefined && minedTx.from !== undefined) {
    if (!minedTx.from || minedTx.from.toLowerCase() !== expectedFrom.toLowerCase()) {
      return { k6Pass: false, reason: 'Mined sender (from) mismatch' };
    }
  }
  if (maxFeeCapWei !== undefined) {
    const feePerGas = minedTx.effectiveGasPrice ?? minedTx.maxFeePerGas;
    if (feePerGas !== undefined && feePerGas !== null && feePerGas > maxFeeCapWei) {
      return { k6Pass: false, reason: 'FEE_CAP_EXCEEDED: mined fee exceeds approved cap' };
    }
  }

  const batchCalls = decodedBatchCallsFromSmartAccount ?? decodeMinedBatchCalls(minedTx.input);

  // Case 1: Plain EOA single-call fallback
  if (expectedCalls.length === 1 && !batchCalls) {
    const exp = expectedCalls[0]!;
    const ok =
      minedTx.to?.toLowerCase() === exp.to.toLowerCase() &&
      minedTx.value === exp.value &&
      minedTx.input.toLowerCase() === exp.data.toLowerCase();
    return { k6Pass: ok, reason: ok ? undefined : 'Plain EOA security fields mismatch' };
  }

  // Case 2: Smart-account atomic batch ([assertPre, action, assertPost])
  if (!batchCalls || batchCalls.length !== expectedCalls.length) {
    return { k6Pass: false, reason: 'Mined batch call count mismatch' };
  }

  for (let i = 0; i < expectedCalls.length; i++) {
    const exp = expectedCalls[i]!;
    const act = batchCalls[i]!;
    if (
      act.to.toLowerCase() !== exp.to.toLowerCase() ||
      act.value !== exp.value ||
      act.data.toLowerCase() !== exp.data.toLowerCase()
    ) {
      return { k6Pass: false, reason: `Batch call[${i}] security fields deviated from verified payload` };
    }
  }

  return { k6Pass: true };
}


/**
 * K6 for typed data, which never lands on chain: the signature must recover, over exactly the approved typed data, to
 * the account it was asked of. The wallet adapter checks this too, but it runs in the browser; this is the server's
 * own check, so a page that reports any signature cannot mark the request verified.
 */
export async function verifyK6TypedDataSignature(payload: UnsignedPayload, signature: Hex): Promise<boolean> {
  if (payload.kind !== 'TYPED_DATA') return false;
  try {
    const signer = await recoverTypedDataAddress({ ...(payload.typed_data as Parameters<typeof recoverTypedDataAddress>[0]), signature });
    return isAddressEqual(signer, payload.from as Address);
  } catch {
    return false;
  }
}
