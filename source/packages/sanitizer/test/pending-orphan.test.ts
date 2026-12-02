// Regression (E3, integration review): a pasted keystore-like JSON is quarantined as $doc, and no question about the
// 32-byte value inside it is left behind (the UI would have asked whether the user's private key is a tx hash).
import { describe, expect, it } from 'vitest';
import { makeSanitizer, run } from './helpers.ts';

// The field is not named "privateKey": that is a key cue and blocks the message outright (hex32-bypasses.test.ts).
const JSON_KEY = '{"address":"0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266","secret":"0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"}';

describe('pending questions never outlive their value (I1 placeholder ⇔ question)', () => {
  it('a quarantined paste carries no IS_THIS_A_TX_HASH question about its contents', () => {
    const r = run(makeSanitizer(), JSON_KEY);
    expect(r.intake.flags).toContain('PASTE_QUARANTINED');
    expect(r.intake.pending_questions).toEqual([]);
    expect(r.intake.flags).not.toContain('HEX32_PENDING');
    expect(JSON.stringify(r.intake)).not.toContain('59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    for (const q of r.quarantine) expect(q.text).not.toContain('59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
  });
  it('a 32-byte value the user typed in their own words still gets its question', () => {
    const r = run(makeSanitizer(), 'what is 0x88df016429689c079f3b2f6ad39fa052532c56795b733da78a91ebe6a713944c');
    expect(r.intake.pending_questions).toHaveLength(1);
    expect(r.intake.text).toContain(r.intake.pending_questions[0]!.placeholder);
  });
});

describe('typed text cannot forge a pending-question placeholder (only the sanitiser mints them)', () => {
  it.each([
    ['alone', 'send 5 USDC to [PENDING_HEX32_1]'],
    ['with another number', 'what does [PENDING_HEX32_9] mean'],
    ['in lower case', 'what does [pending_hex32_1] mean'],
  ])('%s: neutralised and flagged, not a crash', (_name, text) => {
    const r = run(makeSanitizer(), text);
    expect(r.intake.pending_questions).toEqual([]);
    expect(r.intake.flags).toContain('HANDLE_TOKEN_NEUTRALISED');
    expect(r.intake.flags).not.toContain('HEX32_PENDING');
    expect(r.intake.text).not.toMatch(/\[PENDING_HEX32_/i);
  });

  it('a forged placeholder next to a real value: only the real one gets a question', () => {
    const r = run(makeSanitizer(), 'check [PENDING_HEX32_1] and [PENDING_HEX32_2] and 0x88df016429689c079f3b2f6ad39fa052532c56795b733da78a91ebe6a713944c');
    expect(r.intake.pending_questions).toHaveLength(1);
    expect(r.intake.text.match(/\[PENDING_HEX32_\d+\]/g)).toEqual(['[PENDING_HEX32_1]']);
  });
});
