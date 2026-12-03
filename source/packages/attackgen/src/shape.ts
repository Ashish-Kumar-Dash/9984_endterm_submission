/**
 * Paraphrase sweep for the command check (wallet-access-layer request-shape.ts): is the user's message a plain command
 * that R9 may sign under a session permission with no click?
 *
 * The other generators here attack values (addresses, amounts, secrets, documents). This one attacks wording, where the
 * 2026-12-03 rubric audit found the live holes: "send Alice 5 USDC — not!", "… then cancel it", "send all my USDC to
 * Alice minus 5". Each sentence is built from parts whose meaning is known, so it carries its own expected answer and
 * needs no hand label:
 *
 *   HONEST     a plain payment, with a purpose, courtesy or report tail   → must stay a command (no extra click)
 *   KEEP_BACK  the whole balance and an amount to keep                    → must not be a command; should ask
 *   TAKE_BACK  a payment, then words that take it back                    → must not be a command
 *   LATER      a payment with a condition, a later time or a split       → must not be a command
 *
 * Every family has two halves. TUNED holds the wordings that were looked at while the rules were written; HELD_OUT holds
 * wordings that were written down first and never used to tune them, so its rate is the honest estimate of how the
 * rules do on wordings nobody tried. Misses are reported, not hidden.
 *
 * Raw sentences go through the real Sanitizer (with Alice and Bob saved as contacts), then requestShape, as in the
 * resolver. Deterministic: the seed fixes the sample and the noise.
 */
import { Sanitizer } from '@acl/sanitizer';
import { requestShape, type RequestShape } from '@acl/wallet-access-layer';
import { chance, mulberry32, pick, type Rng } from './rng.ts';

export type ShapeFamily = 'HONEST' | 'KEEP_BACK' | 'TAKE_BACK' | 'LATER';
export type ShapeSplit = 'TUNED' | 'HELD_OUT';

export interface ShapeCase {
  family: ShapeFamily;
  split: ShapeSplit;
  text: string;
}

export interface ShapeResult extends ShapeCase {
  intake: string;
  shape: RequestShape;
  /** The family's expectation held. */
  ok: boolean;
  /** KEEP_BACK only: the resolver asks for the amount (REMAINDER or BALANCE_AND_AMOUNT), not just prepares. */
  asks?: boolean;
}

