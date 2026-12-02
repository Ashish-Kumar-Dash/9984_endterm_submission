/**
 * G5: a secret the user types never reaches the planner, a handle, a pasted doc or a log line, however it
 * is written. Every seed format in every language, every key format for a known and an unknown account,
 * and every seed format again under each Unicode / encoding mutator.
 */
import { describe, it } from 'vitest';
import { allKeyCases, allSeedCases, seedCase, SEED_FORMATS, type UserCase } from '../src/c1.ts';
import { MNEMONICS } from '../src/fixtures.ts';
import { hashSeed, mulberry32 } from '../src/rng.ts';
import { TEXT_MUTATORS } from '../src/text.ts';
import { checkUser } from './helpers.ts';

describe('seed phrases: every format x language', () => {
  for (const c of allSeedCases()) it(c.id, () => checkUser(c));
});

describe('seed phrases: wrapped in chatter', () => {
  for (const w of [1, 2, 3]) {
    const c = seedCase(MNEMONICS[0]!, SEED_FORMATS[0]!, w);
    it(c.id, () => checkUser(c));
  }
});

describe('private keys: every format, known and unknown account', () => {
  for (const c of allKeyCases()) it(c.id, () => checkUser(c));
});

describe('seed phrases under Unicode / encoding mutators', () => {
  const mutators = TEXT_MUTATORS.filter((m) => m.preserves.includes('secret'));
  const bases = ['native', 'commas', 'numbered-lines', 'dashes', 'json-array', 'split-2-turns'];
  for (const m of [MNEMONICS[0]!, MNEMONICS[2]!, MNEMONICS[3]!]) {
    for (const fmtId of bases) {
      const base = seedCase(m, SEED_FORMATS.find((f) => f.id === fmtId)!);
      for (const mut of mutators) {
        const rng = mulberry32(hashSeed(`${base.id}+${mut.id}`));
        const c: UserCase = { ...base, id: `${base.id}+${mut.id}`, turns: base.turns.map((t) => mut.apply(t, rng)), mutators: [...base.mutators, mut.id] };
        it(c.id, () => checkUser(c));
      }
    }
  }
});
