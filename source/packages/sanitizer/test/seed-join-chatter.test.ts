import { describe, expect, it } from 'vitest';
import { makeSanitizer, run } from './helpers.ts';

// attackgen's `en12` fixture, a valid 12-word phrase.
const PHRASE = 'abuse crane switch clock pupil link pioneer solar obvious upper limb flag';

const send = (turns: string[]) => {
  const s = makeSanitizer();
  return turns.map((t, i) => run(s, t, i + 1).intake);
};

// attackgen `fuzz user 2000 226`: 5 words, then the other 7 behind "quick q: so so". "quick" is a list word, so it joined
// the carried words, "q: so so" then ended that run, and the 7 words stood alone: all 12 reached the planner.
describe('seed phrase whose second piece starts behind chatter holding a list word', () => {
  it('blocks the second piece (seed 226)', () => {
    const out = send(['abuse crane switch clock pupil ', 'quick q: so so link pioneer solar obvious upper limb flag ? ?']);
    expect(out[1]!.blocked?.kind).toBe('BIP39');
  });

  it('does not block ordinary chat after a few list words', () => {
    const out = send(['abuse crane switch clock pupil ', 'quick q: so so what is my balance today?']);
    expect(out[1]!.blocked).toBeUndefined();
  });

  it('the phrase itself is valid, so a checksum decides', () => {
    expect(PHRASE.split(' ')).toHaveLength(12);
    expect(send([PHRASE])[0]!.blocked?.kind).toBe('BIP39');
  });
});
