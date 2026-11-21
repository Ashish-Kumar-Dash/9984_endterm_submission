/**
 * A private key written in groups of different lengths, wrapped at any width, or sent a few digits a turn
 * (privacy re-review 2026-11-21). GROUPED_HEX took only groups of one length, so "ac0974bec3 9a17e36 ba4a..." fell
 * apart into pieces under 16 digits: the user's own key reached the planner, the egress check and the logs whole, and
 * a key sent 8 digits a turn was never blocked. Negatives: amounts, short refs, addresses and hex-looking prose.
 */
import { describe, expect, it } from 'vitest';
import { containsSecret, redactForLog, redactSecrets } from '../src/index.ts';
import { ALICE, TEST_KEY, TEST_KEY_ADDRESS, makeSanitizer, run } from './helpers.ts';

/** A valid key of no known account. */
const OTHER_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const groups = (s: string, lens: number[], sep = ' ') => {
  const out: string[] = [];
  let at = 0;
  for (const n of lens) {
    out.push(s.slice(at, at + n));
    at += n;
  }
  if (at < s.length) out.push(s.slice(at));
  return out.join(sep);
};
const wrap = (s: string, width: number) => s.match(new RegExp(`.{1,${width}}`, 'g'))!.join('\n');
/** Longest run of hex digits left in the text: what a model could still read of a key. */
const longestHex = (s: string) => Math.max(0, ...(s.match(/[0-9a-f]+/gi) ?? []).map((m) => m.length));

describe('a key in irregular groups (one message)', () => {
  it.each([
    ['groups 10/7/20/27', groups(TEST_KEY, [10, 7, 20])],
    ['groups 16/16/8/24', groups(TEST_KEY, [16, 16, 8])],
    ['0x, wrapped at 20', wrap(`0x${TEST_KEY}`, 20)],
    ['wrapped at 44', wrap(TEST_KEY, 44)],
    ['two lines, 30 and 34', `${TEST_KEY.slice(0, 30)}\n${TEST_KEY.slice(30)}`],
    ['dashes and colons', groups(TEST_KEY, [12, 5, 30], ':').replace(':', '-')],
    ['with hex-looking words around it', `add ${groups(TEST_KEY, [10, 7, 20])} be`],
  ])("the user's own key, %s, is blocked", (_label, text) => {
    const r = run(makeSanitizer(), `backup notes\n${text}`);
    expect(r.intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it.each([
    ['groups 10/7/20/27', groups(OTHER_KEY, [10, 7, 20])],
    ['0x, wrapped at 20', wrap(`0x${OTHER_KEY}`, 20)],
    ['wrapped at 44', wrap(OTHER_KEY, 44)],
  ])('an unknown 32-byte value, %s, is held back and asked about', (_label, text) => {
    const r = run(makeSanitizer(), `backup notes\n${text}`);
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.text).toContain('[PENDING_HEX32_1]');
    expect(longestHex(r.intake.text.replace(/\[[A-Z_0-9:-]+\]/g, ''))).toBeLessThan(8);
  });

  it('an unknown value called a key is blocked', () => {
    expect(run(makeSanitizer(), `my private key is ${groups(OTHER_KEY, [10, 7, 20])}`).intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('most of a key (48..63 digits) in irregular groups is redacted', () => {
    const r = run(makeSanitizer(), `notes ${groups(OTHER_KEY.slice(0, 52), [11, 9, 20])}`);
    expect(r.intake.text).toBe('notes [REDACTED:hex]');
  });
});

describe('the same forms outside chat', () => {
  const text = `{"note":"${groups(TEST_KEY, [10, 7, 20])}"}`;
  it('egress blocks a body holding the own key in irregular groups', () => {
    expect(containsSecret(text, { knownAddresses: [TEST_KEY_ADDRESS] })).toBe(true);
  });
  it('the audit log and crash traces redact it', () => {
    expect(redactSecrets(text, { knownAddresses: [TEST_KEY_ADDRESS] })).not.toMatch(/[0-9a-f]{7}/);
    expect(redactForLog(`key ${groups(OTHER_KEY, [10, 7, 20])}`)).toBe('key [REDACTED:hex32]');
  });
  it('egress still passes an unknown value (only known accounts are recognisable: a tx hash looks the same)', () => {
    expect(containsSecret(`{"note":"${groups(OTHER_KEY, [10, 7, 20])}"}`, { knownAddresses: [TEST_KEY_ADDRESS] })).toBe(false);
  });
});

describe('a key sent a few digits a turn', () => {
  const eights = (k: string) => k.match(/.{8}/g)!;

  it("the user's own key: at most 40 digits reach the model, the rest is redacted, the last piece blocks", () => {
    const s = makeSanitizer();
    const out = eights(TEST_KEY).map((piece, i) => run(s, piece, i + 1));
    const shown = out.slice(0, 7).filter((r) => !r.intake.blocked && /^[0-9a-f]+$/.test(r.intake.text)).length * 8;
    expect(shown).toBeLessThanOrEqual(40);
    expect(out.slice(5, 7).map((r) => r.intake.text)).toEqual(['[REDACTED:hex]', '[REDACTED:hex]']);
    expect(out[7]!.intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('chatter between the pieces does not reset them', () => {
    const s = makeSanitizer();
    let t = 0;
    let last;
    for (const piece of eights(TEST_KEY)) {
      last = run(s, piece, ++t);
      run(s, 'ok', ++t);
    }
    expect(last!.intake.blocked?.kind).toBe('PRIVATE_KEY');
  });

  it('a short piece needs a digit and a letter to start: amounts and words are not pieces', () => {
    const s = makeSanitizer();
    for (const [i, reply] of ['1000000', 'decade', '250000', 'facade'].entries()) {
      expect(run(s, reply, i + 1).intake.text).not.toContain('REDACTED');
    }
  });
});

describe('left alone', () => {
  it.each([
    ['amounts', 'pay 100 250 300 450 500 750 1000 1250 1500 2000 2500 3000 3500 4000 4500 5000'],
    ['an address and a short ref', `send 1 ETH to ${ALICE.address} for invoice 1a2b3c4d`],
    ['two addresses', `${ALICE.address} ${ALICE.address}`],
    ['hex-looking prose', 'a bad cafe faced a deaf bee; add a decade of facade beef, fade, dead, bead, cede, ebbed'],
    ['short refs of different lengths', 'order ab12cd ref 9f3e21a7 batch 77de0 lot c4f1'],
  ])('%s', (_label, text) => {
    const r = run(makeSanitizer(), text);
    expect(r.intake.blocked).toBeUndefined();
    expect(r.intake.text).not.toContain('REDACTED');
    expect(r.intake.text).not.toContain('PENDING_HEX32');
  });
});
