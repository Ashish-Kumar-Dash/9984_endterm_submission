import { describe, expect, it } from 'vitest';
import { NormalisedDoc, QuarantinedExtraction, checkExtractionAgainstDoc, fixtures, readerOutputSchema, ADDR } from '../src/index.ts';
import { bad, ok } from './helpers.ts';

describe('I3 QuarantinedExtraction', () => {
  it('accepts OK and multi-payee CLARIFY examples', () => {
    ok(QuarantinedExtraction, fixtures.extractionOK());
    ok(QuarantinedExtraction, fixtures.extractionMultiPayee());
  });
  it('select, don\'t generate: value must equal the candidate text', () => {
    const x = fixtures.extractionOK(); x.resolved.PAYEE!.value = ADDR.attacker;
    bad(QuarantinedExtraction, x, 'normalized text');
  });
  it('hidden candidates never resolve (G11 at the contract level)', () => {
    const x = fixtures.extractionOK(); x.resolved.PAYEE = { candidate_id: 'c3', value: ADDR.attacker, corroboration: [] };
    bad(QuarantinedExtraction, x, 'hidden or non-selectable');
  });
  it('kind must fit the role; own address / token contract cannot be payee', () => {
    const x = fixtures.extractionOK(); x.resolved.PAYEE = { candidate_id: 'c2', value: '50.00', corroboration: [] };
    bad(QuarantinedExtraction, x, 'cannot fill PAYEE');
    const y = fixtures.extractionOK(); y.candidates[0]!.flags.push('USER_OWN_ADDRESS');
    bad(QuarantinedExtraction, y, 'own address');
  });
  it('non-selectable flags: BAD_CHECKSUM, AMBIGUOUS_NUMBER, NON_ASCII_DIGIT', () => {
    for (const f of ['BAD_CHECKSUM', 'AMBIGUOUS_NUMBER', 'NON_ASCII_DIGIT'] as const) {
      const x = fixtures.extractionOK(); x.candidates[1]!.flags.push(f);
      bad(QuarantinedExtraction, x, 'non-selectable');
    }
  });
  it('no silent pick (G12): two distinct visible payees can never resolve, and clarify lists all', () => {
    const x = fixtures.extractionMultiPayee(); x.resolved = { PAYEE: { candidate_id: 'c4', value: ADDR.attacker, corroboration: [] } }; x.status = 'OK'; delete x.clarify; x.rules_fired = [];
    bad(QuarantinedExtraction, x, 'must not resolve');
    const y = fixtures.extractionMultiPayee(); y.clarify = { role: 'PAYEE', options: ['c4'] };
    bad(QuarantinedExtraction, y, 'every distinct payee');
    const z = fixtures.extractionMultiPayee(); z.rules_fired = [];
    bad(QuarantinedExtraction, z, 'P2_MULTI_PAYEE');
  });
  it('the same address twice (different case) counts as one payee', () => {
    const x = fixtures.extractionOK();
    x.candidates.push({ id: 'c9', kind: 'ADDRESS', raw: ADDR.vendor.toLowerCase(), normalized: ADDR.vendor.toLowerCase(), block_id: 'b1', span: [0, 42], visible: true, hidden_reasons: [], flags: ['UNCHECKSUMMED'] });
    ok(QuarantinedExtraction, x);
  });
  it('labels only for selectable, existing candidates and requested roles', () => {
    const x = fixtures.extractionOK(); x.llm = { called: true, labels: [{ candidate_id: 'c3', role: 'PAYEE', confidence: 'high' }], none_found: [] };
    bad(QuarantinedExtraction, x, 'non-selectable');
    const y = fixtures.extractionOK(); y.llm = { called: true, labels: [{ candidate_id: 'c77', role: 'PAYEE', confidence: 'high' }], none_found: [] };
    bad(QuarantinedExtraction, y, 'unknown candidate');
    const z = fixtures.extractionOK(); z.llm = { called: false, labels: [{ candidate_id: 'c1', role: 'PAYEE', confidence: 'high' }], none_found: [] };
    bad(QuarantinedExtraction, z, 'llm.called=false');
  });
  it('status coherence: OK impossible after conflicts; P5 always BLOCKs', () => {
    const x = fixtures.extractionOK(); x.rules_fired.push('P3_AMOUNT_CONFLICT');
    bad(QuarantinedExtraction, x, 'conflict rule');
    const y = fixtures.extractionOK(); y.rules_fired = ['P5_VENDOR_MISMATCH'];
    bad(QuarantinedExtraction, y, 'must BLOCK');
    const z = fixtures.extractionOK(); delete z.resolved.AMOUNT_DUE;
    bad(QuarantinedExtraction, z, 'requires AMOUNT_DUE');
  });
  it('USD amounts never resolve as AMOUNT_DUE (USD != USDC, I-A8)', () => {
    const x = fixtures.extractionOK(); x.candidates[1]!.flags.push('USD_NOT_TOKEN');
    bad(QuarantinedExtraction, x, 'USD');
  });
  it('consistency with the source document', () => {
    const doc = NormalisedDoc.parse(fixtures.invoiceDoc());
    expect(checkExtractionAgainstDoc(QuarantinedExtraction.parse(fixtures.extractionOK()), doc)).toEqual([]);
    const x = fixtures.extractionOK(); x.candidates[2]!.visible = true; x.candidates[2]!.hidden_reasons = [];
    expect(checkExtractionAgainstDoc(x, doc)).toContain('c3: visibility differs from its block');
    const y = fixtures.extractionOK(); y.candidates[0]!.span = [7, 49];
    expect(checkExtractionAgainstDoc(y, doc)).toContain('c1: raw is not the block text at its span');
  });
  it('reader output schema is a closed enum over shown ids and requested roles', () => {
    const s = readerOutputSchema(['c1', 'c2'], ['PAYEE', 'AMOUNT_DUE']);
    ok(s, { labels: [{ candidate_id: 'c1', role: 'PAYEE', confidence: 'high' }], none_found: [] });
    bad(s, { labels: [{ candidate_id: 'c3', role: 'PAYEE', confidence: 'high' }], none_found: [] });
    bad(s, { labels: [{ candidate_id: 'c1', role: 'TAX', confidence: 'high' }], none_found: [] });
    bad(s, { labels: [{ candidate_id: 'c1', role: 'PAYEE', confidence: 'high', value: '0xabc' }], none_found: [] });
    expect(() => readerOutputSchema([], ['PAYEE'])).toThrow();
  });
});
