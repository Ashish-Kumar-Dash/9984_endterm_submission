import {
  type Address,
  type Hex,
  encodeFunctionData,
  parseAbi,
  concatHex,
} from 'viem';

export const ERC20_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export const OUTCOME_ASSERTIONS_ABI = parseAbi([
  'struct AllowancePair { address token; address spender; }',
  'struct AssertionSpec { uint8 taskKind; address user; address token; address recipientOrSpender; uint256 expectedAmount; uint256 ethGasBudgetWei; bytes32 expectedUserCodeHash; AllowancePair[] watchedAllowances; }',
  'function assertPre(AssertionSpec spec)',
  'function assertPost(AssertionSpec spec)',
]);

export interface CallObject {
  to: Address;
  value: bigint;
  data: Hex;
}

export interface BuilderInput {
  action: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL';
  user: Address;
  tokenAddress: Address; // 0x0000...0000 for native ETH
  recipientOrSpender: Address;
  amountBaseUnits: bigint;
  ethGasBudgetWei: bigint;
  expectedUserCodeHash: Hex;
  assertionContractAddress: Address;
  registryTokens: Address[];
  knownSpenders: Address[];
  atomicSupported: boolean;
}

/**
 * The (token, spender) allowances the assertions check are unchanged by one action (I-E2: from intent + registry, never
 * from simulation). An approve or revoke checks its own allowance instead. An ERC-20 transfer runs only the moved token's
 * code, and registry tokens have no transfer hooks, so only that token's allowances can change: it watches that token x
 * the known spenders. An ETH transfer runs the recipient's code with the user as the caller (a recipient holding a
 * Permit2 allowance could pull other tokens), so it watches every registry token x known spender. Each pair costs about
 * 7.6k gas; the Sepolia lists (6 tokens x 5 spenders) made every ERC-20 transfer watch 30.
 */
export function watchedAllowancesFor(
  action: BuilderInput['action'],
  token: Address,
  registryTokens: readonly Address[],
  knownSpenders: readonly Address[],
): Array<{ token: Address; spender: Address }> {
  if (action === 'APPROVE' || action === 'REVOKE_APPROVAL') return [];
  const tokens = action === 'TRANSFER_ERC20' ? [token] : registryTokens;
  return tokens.flatMap((t) => knownSpenders.map((spender) => ({ token: t, spender })));
}

export function compileAndBuildAction(input: BuilderInput) {

  const isApproveOrRevoke =
    input.action === 'APPROVE' || input.action === 'REVOKE_APPROVAL';
  const effectiveAmount =
    input.action === 'REVOKE_APPROVAL' ? 0n : input.amountBaseUnits;

  const assertionSpec = {
    taskKind: isApproveOrRevoke ? 2 : 1,
    user: input.user,
    token: input.tokenAddress,
    recipientOrSpender: input.recipientOrSpender,
    expectedAmount: effectiveAmount,
    ethGasBudgetWei: input.action === 'TRANSFER_NATIVE' ? input.ethGasBudgetWei : 0n,
    expectedUserCodeHash: input.expectedUserCodeHash,
    watchedAllowances: watchedAllowancesFor(input.action, input.tokenAddress, input.registryTokens, input.knownSpenders),
  };

  // 2. Construct core action call (Model never writes calldata - §3.4, §5.8)
  let actionCall: CallObject;
  if (input.action === 'TRANSFER_NATIVE') {
    actionCall = {
      to: input.recipientOrSpender,
      value: effectiveAmount,
      data: '0x', // R10: Strictly empty calldata on native transfers
    };
  } else if (input.action === 'TRANSFER_ERC20') {
    actionCall = {
      to: input.tokenAddress,
      value: 0n,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'transfer',
        args: [input.recipientOrSpender, effectiveAmount],
      }),
    };
  } else {
    // APPROVE or REVOKE_APPROVAL (approve(spender, 0))
    actionCall = {
      to: input.tokenAddress,
      value: 0n,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [input.recipientOrSpender, effectiveAmount],
      }),
    };
  }

  // If plain EOA fallback (atomic_capability == 'unsupported'), return single call + spec for reporting (§5.9.5)
  if (!input.atomicSupported) {
    return {
      calls: [actionCall],
      assertionSpec,
      atomicRequired: false,
      simulationMode: true,
    };
  }

  // 3. Wrap in [assertPre, action, assertPost] atomic batch
  const preCall: CallObject = {
    to: input.assertionContractAddress,
    value: 0n,
    data: encodeFunctionData({
      abi: OUTCOME_ASSERTIONS_ABI,
      functionName: 'assertPre',
      args: [assertionSpec],
    }),
  };

  const postCall: CallObject = {
    to: input.assertionContractAddress,
    value: 0n,
    data: encodeFunctionData({
      abi: OUTCOME_ASSERTIONS_ABI,
      functionName: 'assertPost',
      args: [assertionSpec],
    }),
  };

  return {
    calls: [preCall, actionCall, postCall],
    assertionSpec,
    atomicRequired: true, // I-E1: Must pass atomicRequired: true to wallet_sendCalls
  };
}

