import { describe, expect, it } from 'vitest';
import { compileAssertionSpec } from '@acl/assertions';
import { compileAndBuildAction } from '@acl/builder';

// The off-chain spec (confirmation screen, I5 payload) must list the same watched allowances as the on-chain one.
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const CODE_HASH = `0x${'11'.repeat(32)}` as const;
const ETH = '0x0000000000000000000000000000000000000000';
const TOKENS = ['0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0'] as const;
const SPENDERS = ['0x000000000022D473030F116dDEE9F6B43aC78BA3', '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E'] as const;

const onChain = (action: 'TRANSFER_ERC20' | 'TRANSFER_NATIVE', token: string) =>
  compileAndBuildAction({
    action, user: USER, tokenAddress: token as `0x${string}`, recipientOrSpender: ALICE, amountBaseUnits: 1n, ethGasBudgetWei: 0n,
    expectedUserCodeHash: CODE_HASH, assertionContractAddress: ALICE, registryTokens: [...TOKENS], knownSpenders: [...SPENDERS], atomicSupported: true,
  }).assertionSpec!.watchedAllowances.map((w) => `${w.token}|${w.spender}`.toLowerCase());
const offChain = (token: string) =>
  compileAssertionSpec({
    taskKind: 'TRANSFER', user: USER, token: token as `0x${string}`, recipientOrSpender: ALICE, amount: '1', ethGasBudget: '0',
    expectedCodeHash: CODE_HASH, registryTokens: [...TOKENS], knownSpenders: [...SPENDERS],
  }).postconditions.flatMap((p) => (p.kind === 'ALLOWANCE_UNCHANGED' ? [`${p.token}|${p.spender}`.toLowerCase()] : []));

describe('watched allowances: off-chain spec = on-chain spec', () => {
  it('ERC-20 transfer: the moved token x known spenders', () => {
    expect(offChain(TOKENS[1])).toEqual(onChain('TRANSFER_ERC20', TOKENS[1]));
    expect(offChain(TOKENS[1])).toHaveLength(SPENDERS.length);
  });
  it('ETH transfer: every registry token x known spender', () => {
    expect(offChain(ETH)).toEqual(onChain('TRANSFER_NATIVE', ETH));
    expect(offChain(ETH)).toHaveLength(TOKENS.length * SPENDERS.length);
  });
});
