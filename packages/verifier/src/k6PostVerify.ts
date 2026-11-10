import { type Address, type Hex, decodeFunctionData, parseAbi } from 'viem';
import type { CallObject } from '../../builder/src/builder.ts';

const ERC7579_BATCH_ABI = parseAbi([
  'struct Execution { address target; uint256 value; bytes callData; }',
  'function execute(bytes32 mode, bytes executionCalldata)',
]);

export function verifyK6MinedTransaction(
  minedTx: { chainId: number; to: Address | null; value: bigint; input: Hex },
  expectedChainId: number,
  expectedCalls: CallObject[],
  decodedBatchCallsFromSmartAccount?: CallObject[]
): { k6Pass: boolean; reason?: string } {
  if (minedTx.chainId !== expectedChainId) {
    return { k6Pass: false, reason: 'Mined chainId mismatch' };
  }

  // Case 1: Plain EOA single-call fallback
  if (expectedCalls.length === 1 && !decodedBatchCallsFromSmartAccount) {
    const exp = expectedCalls[0]!;
    const ok =
      minedTx.to?.toLowerCase() === exp.to.toLowerCase() &&
      minedTx.value === exp.value &&
      minedTx.input.toLowerCase() === exp.data.toLowerCase();
    return { k6Pass: ok, reason: ok ? undefined : 'Plain EOA security fields mismatch' };
  }

  // Case 2: Smart-account atomic batch ([assertPre, action, assertPost])
  if (
    !decodedBatchCallsFromSmartAccount ||
    decodedBatchCallsFromSmartAccount.length !== expectedCalls.length
  ) {
    return { k6Pass: false, reason: 'Mined batch call count mismatch' };
  }

  for (let i = 0; i < expectedCalls.length; i++) {
    const exp = expectedCalls[i]!;
    const act = decodedBatchCallsFromSmartAccount[i]!;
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