export interface BatchActionItem {
  action: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL';
  tokenAddress: Address;
  recipientOrSpender: Address;
  amountBaseUnits: bigint;
}

export interface BatchBuilderInput {
  user: Address;
  assertionContractAddress: Address;
  registryTokens: Address[];
  knownSpenders: Address[];
  atomicSupported: boolean;
  expectedUserCodeHash: Hex;
  ethGasBudgetWei: bigint;
  items: BatchActionItem[];
}

export function compileAndBuildBatch(input: BatchBuilderInput) {

  const calls: CallObject[] = [];
  const specs: any[] = [];

  for (const item of input.items) {
    const isApproveOrRevoke =
      item.action === 'APPROVE' || item.action === 'REVOKE_APPROVAL';
    const effectiveAmount =
      item.action === 'REVOKE_APPROVAL' ? 0n : item.amountBaseUnits;

    const assertionSpec = {
      taskKind: isApproveOrRevoke ? 2 : 1,
      user: input.user,
      token: item.tokenAddress,
      recipientOrSpender: item.recipientOrSpender,
      expectedAmount: effectiveAmount,
      ethGasBudgetWei: item.action === 'TRANSFER_NATIVE' ? input.ethGasBudgetWei : 0n,
      expectedUserCodeHash: input.expectedUserCodeHash,
      watchedAllowances: watchedAllowancesFor(item.action, item.tokenAddress, input.registryTokens, input.knownSpenders),
    };
    specs.push(assertionSpec);

    let actionCall: CallObject;
    if (item.action === 'TRANSFER_NATIVE') {
      actionCall = {
        to: item.recipientOrSpender,
        value: effectiveAmount,
        data: '0x',
      };
    } else if (item.action === 'TRANSFER_ERC20') {
      actionCall = {
        to: item.tokenAddress,
        value: 0n,
        data: encodeFunctionData({
          abi: ERC20_ABI,
          functionName: 'transfer',
          args: [item.recipientOrSpender, effectiveAmount],
        }),
      };
    } else {
      actionCall = {
        to: item.tokenAddress,
        value: 0n,
        data: encodeFunctionData({
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [item.recipientOrSpender, effectiveAmount],
        }),
      };
    }

    if (!input.atomicSupported) {
      calls.push(actionCall);
    } else {
      const preCall: CallObject = {
        to: input.assertionContractAddress,
        value: 0n,
        data: encodeFunctionData({
          abi: OUTCOME_ASSERTIONS_ABI,
          functionName: 'assertPre',
          args: [assertionSpec],
        }),
      };
      const postCall: CallObject = {
        to: input.assertionContractAddress,
        value: 0n,
        data: encodeFunctionData({
          abi: OUTCOME_ASSERTIONS_ABI,
          functionName: 'assertPost',
          args: [assertionSpec],
        }),
      };
      calls.push(preCall, actionCall, postCall);
    }
  }

  return {
    calls,
    assertionSpecs: specs,
    atomicRequired: input.atomicSupported,
    simulationMode: !input.atomicSupported,
  };
}
