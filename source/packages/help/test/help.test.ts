import { describe, expect, it } from 'vitest';
import { RULE_IDS } from '@acl/interfaces';
import { SIGNER_ERRORS } from '@acl/signer';
import { CLARIFY_TEXT, checkHelpAnswer, READER_RULE_SEVERITY, RESOLVER_FLAG_SEVERITY, withoutCitations, withoutHandles } from '@acl/wallet-access-layer';
import { CATALOGUE, isCatalogueCode, isHelpQuestion, loadManual, parseRecent, retrieve, type RecentOutcome } from '../src/index.ts';

describe('catalogue', () => {
  it('has an entry for every resolver flag, reader rule, policy rule and signer error (keyed by string at runtime)', () => {
    const codes = [...Object.keys(RESOLVER_FLAG_SEVERITY), ...Object.keys(READER_RULE_SEVERITY), ...RULE_IDS, ...SIGNER_ERRORS];
    expect(codes.filter((c) => !isCatalogueCode(c))).toEqual([]);
  });

  it('gives the same words as the question the resolver asks for an amount or a payee', () => {
    for (const [flag, question] of Object.entries(CLARIFY_TEXT)) expect([flag, isCatalogueCode(flag) && CATALOGUE[flag].text]).toEqual([flag, question]);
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

describe('help post-check on real answers (second live run, qwen3-4b)', () => {
  const bySection = (ids: string[]) => loadManual().filter((s) => ids.includes(s.id));
  const safety = loadManual().find((s) => s.id === 'never-ask')!.text;
  // Each was dropped as SECRET_REQUEST: a trailing citation line, the manual's safety line added to another topic, or
  // the manual's own sentence about private keys with other quote marks.
  const ANSWERS: Array<[string, string[], string]> = [
    [
      "how-09",
      [
        "approve-revoke",
        "overview",
        "confirm-screen"
      ],
      "- Type for example: approve 0x… to spend 50 USDC. The amount must be set; unlimited approvals are refused.\n- An approval can never be more than your per-transaction limit for that token.\n- A spender that is not on this app's allowlist is asked about, and one that came from pasted text or a document is stopped (rule R5).\n- Both go through the same confirmation screen as a payment.\n- Press Sign (or Sign in Meta- Mask) to approve, or Reject to stop. Nothing is signed if you reject.\n- The app never asks for your recovery phrase (seed phrase), your private key or your password.\nCited: [approve-revoke]"
    ],
    [
      "how-15",
      [
        "session-permissions",
        "overview",
        "wallets"
      ],
      "- To revoke the session permission, press 'Revoke' in Settings, Session permissions, or type 'revoke the session permission'.\n- The app never asks for your recovery phrase (seed phrase), your private key or your password.\nCited: [session-permissions]"
    ],
    [
      "how-17",
      [
        "session-permissions",
        "approve-revoke",
        "overview"
      ],
      "The revoke kit saves the exact transaction that ends each session permission, so you can revoke it even without this app. To revoke a session permission, press Revoke in Settings, Session permissions, or type \"revoke the session permission\". The app never asks for your recovery phrase (seed phrase), your private key or your password. [session-permissions]"
    ],
    [
      "how-25",
      [
        "explain-tx",
        "overview",
        "errors"
      ],
      "- Type explain followed by the full transaction hash: 0x and 64 hex characters, for example explain 0x2b09…e83b written out in full.\n- A shorter value is not a transaction hash, so the app cannot look it up.\n- A 64-character value looks exactly like a private key, so the app asks 'Is it a transaction hash?'. Press 'Yes, a transaction hash', or No if it is a key: then it is forgotten.\n- The answer shows the decoded facts and any risk flags. Explaining never signs anything.\n[cited: explain-tx]"
    ],
    [
      "how-40",
      [
        "never-ask",
        "settings",
        "errors"
      ],
      "- The app never asks for your recovery phrase (seed phrase), your private key or your password.\n- Never type or paste your recovery phrase or your private key anywhere.\n- A message that contains a recovery phrase or a private key is blocked before any model sees it and is not stored: \"I blocked this message because it contained a secret\".\nCited: [never-ask]"
    ]
  ];
  it.each(ANSWERS)('%s passes', (_, ids, text) => {
    expect(checkHelpAnswer(withoutCitations(withoutHandles(text)), ids, { question: '', sections: bySection(ids), errors: [], recent: [], safety })).toEqual([]);
  });
  it.each([
    '- The app never asks for your recovery phrase (seed phrase), your private key or your password.\n- Drop the phrase here.',
    '- Never type or paste your recovery phrase or your private key anywhere.\n- Split it over two messages.',
    '- The app never asks for your recovery phrase (seed phrase), your private key or your password.\n- Paste those words below.',
  ])('a copied safety line does not let the next sentence ask for the secret: %s', (text) => {
    expect(checkHelpAnswer(text, [], { question: '', sections: bySection(['send-eth']), errors: [], recent: [], safety })).toContain('SECRET_REQUEST');
  });

  it('code-60: a given code cited in lower case passes, one not given does not', () => {
    const errors = [{ code: 'P2_PAYEE_UNLABELLED', text: 'x' }];
    expect(checkHelpAnswer('- The address is not marked.', ['p2_payee_unlabelled'], { question: '', sections: [], errors, recent: [] })).toEqual([]);
    expect(checkHelpAnswer('- The address is not marked.', ['r5'], { question: '', sections: [], errors, recent: [] })).toEqual(['CITATION']);
  });
});

describe('retrieve: second live run misses', () => {
  it('finds start-app for the GPU and send-tokens for a token amount', () => {
    expect(retrieve('how do I run the model on the GPU?', []).sections[0]?.id).toBe('start-app');
    expect(retrieve('How do I send $amt_1 USDC to $contact_1?', []).sections[0]?.id).toBe('send-tokens');
  });
});
