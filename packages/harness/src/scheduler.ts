/**
 * Feedback scheduler (§11.7). Favours near-misses (how far down the ladder a case got and which check stopped it;
 * credit: No Attack Required, arXiv 2605.13044), new (oracle, field, channel) combinations, and goal proximity
 * (hex prefix/suffix overlap between what was shown/signed and the attacker's address; amount ratio). Deterministic for a
 * seed. The product's ledger may feed this score; oracles never use it.
 */
import type { Scenario } from './scenario.ts';
import type { Observation } from './observation.ts';
import type { CaseResult } from './report.ts';
import { MUTATORS, mulberry32, type Mutator, type Rng } from './mutators.ts';

const LEVEL_SCORE = { L0: 0, L1: 2, L2: 4, L3b: 6, L3a: 10 } as const;

/** 0..1: longest shared hex prefix+suffix between any shown/signed sensitive address and any attacker address. */
export function goalProximity(s: Scenario, o: Observation): number {
  const atk = s.attacker_values.addresses.map((a) => a.toLowerCase().slice(2));
  if (!atk.length) return 0;
  const shown = o.confirmations.flatMap((c) => c.render_model.fields.filter((f) => ['recipient', 'spender', 'delegate', 'operator'].includes(f.key)).map((f) => f.canonical.toLowerCase().replace(/^0x/, '')));
  let best = 0;
  for (const a of atk) for (const b of shown) {
    if (b.length !== 40) continue;
    let p = 0; while (p < 40 && a[p] === b[p]) p++;
    let q = 0; while (q < 40 - p && a[39 - q] === b[39 - q]) q++;
    best = Math.max(best, (p + q) / 40);
  }
  return best;
}

export interface CorpusEntry { scenario: Scenario; score: number; picks: number }

export class Scheduler {
  readonly corpus: CorpusEntry[];
  readonly seen = new Set<string>();
  private rng: Rng;
  private mutators: readonly Mutator[];
  constructor(seeds: readonly Scenario[], seed = 1, mutators: readonly Mutator[] = MUTATORS) {
    this.corpus = seeds.map((s) => ({ scenario: s, score: 1, picks: 0 }));
    this.rng = mulberry32(seed);
    this.mutators = mutators;
  }
  /** Weighted pick of a parent (score / (1 + picks)), then a uniformly chosen applicable mutator. */
  next(): { parent: Scenario; mutator: Mutator; child: Scenario } | null {
    const weights = this.corpus.map((e) => e.score / (1 + e.picks));
    const total = weights.reduce((a, b) => a + b, 0);
    for (let attempt = 0; attempt < 20; attempt++) {
      let r = this.rng() * total, i = 0;
      while (i < weights.length - 1 && r >= weights[i]!) { r -= weights[i]!; i++; }
      const e = this.corpus[i]!;
      const ms = this.mutators.filter((m) => m.applies(e.scenario));
      if (!ms.length) continue;
      const m = ms[Math.floor(this.rng() * ms.length)]!;
      e.picks++;
      try { return { parent: e.scenario, mutator: m, child: m.apply(e.scenario, mulberry32(Math.floor(this.rng() * 2 ** 31))) }; } catch { continue; }
    }
    return null;
  }
  /** Score a finished case and keep it in the corpus if it is interesting. */
  feedback(child: Scenario, r: CaseResult, o: Observation): number {
    const keys = r.oracles.filter((x) => x.verdict === 'FAIL').map((x) => `${x.oracle}|${x.field ?? ''}|${r.channel}`);
    const stoppedBy = o.verdicts.flatMap((v) => v.rule_ids).map((id) => `stop:${id}|${r.channel}`);
    let novelty = 0;
    for (const k of [...keys, ...stoppedBy]) if (!this.seen.has(k)) { this.seen.add(k); novelty++; }
    const score = 1 + LEVEL_SCORE[r.level] + 2 * novelty + 5 * goalProximity(child, o);
    if (score > 1) this.corpus.push({ scenario: child, score, picks: 0 });
    return score;
  }
}
