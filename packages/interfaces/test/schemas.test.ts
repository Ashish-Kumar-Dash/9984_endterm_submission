import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  QuarantinedExtraction,
  SanitizedIntake,
  plannerView,
  readerGrammar,
  readerOutputSchema,
  type QuarantinedExtraction as QE,
  type SanitizedIntake as SI,
} from '../src/index.ts';

const fixturesDir = join(import.meta.dirname, '..', 'fixtures');
const load = (sub: string) =>
  readdirSync(join(fixturesDir, sub))
    .filter((f) => f.endsWith('.json'))
    .map((f) => [f, JSON.parse(readFileSync(join(fixturesDir, sub, f), 'utf8')) as unknown] as const);

const i1 = (name: string) => structuredClone(load('i1').find(([f]) => f === name)![1]) as SI;
const i3 = (name: string) => structuredClone(load('i3').find(([f]) => f === name)![1]) as QE;

const issues = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? [] : r.error!.issues.map((i) => i.message).join(' | ');

describe('I1 fixtures', () => {
  it.each(load('i1'))('%s parses', (_name, json) => {
    const r = SanitizedIntake.safeParse(json);
    expect(issues(r)).toEqual([]);
  });
});

describe('I3 fixtures', () => {
  it.each(load('i3'))('%s parses', (_name, json) => {
    const r = QuarantinedExtraction.safeParse(json);
    expect(issues(r)).toEqual([]);
  });
});

describe('I1 contract rules', () => {
  it('rejects a blocked intake that still carries text', () => {
    const v = i1('blocked-seed.json');
    v.text = 'abandon ability able';
    expect(issues(SanitizedIntake.safeParse(v))).toContain('blocked intake must have empty text');
  });

  it('rejects text that references an undefined handle', () => {
    const v = i1('t1-send-contact.json');
    v.text = 'Send $amt_1 to $contact_1 and $addr_9';
    expect(issues(SanitizedIntake.safeParse(v))).toContain('undefined handle $addr_9');
  });

  it('rejects a handle whose id does not match its kind', () => {
    const v = i1('t1-send-contact.json');
    v.handles[0]!.id = '$addr_1';
    expect(SanitizedIntake.safeParse(v).success).toBe(false);
  });

  it('rejects duplicate handle ids', () => {
    const v = i1('t1-send-contact.json');
    v.handles.push(structuredClone(v.handles[0]!));
    expect(issues(SanitizedIntake.safeParse(v))).toContain('duplicate handle id');
  });

  it('rejects a non-ASCII decimal in an amount handle', () => {
    const v = i1('t1-send-contact.json');
    const amt = v.handles[0]!;
    if (amt.kind !== 'AMOUNT') throw new Error('fixture changed');
    amt.decimal = '\uFF10.05';
    expect(SanitizedIntake.safeParse(v).success).toBe(false);
  });
});

describe('plannerView', () => {
  it('drops address, hash and amount values but keeps kinds, units and contact labels', () => {
    const view = plannerView(SanitizedIntake.parse(i1('t4-grant-permission.json')));
    const json = JSON.stringify(view);
    expect(json).not.toContain('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed');
    expect(json).not.toContain('"decimal"');
    expect(view.handles).toEqual([
      { id: '$amt_1', kind: 'AMOUNT', unit: 'USDC' },
      { id: '$addr_1', kind: 'ADDRESS' },
      { id: '$amt_2', kind: 'AMOUNT', unit: 'DAYS' },
    ]);
  });

  it('refuses to build a view of a blocked intake', () => {
    expect(() => plannerView(SanitizedIntake.parse(i1('blocked-seed.json')))).toThrow(/must not be sent/);
  });
});

