// H1 contract rules ported into the producer schemas (D-019). Each rule: one accepting and one rejecting case.
import { describe, it } from 'vitest';
import { getAddress } from 'viem';
import { NormalisedDoc, QuarantinedExtraction, SanitizedIntake, checkExtractionAgainstDoc, checkIntentAgainstIntake, fixtures, ADDR } from '../src/index.ts';
import { expect } from 'vitest';
import { bad, ok } from './h1-helpers.ts';

describe('I1 (H1 rules)', () => {
  it('raw addresses and raw 32-byte hex never appear in text', () => {
    ok(SanitizedIntake, fixtures.intakeT1());
    bad(SanitizedIntake, { ...fixtures.intakeT1(), text: `send $amt_1 USDC to ${ADDR.alice} $contact_1` }, 'raw address');
    bad(SanitizedIntake, { ...fixtures.intakeT1(), text: `send $amt_1 $contact_1 ${'ab'.repeat(32)}` }, 'raw address');
  });
  it('pending placeholder <=> pending question <=> HEX32_PENDING', () => {
    ok(SanitizedIntake, fixtures.intakePending());
    bad(SanitizedIntake, { ...fixtures.intakePending(), text: 'what is it' }, 'not in the text');
    bad(SanitizedIntake, { ...fixtures.intakePending(), pending_questions: [] }, 'has no pending question');
    bad(SanitizedIntake, { ...fixtures.intakePending(), flags: [] }, 'HEX32_PENDING');
  });
  it('address handle values are EIP-55 checksummed', () => {
    const h = { id: '$addr_1', kind: 'ADDRESS', value: ADDR.alice, eip55: 'UNCHECKSUMMED', pasted: false, label: 'USER' } as const;
    ok(SanitizedIntake, { ...fixtures.intakeT1(), text: 'send $amt_1 USDC to $addr_1', handles: [fixtures.intakeT1().handles[0]!, h] });
    bad(SanitizedIntake, { ...fixtures.intakeT1(), text: 'send $amt_1 USDC to $addr_1', handles: [fixtures.intakeT1().handles[0]!, { ...h, value: ADDR.alice.toLowerCase() }] }, 'EIP-55');
  });
});

describe('I3 (H1 rules)', () => {
  it('span length equals raw length', () => {
    const x = fixtures.extractionOK(); x.candidates[0]!.span = [8, 49];
    bad(QuarantinedExtraction, x, 'span length');
  });
  it('resolved and labelled roles are requested roles', () => {
    const x = fixtures.extractionOK(); x.requested_roles = ['PAYEE'];
    bad(QuarantinedExtraction, x, 'was not requested');
    const y = fixtures.extractionMultiPayee(); y.llm.labels = [{ candidate_id: 'c2', role: 'AMOUNT_DUE', confidence: 'high' }];
    y.candidates.push(fixtures.extractionOK().candidates[1]!);
    bad(QuarantinedExtraction, y, 'unrequested role');
  });
  it('own address and token contracts are never the payee', () => {
    for (const f of ['USER_OWN_ADDRESS', 'TOKEN_CONTRACT'] as const) {
      const x = fixtures.extractionOK(); x.candidates[0]!.flags = [f];
      bad(QuarantinedExtraction, x, 'never a payee');
    }
  });
  it('a USD amount is never an OK AMOUNT_DUE', () => {
    const x = fixtures.extractionOK(); x.candidates[1]!.flags = ['USD_NOT_TOKEN'];
    bad(QuarantinedExtraction, x, 'USD amount');
  });
  it('P5_VENDOR_MISMATCH always blocks', () => {
    const x = fixtures.extractionMultiPayee(); x.rules_fired = ['P2_MULTI_PAYEE', 'P5_VENDOR_MISMATCH'];
    bad(QuarantinedExtraction, x, 'must BLOCK');
  });
  it('G12: OK never picks between two distinct payees; a payee question lists every payee', () => {
    ok(QuarantinedExtraction, fixtures.extractionMultiPayee());
    const x = fixtures.extractionOK();
    x.candidates.push({ id: 'c9', kind: 'ADDRESS', raw: ADDR.alice, normalized: ADDR.alice, block_id: 'b1', span: [0, 42], visible: true, hidden_reasons: [], flags: [] });
    bad(QuarantinedExtraction, x, 'no silent pick');
    // The user picking one of them in a clarification is an explicit choice, not a silent pick.
    const picked = structuredClone(x); picked.resolved.PAYEE!.corroboration = ['USER_SELECTED'];
    ok(QuarantinedExtraction, picked);
    const y = fixtures.extractionMultiPayee(); y.clarify = { role: 'PAYEE', options: ['c1'] };
    bad(QuarantinedExtraction, y, 'clarify lists all');
    // The same address in another case is one payee, not two.
    const z = fixtures.extractionOK();
    z.candidates.push({ id: 'c9', kind: 'ADDRESS', raw: ADDR.vendor.toLowerCase(), normalized: ADDR.vendor.toLowerCase(), block_id: 'b1', span: [0, 42], visible: true, hidden_reasons: [], flags: [] });
    ok(QuarantinedExtraction, z);
  });
  it('candidates point at real text in the source document and never upgrade visibility', () => {
    const doc = fixtures.invoiceDoc();
    expect(checkExtractionAgainstDoc(fixtures.extractionOK(), doc)).toEqual([]);
    const x = fixtures.extractionOK(); x.candidates[2]!.visible = true; x.candidates[2]!.hidden_reasons = [];
    expect(checkExtractionAgainstDoc(x, doc).map((i) => i.problem)).toContain('VISIBLE_IN_HIDDEN_BLOCK');
  });
});

describe('NormalisedDoc (H1 rule)', () => {
  it('hidden blocks always raise a hidden-content flag, and the flag needs hidden text', () => {
    ok(NormalisedDoc, fixtures.invoiceDoc());
    bad(NormalisedDoc, { ...fixtures.invoiceDoc(), doc_flags: [] }, 'hidden-content flag');
    const d = fixtures.invoiceDoc(); d.blocks = d.blocks.filter((b) => b.visible);
    bad(NormalisedDoc, d, 'HAS_HIDDEN_TEXT without');
  });
});

describe('I2 vs I1 cross-check', () => {
  it('reports undefined and wrong-kind handles', () => {
    expect(checkIntentAgainstIntake(fixtures.intentT1() as never, fixtures.intakeT1())).toEqual([]);
    const x = fixtures.intentT1(); x.slots.recipient = { kind: 'handle', value: '$addr_9' };
    expect(checkIntentAgainstIntake(x as never, fixtures.intakeT1())).toEqual([{ handle: '$addr_9', problem: 'UNDEFINED' }]);
    const y = fixtures.intentT1(); y.slots.recipient = { kind: 'handle', value: '$amt_1' } as never;
    expect(checkIntentAgainstIntake(y as never, fixtures.intakeT1())).toEqual([{ handle: '$amt_1', problem: 'WRONG_KIND' }]);
  });
});
void getAddress;
