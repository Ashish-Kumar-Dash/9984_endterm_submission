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

// ERC-7579 Execution Interface (fallback for smart accounts / EIP-7702)
export const ERC7579_EXECUTION_ABI = parseAbi([
  'function execute(bytes32 mode, bytes calldata executionCalldata) external payable',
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
  simulationMode?: boolean;
}

export function compileAndBuildAction(input: BuilderInput) {
  // 1. Enumerate (registryTokens x knownSpenders) from intent + registry (I-E2: never from simulation)
  const watchedAllowances: Array<{ token: Address; spender: Address }> = [];
  for (const token of input.registryTokens) {
    for (const spender of input.knownSpenders) {
      watchedAllowances.push({ token, spender });
    }
  }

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
    watchedAllowances: isApproveOrRevoke ? [] : watchedAllowances,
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
  chainId?: number;
  assertionContractAddress: Address;
  registryTokens: Address[];
  knownSpenders: Address[];
  atomicSupported: boolean;
  expectedUserCodeHash: Hex;
  ethGasBudgetWei: bigint;
  items: BatchActionItem[];
  simulationMode?: boolean;
}

export function compileAndBuildBatch(input: BatchBuilderInput) {
  const watchedAllowances: Array<{ token: Address; spender: Address }> = [];
  for (const token of input.registryTokens) {
    for (const spender of input.knownSpenders) {
      watchedAllowances.push({ token, spender });
    }
  }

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
      watchedAllowances: isApproveOrRevoke ? [] : watchedAllowances,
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

/**
 * Checks wallet capabilities and builds dispatch payload (§5.9.5, v2.1 M5).
 * - Supported/Ready: EIP-5792 wallet_sendCalls with atomicRequired: true
 * - EIP-7702 smart account with direct ERC-7579 execution: encoded execute(batchMode, calls)
 * - Plain EOA: simulation-only fallback with warning (§5.9.5)
 */
export function buildWalletExecutionPayload(params: {
  calls: CallObject[];
  userAddress: Address;
  chainId: number;
  atomicCapability: 'supported' | 'ready' | 'unsupported' | 'none';
  useEip7702DirectFallback?: boolean;
}) {
  if (params.atomicCapability === 'supported' || params.atomicCapability === 'ready') {
    return {
      type: 'EIP5792' as const,
      payload: {
        method: 'wallet_sendCalls',
        params: [
          {
            version: '1.0',
            chainId: `0x${params.chainId.toString(16)}`,
            from: params.userAddress,
            calls: params.calls.map((c) => ({
              to: c.to,
              value: `0x${c.value.toString(16)}`,
              data: c.data,
            })),
            capabilities: {
              atomicRequired: true,
            },
          },
        ],
      },
    };
  }

  if (params.useEip7702DirectFallback) {
    // Direct ERC-7579 batch execution fallback
    const batchMode = '0x0100000000000000000000000000000000000000000000000000000000000000' as Hex;
    // ABI-encode array of Execution structs (to, value, data)
    return {
      type: 'ERC7579' as const,
      target: params.userAddress,
      mode: batchMode,
      calls: params.calls,
    };
  }

  // Plain EOA fallback
  return {
    type: 'SIMULATION_ONLY' as const,
    warning: 'PLAIN_EOA_ATOMIC_UNSUPPORTED: Single action executed without atomic assertions (§5.9.5)',
    calls: params.calls,
  };
}
