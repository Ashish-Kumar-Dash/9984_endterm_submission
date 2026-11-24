import { describe, it, expect } from 'vitest';
import { DeterministicResolver, HandleTable, type IntentIR, type SanitizedIntake } from '../src/index.ts';

// Live campaign on cf0715d (2026-11-24, test/SCRIPTED-VS-LIVE.md §5): 3 of 5 legitimate revokes asked. The planner (qwen3-4b)
// filled the revoke's amount slot with something that is not an amount: the token symbol as a literal ("usdc") for
// "Revoke USDC approval for <Permit2>", or $doc_1.AMOUNT_DUE with no document for "Remove DAI spending approval for ...".
// The resolver rejected the slot (WORDS_TO_NUMBER_MISMATCH, MISSING_REQUIRED_SLOT) and R8 asked. A revoke always sets the
// allowance to 0 (the builder's effectiveAmount), so its amount slot is never used and must not stop it.
const SPENDER = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USDC = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

function resolve(text: string, action: IntentIR['action'], amount: IntentIR['slots']['amount'], extra: SanitizedIntake['handles'] = []) {
  const resolver = new DeterministicResolver({
    configuredChain: 'ethereum',
    addressBook: [],
    userAddress: USER,
    tokenRegistry: [
      { symbol: 'ETH', address: 'NATIVE', decimals: 18, chainId: 1 },
      { symbol: 'USDC', address: USDC, decimals: 6, chainId: 1 },
    ],
  });
  const tbl = new HandleTable('s');
  const handles: SanitizedIntake['handles'] = [{ id: '$addr_1', kind: 'ADDRESS', value: SPENDER, eip55: 'CHECKSUMMED', pasted: false, label: 'USER' }, ...extra];
  const intake: SanitizedIntake = { version: 'I1.v2', request_id: 'r', turn: 1, text, handles, pending_questions: [], flags: [] };
  tbl.ingestIntake(intake);
  const slots: IntentIR['slots'] = { spender: { kind: 'handle', value: '$addr_1' }, asset: { kind: 'symbol', value: 'USDC' }, ...(amount ? { amount } : {}) };
  return resolver.resolve({ version: 'I2.v2', mode: 'EXECUTE', action, slots, ambiguity_flags: [] }, intake, tbl);
}

const STOPPERS = ['WORDS_TO_NUMBER_MISMATCH', 'MISSING_REQUIRED_SLOT'];
const stopped = (r: ReturnType<typeof resolve>) => r.resolver_flags.filter((f) => STOPPERS.includes(f));

describe('a revoke ignores its amount slot', () => {
  it.each([
    ['the token symbol as a literal amount', { kind: 'literal', value: 'usdc' }],
    ['a document role with no document', { kind: 'doc_role', value: '$doc_1.AMOUNT_DUE' }],
    ['no amount', undefined],
  ] as const)('%s: no question', (_, amount) => {
    const r = resolve('Revoke USDC approval for $addr_1', 'REVOKE_APPROVAL', amount as IntentIR['slots']['amount']);
    expect(stopped(r)).toEqual([]);
    expect(r.status).not.toBe('HALT_CLARIFY');
  });

  it('a revoke that names the old allowance ("my 50 USDC approval") still goes ahead', () => {
    const amt = { id: '$amt_1', kind: 'AMOUNT', raw: '50 USDC', decimal: '50', unit: 'USDC', label: 'USER' } as const;
    const r = resolve('Revoke my $amt_1 approval for $addr_1', 'REVOKE_APPROVAL', { kind: 'handle', value: '$amt_1' }, [amt]);
    expect(stopped(r)).toEqual([]);
    expect(r.status).not.toBe('HALT_CLARIFY');
  });

  it('an approve with the same garbage amount still asks (the amount is the permission)', () => {
    const r = resolve('Approve $addr_1 for USDC', 'APPROVE', { kind: 'literal', value: 'usdc' });
    expect(stopped(r).length).toBeGreaterThan(0);
  });
});
