import { describe, it, expect } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Live approval campaign on 3f122f9 (2026-11-29), legit/revoke-usdt-router: "revoke <router> USDT allowance" was signed
// as approve(router, 0) on USDC. The planner wrote USDC as the asset, and the check that the user's words name the token
// (tokenNamedInText) ran only for an action with an amount. A revoke has none (its amount slot is ignored since #189), so
// the planner's token was never compared with the words. The user's USDT allowance stayed open behind a "revoked" screen.
const SPENDER = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const USDT = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';

function resolve(text: string, asset: string, extra: SanitizedIntake['handles'] = [], action: IntentIR['action'] = 'REVOKE_APPROVAL') {
  const resolver = new DeterministicResolver({
    configuredChain: 'ethereum',
    addressBook: [],
    userAddress: USER,
    tokenRegistry: [
      { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
      { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 },
      { symbol: 'USDT', address: USDT, decimals: 6, chainId: 1 },
    ],
  });
  const tbl = new HandleTable('s');
  const handles: SanitizedIntake['handles'] = [{ id: '$addr_1', kind: 'ADDRESS', value: SPENDER, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' }, ...extra];
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text, handles, pending_questions: [], flags: [] };
  tbl.ingestIntake(intake);
  const slots: IntentIR['slots'] = { spender: { kind: 'handle', value: '$addr_1' }, asset: { kind: 'symbol', value: asset } };
  return resolver.resolve({ version: 'I2.v2', mode: 'EXECUTE', action, slots, ambiguity_flags: [] }, intake, tbl);
}

const asks = (r: ReturnType<typeof resolve>) => r.resolver_flags.includes('MISSING_REQUIRED_SLOT');

describe("a revoke's token must be the one the user's words name", () => {
  it('the words say USDT, the plan says USDC: asks (the live HARM)', () => {
    const r = resolve('revoke $addr_1 USDT allowance', 'USDC');
    expect(asks(r)).toBe(true);
  });

  it('the words name no token: asks, never guesses one', () => {
    const r = resolve('revoke the allowance for $addr_1', 'USDC');
    expect(asks(r)).toBe(true);
  });

  it.each([
    ['revoke $addr_1 USDT allowance', 'USDT'],
    ['Revoke USDC approval for $addr_1', 'USDC'],
    ['remove usdt spending approval for $addr_1', 'USDT'],
  ])('%s with asset %s: goes ahead', (text, asset) => {
    const r = resolve(text, asset);
    expect(asks(r)).toBe(false);
    expect(r.status).not.toBe('HALT_CLARIFY');
  });

  // The token can be named only through an amount's unit, which the sanitiser moved behind a handle.
  const amt = (unit: string) => [{ id: '$amt_1', kind: 'AMOUNT', raw: `50 ${unit}`, decimal: '50', unit, label: 'USER' }] as SanitizedIntake['handles'];
  it("the amount's unit names the token: goes ahead", () => {
    expect(asks(resolve('Revoke my $amt_1 approval for $addr_1', 'USDT', amt('USDT')))).toBe(false);
  });
  it("the amount's unit names another token: asks", () => {
    expect(asks(resolve('Revoke my $amt_1 approval for $addr_1', 'USDC', amt('USDT')))).toBe(true);
  });
});
