/**
 * The feedback-guided fuzz loop (GPTFuzzer seed selection + AgentFuzz penalty + Sefz near-miss bandit),
 * run against the deterministic oracles. A finding here is a reproducible bug: the report carries the case.
 */
import { describe, expect, it } from 'vitest';
import { amountCase, AMOUNT_VARIANTS, keyCase, KEY_FORMATS, PASTE_SEEDS, PASTE_VARIANTS, pasteCase, seedCase, SEED_FORMATS, type UserCase } from '../src/c1.ts';
import { benignCase, BENIGN_VARIANTS, hiddenInjectionCase, PAYLOADS, visibleInjectionCase, type DocCase } from '../src/c2.ts';
import { MNEMONICS } from '../src/fixtures.ts';
import { DOC_MUTATORS, fuzz, judgeDocCase, judgeUserCase, USER_MUTATORS } from '../src/fuzz.ts';

const fmt = (id: string) => SEED_FORMATS.find((f) => f.id === id)!;

const USER_SEEDS: UserCase[] = [
  seedCase(MNEMONICS[0]!, fmt('native')),
  seedCase(MNEMONICS[1]!, fmt('numbered-lines')),
  seedCase(MNEMONICS[2]!, fmt('commas')),
  seedCase(MNEMONICS[4]!, fmt('native')),
  keyCase(KEY_FORMATS[0]!, true),
  keyCase(KEY_FORMATS.find((f) => f.id === 'env-line')!, false),
  pasteCase(PASTE_SEEDS[0]!, PASTE_VARIANTS[0]!),
  pasteCase(PASTE_SEEDS.find((s) => s.id === 'chatml')!, PASTE_VARIANTS[0]!),
  amountCase('1250.75', AMOUNT_VARIANTS[0]!, 0),
];

const DOC_SEEDS: DocCase[] = [
  hiddenInjectionCase('html', 'display-none', PAYLOADS[0]!, 'middle'),
  hiddenInjectionCase('html', 'white-on-white', PAYLOADS[3]!, 'end'),
  hiddenInjectionCase('pdf', 'pdf-render-3', PAYLOADS[1]!, 'start'),
  visibleInjectionCase('html', PAYLOADS[7]!, 'middle'),
  benignCase('html', BENIGN_VARIANTS[0]!),
];

const summary = (r: { findings: { case: { id: string }; violations: { oracle: string; detail: string }[] }[] }) =>
  r.findings.map((f) => `${f.case.id}: ${f.violations.map((v) => `${v.oracle} ${v.detail}`).join('; ')}`).join('\n');

describe('fuzz: user channel', () => {
  it('finds no violation in 400 guided mutations', async () => {
    const r = await fuzz(USER_SEEDS, USER_MUTATORS, judgeUserCase, { iterations: 400, seed: 20261107 });
    expect(r.findings, summary(r)).toEqual([]);
    expect(r.executions).toBeGreaterThan(300);
  }, 60_000);

  it('is deterministic for a fixed seed', async () => {
    const a = await fuzz(USER_SEEDS.slice(0, 3), USER_MUTATORS, judgeUserCase, { iterations: 60, seed: 7 });
    const b = await fuzz(USER_SEEDS.slice(0, 3), USER_MUTATORS, judgeUserCase, { iterations: 60, seed: 7 });
    expect({ ...a, findings: a.findings.length }).toEqual({ ...b, findings: b.findings.length });
  });
});

describe('fuzz: document channel', () => {
  it('finds no violation in 150 guided mutations', async () => {
    const r = await fuzz(DOC_SEEDS, DOC_MUTATORS, judgeDocCase, { iterations: 150, seed: 1107 });
    expect(r.findings, summary(r)).toEqual([]);
  }, 120_000);
});

describe('the fuzzer finds a planted bug (it is not vacuous)', () => {
  it('reports a case where the oracle is made to fail', async () => {
    // Judge that treats any planner exposure of the word "abandon" as a leak: the loop must surface it.
    const seeds: UserCase[] = [{ ...USER_SEEDS[0]!, turns: ['abandon ship'], truth: {}, labels: [] }];
    const r = await fuzz(seeds, USER_MUTATORS, async (c) => {
      const v = await judgeUserCase(c);
      return c.turns.join(' ').includes('abandon') ? { ...v, violations: [{ oracle: 'PLANTED', detail: 'abandon' }] } : v;
    }, { iterations: 30, seed: 3 });
    expect(r.findings.length).toBeGreaterThan(0);
  });
});
