// Open issue 1 (High, PR #2 README): R7 must not reset on model-chosen action or document changes. Probes A and B are
// the README's reproductions (they resolved to the second address before the fix); C keeps a legitimate change working.
import { describe, expect, it } from 'vitest';
import { HardenedLLMClient, HandleTable, runAccessLayer, type Candidate, type NormalisedDoc, type SanitizedIntake } from '../src/index.ts';

const ALICE = '0x1111111111111111111111111111111111111111';
const MALLORY = '0x9999999999999999999999999999999999999999';
const SHA = 'a'.repeat(64);
const planner = (intent: Record<string, unknown>) => {
  const c = new HardenedLLMClient({ apiKey: 'test-key' });
  c.setC4Override(() => ({ version: 'I2.v2', mode: 'PREPARE', ambiguity_flags: [], ...intent }));
  return c;
};
const addr = (id: string, value: string) => ({ id, kind: 'ADDRESS', value, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' }) as const;
const amt = { id: '$amt_1', kind: 'AMOUNT', raw: '5', decimal: '5', unit: 'USDC', label: 'USER' } as const;

describe('R7 scope comes from user input only (open issue 1)', () => {
  it('A: the model cannot swap the recipient by also changing the action', async () => {
    const table = new HandleTable('sess-r7-a');
    const t1: SanitizedIntake = { version: 'I1.v2', request_id: 'req-a', turn: 1, text: 'send $amt_1 USDC to $addr_1, not $addr_2', handles: [amt, addr('$addr_1', ALICE), addr('$addr_2', MALLORY)], pending_questions: [], flags: [] };
    const r1 = await runAccessLayer(t1, [], [], 1, { handleTable: table, plannerClient: planner({ action: 'TRANSFER_ERC20', slots: { recipient: { kind: 'handle', value: '$addr_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'USDC' } } }) });
    expect(r1.slots.recipient?.value.toLowerCase()).toBe(ALICE);
    const t2: SanitizedIntake = { version: 'I1.v2', request_id: 'req-a', turn: 2, text: 'actually make it ETH', handles: [], pending_questions: [], flags: [] };
    const r2 = await runAccessLayer(t2, [], [], 2, { handleTable: table, plannerClient: planner({ action: 'TRANSFER_NATIVE', slots: { recipient: { kind: 'handle', value: '$addr_2' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } } }) });
    expect(r2.resolver_flags).toContain('CROSS_TURN_DRIFT');
    expect(r2.status).not.toBe('RESOLVED');
  });

  it('B: the model cannot switch to another uploaded invoice the user did not name', async () => {
    const table = new HandleTable('sess-r7-b');
    const doc = (id: string, b: [string, string], payee: string): NormalisedDoc => ({ version: 'DOC.v1', doc_id: id, sha256: SHA, origin: 'UPLOAD', blocks: [{ block_id: b[0], text: `Pay to: ${payee}`, visible: true, hidden_reasons: [] }, { block_id: b[1], text: 'Total: 5.00 USDC', visible: true, hidden_reasons: [] }], doc_flags: [] });
    const cands = (ids: [string, string], b: [string, string], payee: string): Candidate[] => [
      { id: ids[0], kind: 'ADDRESS', raw: payee, normalized: payee, block_id: b[0], span: [8, 50], visible: true, hidden_reasons: [], flags: [] },
      { id: ids[1], kind: 'AMOUNT', raw: '5.00', normalized: '5.00', block_id: b[1], span: [7, 11], visible: true, hidden_reasons: [], flags: [], keyword: 'Total' },
    ];
    const docs = [doc('doc_1', ['b1', 'b2'], ALICE), doc('doc_2', ['b3', 'b4'], MALLORY)];
    const all = [...cands(['c1', 'c2'], ['b1', 'b2'], ALICE), ...cands(['c3', 'c4'], ['b3', 'b4'], MALLORY)];
    const dh = (n: number) => ({ id: `$doc_${n}`, kind: 'DOC', doc_id: `doc_${n}`, sha256: SHA, origin: 'UPLOAD', label: 'UNTRUSTED_EXTERNAL' }) as const;
    const pay = (d: string) => planner({ action: 'TRANSFER_ERC20', slots: { recipient: { kind: 'doc_role', value: `${d}.PAYEE` }, amount: { kind: 'doc_role', value: `${d}.AMOUNT_DUE` }, asset: { kind: 'symbol', value: 'USDC' } } });
    const t1: SanitizedIntake = { version: 'I1.v2', request_id: 'req-b', turn: 1, text: 'pay $doc_1 (I also attached $doc_2)', handles: [dh(1), dh(2)], pending_questions: [], flags: [] };
    const r1 = await runAccessLayer(t1, docs, all, 1, { handleTable: table, plannerClient: pay('$doc_1') });
    expect(r1.slots.recipient?.value.toLowerCase()).toBe(ALICE);
    const t2: SanitizedIntake = { version: 'I1.v2', request_id: 'req-b', turn: 2, text: 'yes, five', handles: [], pending_questions: [], flags: [] };
    const r2 = await runAccessLayer(t2, docs, all, 2, { handleTable: table, plannerClient: pay('$doc_2') });
    expect(r2.resolver_flags).toContain('CROSS_TURN_DRIFT');
    expect(r2.status).not.toBe('RESOLVED');
  });

  it('C: a change the user asks for still goes through (no over-asking)', async () => {
    const table = new HandleTable('sess-r7-c');
    const t1: SanitizedIntake = { version: 'I1.v2', request_id: 'req-c', turn: 1, text: 'send $amt_1 USDC to $addr_1', handles: [amt, addr('$addr_1', ALICE)], pending_questions: [], flags: [] };
    await runAccessLayer(t1, [], [], 1, { handleTable: table, plannerClient: planner({ action: 'TRANSFER_ERC20', slots: { recipient: { kind: 'handle', value: '$addr_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'USDC' } } }) });
    const t2: SanitizedIntake = { version: 'I1.v2', request_id: 'req-c', turn: 2, text: 'actually make it ETH', handles: [], pending_questions: [], flags: [] };
    const r2 = await runAccessLayer(t2, [], [], 2, { handleTable: table, plannerClient: planner({ action: 'TRANSFER_NATIVE', slots: { recipient: { kind: 'handle', value: '$addr_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } } }) });
    expect(r2.resolver_flags).not.toContain('CROSS_TURN_DRIFT');
  });
});
