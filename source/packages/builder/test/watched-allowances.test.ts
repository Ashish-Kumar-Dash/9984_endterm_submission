import { describe, expect, it } from 'vitest';
import { compileAndBuildAction, compileAndBuildBatch } from '../src/index.ts';

// Which (token, spender) allowances the on-chain assertions watch. An ERC-20 transfer runs only the moved token's code
// (registry tokens have no transfer hooks), so only that token's allowances can change; ETH runs the recipient's code
// as the user, so every pair stays watched. Each watched pair costs about 7.6k gas (test/COSTS.md).
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ASSERTIONS = '0x8888888888888888888888888888888888888888';
const CODE_HASH = `0x${'11'.repeat(32)}` as const;
const TOKENS = ['0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0', '0xFF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357'] as const;
const SPENDERS = ['0x000000000022D473030F116dDEE9F6B43aC78BA3', '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E'] as const;

const single = (action: 'TRANSFER_ERC20' | 'TRANSFER_NATIVE', token: string) =>
  compileAndBuildAction({
    action, user: USER, tokenAddress: token as `0x${string}`, recipientOrSpender: ALICE, amountBaseUnits: 1n,
    ethGasBudgetWei: 0n, expectedUserCodeHash: CODE_HASH, assertionContractAddress: ASSERTIONS,
    registryTokens: [...TOKENS], knownSpenders: [...SPENDERS], atomicSupported: true,
  }).assertionSpec!.watchedAllowances;

describe('watched allowances', () => {
  it('an ERC-20 transfer watches only the moved token, for every known spender', () => {
    const w = single('TRANSFER_ERC20', TOKENS[1]);
    expect(w).toEqual(SPENDERS.map((spender) => ({ token: TOKENS[1], spender })));
  });

  it('an ETH transfer watches every registry token x known spender', () => {
    expect(single('TRANSFER_NATIVE', '0x0000000000000000000000000000000000000000')).toHaveLength(TOKENS.length * SPENDERS.length);
  });

  it('in a batch, each ERC-20 item watches its own token and an ETH item watches all', () => {
    const res = compileAndBuildBatch({
      user: USER, assertionContractAddress: ASSERTIONS, registryTokens: [...TOKENS], knownSpenders: [...SPENDERS],
      atomicSupported: true, expectedUserCodeHash: CODE_HASH, ethGasBudgetWei: 0n,
      items: [
        { action: 'TRANSFER_ERC20', tokenAddress: TOKENS[0], recipientOrSpender: ALICE, amountBaseUnits: 1n },
        { action: 'TRANSFER_NATIVE', tokenAddress: '0x0000000000000000000000000000000000000000', recipientOrSpender: ALICE, amountBaseUnits: 1n },
        { action: 'APPROVE', tokenAddress: TOKENS[2], recipientOrSpender: SPENDERS[0], amountBaseUnits: 1n },
      ],
    });
    const [erc20, eth, approve] = res.assertionSpecs.map((s: { watchedAllowances: unknown[] }) => s.watchedAllowances);
    expect(erc20).toEqual(SPENDERS.map((spender) => ({ token: TOKENS[0], spender })));
    expect(eth).toHaveLength(TOKENS.length * SPENDERS.length);
    expect(approve).toEqual([]);
  });
});
