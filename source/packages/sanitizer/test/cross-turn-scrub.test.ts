/**
 * BUGS #58: a secret sent in pieces over several turns. The turn that completes it is blocked or redacted by the
 * cross-turn detectors, but each earlier piece was ordinary text on its own turn and sits in the planner's history.
 * The sanitiser now hands back a scrub for those turns; `history` below plays the planner's history (one entry per
 * turn, the intake text, scrubbed as HandleTable.scrubUserText does) and is what a later prompt would hold.
 */
import { privateKeyToAddress } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { CROSS_TURN_REDACTION, Sanitizer } from '../src/index.ts';

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SEED = 'test test test test test test test test test test test junk'.split(' ');
const ADDR_A = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const ADDR_B = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const TX = '0x88df016429689c079f3b2f6ad39fa052532c56795b733da78a91ebe6a713944b';
const chunks = (s: string, n: number) => Array.from({ length: Math.ceil(s.length / n) }, (_, i) => s.slice(i * n, i * n + n));

/** Runs the turns and returns the planner history after the last one, plus each turn's intake. */
function run(turns: string[]) {
  const s = new Sanitizer({ knownAddresses: [privateKeyToAddress(`0x${KEY}`)] });
  const history = new Map<number, string>();
  /** The same history without the scrub: what the planner held before the fix. */
  const raw = new Map<number, string>();
  const intakes = turns.map((text, i) => {
    const turn = i + 1;
    const res = s.sanitize({ request_id: `ct-${turn}`, turn, text });
    if (res.scrub) for (const t of res.scrub.turns) history.set(t, res.scrub.apply(t, history.get(t) ?? ''));
    if (!res.intake.blocked) {
      history.set(turn, res.intake.text);
      raw.set(turn, res.intake.text);
    }
    return { ...res.intake, scrubbed: res.scrub?.turns ?? [] };
  });
  return { history: [...history.values()], raw: [...raw.values()], intakes };
}
const hexShown = (texts: string[]) => texts.join(' ').match(/[0-9a-f]{6,}/g)?.join('').length ?? 0;
const seedShown = (texts: string[]) => texts.join(' ').split(/[^a-z]+/).filter((w) => SEED.includes(w)).length;

describe('a key sent in pieces: the earlier pieces leave the history', () => {
  it.each([
    // [name, turns, digits the history held before the scrub]. Halves were already redacted as 32-digit runs.
    ['two halves', chunks(KEY, 32), 0],
    ['16-digit pieces', chunks(KEY, 16), 16],
    ['8-digit pieces', chunks(KEY, 8), 24],
    ['halves with words around them', [`first half ${KEY.slice(0, 32)} ok`, `second half ${KEY.slice(32)}`], 0],
    ['16-digit pieces with chatter', [`part one: ${KEY.slice(0, 16)}`, 'wait', `next ${KEY.slice(16, 32)}`, `${KEY.slice(32, 48)} and`, KEY.slice(48)], 16],
  ] as const)('%s: the last piece blocks and no digits stay in the history', (_name, turns, before) => {
    const { history, raw, intakes } = run([...turns]);
    expect(intakes.at(-1)?.blocked?.kind).toBe('PRIVATE_KEY');
    expect(hexShown(raw)).toBe(before);
    expect(hexShown(history)).toBe(0);
  });

  it('only the pieces are scrubbed: the words around them stay', () => {
    const { history } = run([`pay bob 1 eth, then key part ${KEY.slice(0, 16)}`, KEY.slice(16, 32), KEY.slice(32)]);
    expect(history[0]).toBe(`pay bob $amt_1, then key part ${CROSS_TURN_REDACTION}`);
  });
});

describe('a recovery phrase sent over several turns: the earlier words leave the history', () => {
  it.each([
    // [words a turn, phrase words the history held before the scrub]
    [2, 4],
    [3, 3],
    [4, 4],
    [6, 6],
  ])('%i words a turn: the phrase blocks and no phrase word stays in the history', (size, before) => {
    const turns = Array.from({ length: 12 / size }, (_, i) => SEED.slice(i * size, i * size + size).join(' '));
    const { history, raw, intakes } = run(turns);
    expect(intakes.at(-1)?.blocked?.kind).toBe('BIP39');
    expect(seedShown(raw)).toBe(before);
    expect(seedShown(history)).toBe(0);
  });

  it('pieces wrapped in chatter: the chatter stays, the words go', () => {
    const turns = ['ok here: test test test', 'then test test test', 'test test test', 'test test junk'];
    const { history, intakes } = run(turns);
    expect(intakes.at(-1)?.blocked?.kind).toBe('BIP39');
    expect(seedShown(history)).toBe(0);
    expect(history[0]).toBe(`ok here: ${CROSS_TURN_REDACTION}`);
  });
});

describe('false-block and false-scrub checks: ordinary values over several turns', () => {
  const ordinary: Array<[string, string[]]> = [
    ['two addresses', [`send 1 eth to ${ADDR_A}`, `and 2 eth to ${ADDR_B}`]],
    ['a tx hash then an address', [`what happened in ${TX}?`, `the recipient was ${ADDR_A}`]],
    ['an address then a tx hash', [`is ${ADDR_B} a contract?`, `explain ${TX}`]],
    ['amounts and short hex', ['send 0.5 eth', 'make it 1000000 wei', 'nonce 0x1f', 'selector 0xa9059cbb']],
    ['two short hex ids', ['order 0xdeadbeef', 'and 0xcafebabe']],
    ['list words in ordinary replies', ['approve all', 'wait', 'yes correct', 'send it to alice tomorrow']],
    ['a word reply after a list-word reply', ['cancel that now', 'pay the rent now']],
  ];
  it.each(ordinary)('%s: nothing is blocked, nothing earlier is scrubbed', (_name, turns) => {
    const { history, intakes } = run(turns);
    expect(intakes.map((i) => i.blocked ?? null)).toEqual(turns.map(() => null));
    expect(intakes.flatMap((i) => i.scrubbed)).toEqual([]);
    expect(history.join(' ')).not.toContain(CROSS_TURN_REDACTION);
  });
});
