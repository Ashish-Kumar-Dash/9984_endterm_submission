import { describe, expect, it } from 'vitest';
import { RULE_IDS } from '@acl/interfaces';
import { SIGNER_ERRORS } from '@acl/signer';
import { checkHelpAnswer, READER_RULE_SEVERITY, RESOLVER_FLAG_SEVERITY } from '@acl/wallet-access-layer';
import { isCatalogueCode, isHelpQuestion, loadManual, parseRecent, retrieve, type RecentOutcome } from '../src/index.ts';

describe('catalogue', () => {
  it('has an entry for every resolver flag, reader rule, policy rule and signer error (keyed by string at runtime)', () => {
    const codes = [...Object.keys(RESOLVER_FLAG_SEVERITY), ...Object.keys(READER_RULE_SEVERITY), ...RULE_IDS, ...SIGNER_ERRORS];
    expect(codes.filter((c) => !isCatalogueCode(c))).toEqual([]);
  });
});

describe('manual', () => {
  it('has stable section ids and no numbered steps', () => {
    const ids = loadManual().map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['overview', 'send-eth', 'contacts', 'approve-revoke', 'confirm-screen', 'explain-tx', 'never-ask']));
    expect(new Set(ids).size).toBe(ids.length);
    expect(loadManual().filter((s) => /^\s*\d+[.)]\s/m.test(s.text)).map((s) => s.id)).toEqual([]);
  });

  it('passes the help post-check when an answer repeats a section with other bullets', () => {
    for (const s of loadManual()) {
      const reworded = s.text.replace(/^- /gm, '* ');
      expect([s.id, checkHelpAnswer(reworded, [s.id], { question: '', sections: [s], errors: [], recent: [] })]).toEqual([s.id, []]);
    }
  });
});

describe('retrieve', () => {
  it('keeps manual search and code lookups apart: a code is pinned, sections still come from the manual', () => {
    expect(retrieve('how do I approve and revoke?', [])).toMatchObject({ errors: [] });
    expect(retrieve('how do I approve and revoke?', []).sections[0]?.id).toBe('approve-revoke');
    const named = retrieve('why did R5 stop my approve?', [{ turn: 'last', outcome: 'blocked', codes: ['BUILDER_UNSUPPORTED'] }]);
    expect(named.errors.map((e) => e.code)).toEqual(['R5', 'BUILDER_UNSUPPORTED']);
    expect(named.sections.map((s) => s.id)).toContain('approve-revoke');
  });
});

describe('retrieve: live test misses', () => {
  const R5: RecentOutcome[] = [{ turn: 'last', outcome: 'blocked', codes: ['R5'] }];
  it('gives recent codes only to a question about a failure or a code', () => {
    expect(retrieve('how do I send ETH?', R5)).toMatchObject({ errors: [], recent: [] });
    expect(retrieve('what went wrong?', R5).errors.map((e) => e.code)).toEqual(['R5']);
    expect(retrieve('why?', R5).recent).toEqual(R5);
  });
  it('finds the section for the question, and for the codes of a failure', () => {
    expect(retrieve('how do I reuse a document I uploaded before?', []).sections[0]?.id).toBe('documents');
    expect(retrieve('where can I see my past transactions?', []).sections[0]?.id).toBe('history');
    expect(retrieve('what went wrong?', []).sections[0]?.id).toBe('errors');
    expect(retrieve('why did it stop?', R5).sections.map((s) => s.id)).toContain('approve-revoke');
  });
});

describe('parseRecent', () => {
  it('keeps only catalogue codes and known outcomes, at most three, newest first', () => {
    const got = parseRecent([
      { outcome: 'failed', codes: ['R5', '0x1111111111111111111111111111111111111111', 'send 5 USDC to Bob', 'constructor', 'R5'] },
      { outcome: 'hacked', codes: ['R1'] },
      { outcome: 'succeeded', codes: [] },
      { outcome: 'blocked', codes: ['R2'] },
    ]);
    expect(got).toEqual([{ turn: 'last', outcome: 'failed', codes: ['R5'] }, { turn: 'earlier', outcome: 'succeeded', codes: [] }]);
    expect(parseRecent('R5')).toEqual([]);
  });
});

describe('isHelpQuestion', () => {
  it('matches a question without handles or a bare code, never a request with handles', () => {
    expect(isHelpQuestion('how do I add a contact?', 0)).toBe(true);
    expect(isHelpQuestion(' p2_payee_unlabelled ', 0)).toBe(true);
    expect(isHelpQuestion('send $amt_1 to $contact_1?', 2)).toBe(false);
    expect(isHelpQuestion('send some money', 0)).toBe(false);
  });
});