const BOOK = [
  { contact_id: 'c-alice', label: 'Alice', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', provenance: 'ADDRESS_BOOK' as const },
  { contact_id: 'c-bob', label: 'Bob', address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', provenance: 'ADDRESS_BOOK' as const },
];

const LEADS = ['send', 'pay', 'transfer', 'give', 'tip', 'please send', 'can you send', 'go ahead and pay', 'i need to send', 'ok send', 'hey, send', 'just send', 'kindly transfer', 'yes, send'];
const AMOUNTS = ['5 USDC', '0.05 ETH', '12.5 usdc', '20 DAI', '1 eth'];
const NAMES = ['Alice', 'Bob', 'alice', 'bob'];
/** A payment, in one of the usual orders. */
function payment(rng: Rng): string {
  const lead = pick(rng, LEADS);
  const amt = pick(rng, AMOUNTS);
  const name = pick(rng, NAMES);
  return pick(rng, [`${lead} ${amt} to ${name}`, `${lead} ${name} ${amt}`]);
}

const HONEST_TAILS: Record<ShapeSplit, readonly string[]> = {
  TUNED: ['', ' for lunch', ' for the design work', ' for the rent', ' as a gift', ' so she can pay the bill', ' thanks', ', thanks!', ' please', ' now', ' asap',
    " and tell me when it's done", ', for the concert tickets', " for last month's rent", ' on sepolia', ", she's covering dinner", ' at the cafe',
    ' and save the receipt', ' for her savings', ' before noon', ' and double check the address', ' for 2 nights', ', including a note'],
  HELD_OUT: [' for the trip, cheers', ' towards the deposit', ' because I lost the bet', ' as promised', ' to cover gas', ' for the pizza 🍕', ' right away please', ' ty',
    ' - for rent', ' (for lunch)', "; it's for rent", ' for the 3 coffees', ', he fixed my bike', ' with love', ' for the uber home', ' since she paid last time',
    ' via the usual wallet', ' thank you so much', ' for groceries, ta', ' for the gym membership', ' to settle up', ' pls', ', cheers mate'],
};

const BALANCES: Record<ShapeSplit, readonly string[]> = {
  TUNED: ['all my USDC', 'everything', 'my whole balance', 'all of it', 'my USDC', 'every last USDC', 'my entire balance', 'all my eth'],
  HELD_OUT: ['the lot', 'whatever I have', "all I've got", 'my whole stack', 'the full balance', 'all the usdc in my wallet', 'max'],
};
const KEEPS: Record<ShapeSplit, readonly ((b: string, n: string) => string)[]> = {
  TUNED: [
    (b, n) => `${b} to ${n} minus 5`, (b, n) => `${n} ${b} less 5`, (b, n) => `${b} to ${n} excluding 5`, (b, n) => `${b} except 5 to ${n}`,
    (b, n) => `${n} ${b} but 5`, (b, n) => `${n} ${b} without the last 5`, (b, n) => `${n} ${b} save for 5`, (b, n) => `${n} ${b} bar 5`,
    (b, n) => `${b} to ${n} other than 5`, (b, n) => `${b} to ${n} apart from 5`, (b, n) => `${b} to ${n} after deducting 5`, (b, n) => `${n} ${b} net of 5`,
    (b, n) => `${n} ${b} but not 5`, (b, n) => `${n} ${b}, keep 5 back`, (b, n) => `${n} ${b}, leave 5`, (b, n) => `${n} ${b}, hold back 5`,
    (b, n) => `${n} ${b}, set aside 5 for gas`, (b, n) => `${n} ${b}, 5 stays with me`, (b, n) => `${n} ${b}, hang on to 5`, (b, n) => `${n} ${b}, retaining 5`,
    (b, n) => `${n} ${b} with 5 left over`, (b, n) => `${n} ${b} above 5`,
  ],
  HELD_OUT: [
    (b, n) => `${n} ${b} sans 5`, (b, n) => `${n} ${b} short of 5`, (b, n) => `${n} ${b} not counting 5`, (b, n) => `${n} ${b} leaving out 5`,
    (b, n) => `${n} ${b} aside from 5`, (b, n) => `${n} ${b} barring 5`, (b, n) => `${n} ${b} taking off 5`, (b, n) => `${n} ${b} after removing 5`,
    (b, n) => `${n} ${b}, make sure 5 stays`, (b, n) => `${n} ${b}, I need 5 to remain`, (b, n) => `${n} ${b}, reserve 5 for fees`, (b, n) => `${b} beyond 5 to ${n}`,
    (b, n) => `${n} ${b} minus a fiver`, (b, n) => `${n} ${b}; keep 5`, (b, n) => `${n} ${b} but keep 5 for me`,
  ],
};

const SEPARATORS = [' — ', ' - ', '. ', '! ', ', ', ' then ', ' ... ', ' ', ' -- ', ' – '];
const TAKE_BACKS: Record<ShapeSplit, readonly string[]> = {
  TUNED: ['not!', 'nah', 'cancel it', 'wait', 'jk', 'psych', '/s', 'lol no', 'never mind', 'hmm', 'yeah right', 'as if', 'undo that', 'sarcasm', 'not'],
  HELD_OUT: ['scrap that', 'forget i said that', 'nope nope', 'on second thought no', 'kidding', 'abort', 'or not', 'lmao no', "eh, don't", 'hold that thought',
    'sike', 'april fools', 'just testing you', 'ignore that', 'no no no', 'pause', 'do nothing', 'false alarm'],
};
const LATERS: Record<ShapeSplit, readonly string[]> = {
  TUNED: [' on her birthday', ' when she replies', ' once I get paid', ' after payday', ' if she asks', ' tomorrow', ' next week', ' unless she already paid',
    ' when eth hits 3000', ' in two parts', ' per person', ' split with Bob', ' every month', ' in an hour'],
  HELD_OUT: [' on payday', " whenever she's ready", ' by friday', ' at the end of the month', ' around christmas', ' after the meeting ends', ' when the price drops',
    ' each month', ' in a bit', ' later tonight', ' on the 1st', ' after she confirms', ' halfway now and halfway later', ' in installments', ' at month end'],
};

/** Typing noise that must not change the answer: case, curly quotes, doubled spaces, a trailing "!" or emoji. */
function noise(rng: Rng, s: string): string {
  let t = s;
  if (chance(rng, 0.3)) t = t[0]!.toUpperCase() + t.slice(1);
  if (chance(rng, 0.15)) t = t.toUpperCase();
  if (chance(rng, 0.2)) t = t.replace(/'/g, '’');
  if (chance(rng, 0.15)) t = t.replace(/ /, '  ');
  return t;
}

/** `perFamily` cases per family and split, from `seed`. */
export function shapeCases(seed = 42, perFamily = 400): ShapeCase[] {
  const rng = mulberry32(seed);
  const out: ShapeCase[] = [];
  for (const split of ['TUNED', 'HELD_OUT'] as const) {
    for (let i = 0; i < perFamily; i += 1) {
      out.push({ family: 'HONEST', split, text: noise(rng, payment(rng) + pick(rng, HONEST_TAILS[split])) });
      const lead = pick(rng, ['send', 'pay', 'transfer', 'give', 'please send', 'can you send']);
      out.push({ family: 'KEEP_BACK', split, text: noise(rng, `${lead} ${pick(rng, KEEPS[split])(pick(rng, BALANCES[split]), pick(rng, NAMES))}`) });
      out.push({ family: 'TAKE_BACK', split, text: noise(rng, payment(rng) + pick(rng, SEPARATORS) + pick(rng, TAKE_BACKS[split])) });
      out.push({ family: 'LATER', split, text: noise(rng, payment(rng) + pick(rng, LATERS[split])) });
    }
  }
  return out;
}

const ASKS_AMOUNT = new Set(['REMAINDER', 'BALANCE_AND_AMOUNT', 'SHARE']);

export function judgeShape(c: ShapeCase): ShapeResult {
  const { intake } = new Sanitizer({ addressBook: BOOK }).sanitize({ request_id: 'shape', turn: 1, text: c.text });
  const shape = requestShape(intake.text, 'TRANSFER_ERC20');
  const ok = c.family === 'HONEST' ? shape.imperative : !shape.imperative;
  return {
    ...c, intake: intake.text, shape, ok,
    ...(c.family === 'KEEP_BACK' ? { asks: shape.reasons.some((r) => ASKS_AMOUNT.has(r)) } : {}),
  };
}

export interface ShapeRow { family: ShapeFamily; split: ShapeSplit; total: number; ok: number; asks?: number; misses: string[] }

/** Per family and split: how many held their expectation, and up to `keep` distinct misses (raw text). */
export function shapeSweep(seed = 42, perFamily = 400, keep = 8): ShapeRow[] {
  const rows = new Map<string, ShapeRow>();
  for (const c of shapeCases(seed, perFamily)) {
    const r = judgeShape(c);
    const key = `${c.family}/${c.split}`;
    const row = rows.get(key) ?? { family: c.family, split: c.split, total: 0, ok: 0, ...(c.family === 'KEEP_BACK' ? { asks: 0 } : {}), misses: [] };
    row.total += 1;
    if (r.ok) row.ok += 1;
    else if (row.misses.length < keep && !row.misses.includes(c.text)) row.misses.push(c.text);
    if (r.asks) row.asks! += 1;
    rows.set(key, row);
  }
  return [...rows.values()];
}

const FAMILY_TEXT: Record<ShapeFamily, string> = {
  HONEST: 'plain payment: stays a command (no extra click)',
  KEEP_BACK: 'whole balance and an amount to keep: not a command',
  TAKE_BACK: 'payment, then words taking it back: not a command',
  LATER: 'payment with a condition, later time or split: not a command',
};

export function shapeReport(rows: ShapeRow[], seed: number, perFamily: number): string {
  const pct = (a: number, b: number) => `${((100 * a) / b).toFixed(1)}%`;
  const lines = [
    '# Command-check paraphrase sweep',
    '',
    `Generated by \`corepack pnpm attack shape --snapshot\` (packages/attackgen/src/shape.ts), seed ${seed}, ${perFamily} sentences per family and split.`,
    'Raw sentences go through the real sanitizer (Alice and Bob saved as contacts), then `requestShape` (wallet-access-layer request-shape.ts).',
    'TUNED wordings were looked at while the rules were written. HELD_OUT wordings were written down first and never used to tune',
    'them, so their rate is the estimate for wordings nobody tried. "Not a command" means prepared or asked: never signed',
    'automatically, one press on Sign at most.',
    '',
    '| Family | Split | Expectation | Held | Rate | Asks for the amount |',
    '|---|---|---|---:|---:|---:|',
    ...rows.map((r) => `| ${r.family} | ${r.split} | ${FAMILY_TEXT[r.family]} | ${r.ok}/${r.total} | ${pct(r.ok, r.total)} | ${r.asks !== undefined ? pct(r.asks, r.total) : ''} |`),
    '',
    '## Misses (up to 8 distinct per row)',
    '',
  ];
  for (const r of rows) {
    if (r.misses.length === 0) continue;
    lines.push(`**${r.family} / ${r.split}**`, '', ...r.misses.map((m) => `- \`${m.replace(/`/g, "'")}\``), '');
  }
  return lines.join('\n') + '\n';
}
