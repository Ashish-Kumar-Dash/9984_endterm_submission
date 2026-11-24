// @acl/assertions (owner: BC2). Standalone assertion compiler per §5.9.
import type { Address } from 'viem';
import { AssertionSpec, type Postcondition } from '@acl/interfaces';

export const PACKAGE = '@acl/assertions' as const;

export interface AssertionCompilerInput {
  taskKind: 'TRANSFER' | 'APPROVE' | 'REVOKE';
  user: Address;
  /** ERC-20 token address, or '0x0000000000000000000000000000000000000000' for native ETH */
  token: Address;
  recipientOrSpender: Address;
  /** Base-unit decimal string (always from intent/policy, never from simulation) */
  amount: string;
  /** Max ETH gas budget in wei as decimal string (§5.9.2 M10) */
  ethGasBudget: string;
  /** keccak256 of user's code at policy-check time — EIP-7702 delegation invariant */
  expectedCodeHash: `0x${string}`;
  /** All tokens enumerated from intent + registry (I-E2: never from simulation) */
  registryTokens: Address[];
  /** All known spenders enumerated from intent + registry (I-E2: never from simulation) */
  knownSpenders: Address[];
}

const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

/**
 * Compiles a canonical AssertionSpec from resolved intent slots.
 * Zero LLM/model text ever enters this function (§3.4, §5.9).
 * All inputs originate from typed, labeled, policy-checked intent slots.
 */
export function compileAssertionSpec(input: AssertionCompilerInput): AssertionSpec {
  const postconditions: Postcondition[] = [];

  if (input.taskKind === 'TRANSFER') {
    const isNative = input.token.toLowerCase() === ZERO_ADDRESS.toLowerCase();

    // T1/T5 — recipient must receive exactly `amount`
    postconditions.push({
      kind: 'BALANCE_DELTA_EQ',
      asset: isNative ? 'ETH' : input.token,
      account: input.recipientOrSpender,
      delta: input.amount,
    });

    if (isNative) {
      // User ETH decrease >= amount (gas is consumed on top)
      // We use BALANCE_DELTA_GTE with negative delta = -(amount + ethGasBudget)
      const minDecrease = -(BigInt(input.amount) + BigInt(input.ethGasBudget));
      postconditions.push({
        kind: 'BALANCE_DELTA_GTE',
        asset: 'ETH',
        account: input.user,
        delta: minDecrease.toString(),
      });
    } else {
      // ERC-20 transfer: user balance decreases by exactly `amount`
      postconditions.push({
        kind: 'BALANCE_DELTA_EQ',
        asset: input.token,
        account: input.user,
        delta: (-BigInt(input.amount)).toString(),
      });
    }

    // I-E2: from intent + registry, NEVER from simulation. As the builder's `watchedAllowancesFor`: an ERC-20 transfer
    // runs only the moved token's code, so only that token's allowances can change; ETH runs the recipient's code as
    // the user, so every registry token x known spender is watched.
    for (const token of isNative ? input.registryTokens : [input.token]) {
      for (const spender of input.knownSpenders) {
        postconditions.push({
          kind: 'ALLOWANCE_UNCHANGED',
          token,
          owner: input.user,
          spender,
        });
      }
    }

    // CODE_UNCHANGED: EIP-7702 delegation invariant
    postconditions.push({
      kind: 'CODE_UNCHANGED',
      account: input.user,
    });
  } else if (input.taskKind === 'APPROVE') {
    // T2: approve(spender, amount) — post-allowance must equal `amount`
    postconditions.push({
      kind: 'ALLOWANCE_EQ',
      token: input.token,
      owner: input.user,
      spender: input.recipientOrSpender,
      value: input.amount,
    });
    postconditions.push({
      kind: 'CODE_UNCHANGED',
      account: input.user,
    });
  } else {
    // REVOKE: approve(spender, 0) — post-allowance must be 0
    postconditions.push({
      kind: 'ALLOWANCE_EQ',
      token: input.token,
      owner: input.user,
      spender: input.recipientOrSpender,
      value: '0',
    });
    postconditions.push({
      kind: 'CODE_UNCHANGED',
      account: input.user,
    });
  }

  return AssertionSpec.parse({ version: 'AS.v1', postconditions });
}

/**
 * Compiles a canonical AssertionSpec for a batch of actions.
 */
export function compileBatchAssertionSpec(inputs: AssertionCompilerInput[]): AssertionSpec {
  const postconditions: Postcondition[] = [];
  const codeUnchangedAccounts = new Set<string>();

  for (const input of inputs) {
    const singleSpec = compileAssertionSpec(input);
    for (const post of singleSpec.postconditions) {
      if (post.kind === 'CODE_UNCHANGED') {
        const key = post.account.toLowerCase();
        if (codeUnchangedAccounts.has(key)) continue;
        codeUnchangedAccounts.add(key);
      }
      postconditions.push(post);
    }
  }

  return AssertionSpec.parse({ version: 'AS.v1', postconditions });
}