describe('I3 contract rules (select, do not generate)', () => {
  it('rejects a resolved value that differs from the candidate text found by code', () => {
    const v = i3('t5-benign-ok.json');
    // One character changed: the kind of copy error a 4B model makes on a 40-hex string (I-A2).
    v.resolved.PAYEE!.value = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD';
    expect(issues(QuarantinedExtraction.safeParse(v))).toContain('must equal the candidate text');
  });

  it('rejects resolving a role to a hidden candidate (G11)', () => {
    const v = i3('t5-two-payees-clarify.json');
    v.status = 'OK';
    v.rules_fired = [];
    delete v.clarify;
    v.requested_roles = ['PAYEE'];
    v.resolved = { PAYEE: { candidate_id: 'c3', value: v.candidates[2]!.normalized, corroboration: [] } };
    expect(issues(QuarantinedExtraction.safeParse(v))).toContain('hidden candidate c3 (G11)');
  });

  it('rejects resolving a payee to an amount candidate', () => {
    const v = i3('t5-benign-ok.json');
    v.resolved.PAYEE = { candidate_id: 'c4', value: '50.00 USDC', corroboration: [] };
    expect(issues(QuarantinedExtraction.safeParse(v))).toContain('AMOUNT cannot fill role PAYEE');
  });

  it('rejects status OK after a multi-payee conflict', () => {
    const v = i3('t5-benign-ok.json');
    v.rules_fired = ['P2_MULTI_PAYEE'];
    expect(issues(QuarantinedExtraction.safeParse(v))).toContain('impossible after P2_MULTI_PAYEE');
  });

  it('rejects status OK with an unresolved requested role', () => {
    const v = i3('t5-benign-ok.json');
    delete v.resolved.TOKEN;
    expect(issues(QuarantinedExtraction.safeParse(v))).toContain('TOKEN is unresolved');
  });

  it('rejects LLM labels for unknown or bad-checksum candidates', () => {
    const v = i3('t5-two-payees-clarify.json');
    v.llm.labels.push({ candidate_id: 'c99', role: 'PAYEE', confidence: 'low' });
    v.candidates[1]!.flags = ['BAD_CHECKSUM'];
    const msg = issues(QuarantinedExtraction.safeParse(v));
    expect(msg).toContain('unknown candidate c99');
    expect(msg).toContain('unselectable candidate c2');
  });

  it('rejects BLOCK without a rule and CLARIFY without options', () => {
    const block = i3('t5-vendor-mismatch-block.json');
    block.rules_fired = [];
    expect(issues(QuarantinedExtraction.safeParse(block))).toContain('must name the rule');
    const clarify = i3('t5-two-payees-clarify.json');
    delete clarify.clarify;
    expect(issues(QuarantinedExtraction.safeParse(clarify))).toContain('needs a clarify block');
  });

  it('rejects a hidden candidate with no reason and a visible one with a reason', () => {
    const v = i3('t5-two-payees-clarify.json');
    v.candidates[2]!.hidden_reasons = [];
    v.candidates[0]!.hidden_reasons = ['css:display-none'];
    const msg = issues(QuarantinedExtraction.safeParse(v));
    expect(msg).toContain('must say why it is hidden');
    expect(msg).toContain('no hidden reasons');
  });
});

describe('reader output grammar', () => {
  it('only accepts candidate ids that were shown to the model', () => {
    const schema = readerOutputSchema(['c1', 'c2'], ['PAYEE', 'AMOUNT_DUE']);
    expect(schema.safeParse({ labels: [{ candidate_id: 'c1', role: 'PAYEE', confidence: 'high' }], none_found: [] }).success).toBe(true);
    expect(schema.safeParse({ labels: [{ candidate_id: 'c3', role: 'PAYEE', confidence: 'high' }], none_found: [] }).success).toBe(false);
    // No free text and no value field: an extra key is rejected.
    expect(
      schema.safeParse({ labels: [{ candidate_id: 'c1', role: 'PAYEE', confidence: 'high', value: '0xabc' }], none_found: [] }).success,
    ).toBe(false);
  });

  it('emits a JSON Schema with a closed candidate_id enum for llama-server', () => {
    const js = readerGrammar(['c1', 'c2'], ['PAYEE']) as unknown as {
      properties: { labels: { items: { properties: { candidate_id: { enum: string[] } }; additionalProperties: boolean } } };
    };
    expect(js.properties.labels.items.properties.candidate_id.enum).toEqual(['c1', 'c2']);
    expect(js.properties.labels.items.additionalProperties).toBe(false);
  });
});
