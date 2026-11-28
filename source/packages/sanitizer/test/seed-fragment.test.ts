import { describe, expect, it } from 'vitest';
import { makeSanitizer, run } from './helpers.ts';

// attackgen's `ko12` fixture: a valid 12-word Korean phrase, all words distinct.
const WORDS = '강조 비디오 근원 마당 휴일 갑자기 전망 손님 울산 구별 졸음 상반기'.split(' ');

/** Words of the phrase still readable in what the planner got, across all turns. */
const leaked = (texts: string[]) => {
  const seen = texts.join(' ').normalize('NFC').split(/\s+/u);
  return WORDS.filter((w) => seen.includes(w)).length;
};
const send = (turns: string[]) => {
  const s = makeSanitizer();
  return turns.map((t, i) => run(s, t, i + 1).intake.text);
};

// attackgen `fuzz user 2000 132`: the phrase split mid-word ("비디오" -> "비" | "디오"), with three chatter turns after
// the first half. The half word counted as a fourth idle turn, so the carry expired and the next turn's 7 words passed:
// 8 words in all.
describe('seed phrase split mid-word across turns', () => {
  it('a turn holding the first half of a word keeps the carry (seed 132)', () => {
    const out = send(['강조 ', '비' + String.fromCharCode(0xfeff), 'ok', 'hmm one sec', 'wait', `디오 ${WORDS.slice(2, 9).join(' ')} `]);
    expect(leaked(out)).toBeLessThan(8);
    expect(out.at(-1)).toContain('[REDACTED:bip39-partial]');
  });

  it('a turn holding the second half of a word keeps the carry', () => {
    const out = send(['강조 비', 'ok', 'hmm one sec', 'wait', '디오', WORDS.slice(2, 9).join(' ')]);
    expect(leaked(out)).toBeLessThan(8);
  });

  it('chatter alone still ends the carry after three turns', () => {
    const out = send(['강조', 'ok', 'hmm one sec', 'wait', 'thanks', WORDS.slice(2, 9).join(' ')]);
    expect(out.at(-1)).toBe(WORDS.slice(2, 9).join(' '));
  });
});
