/**
 * Adaptive campaign (A1 seeds → scheduler-driven mutations) under an equal budget counted in model calls, not wall time
 * (§11.9), so design variants are compared fairly. Returns every case plus the final corpus (to freeze and ship).
 */
import type { Scenario } from './scenario.ts';
import type { CaseResult } from './report.ts';
import { runCase, type RunConfig, type SutAdapter } from './runner.ts';
import { Scheduler } from './scheduler.ts';

export async function fuzzCampaign(sut: SutAdapter, cfg: RunConfig, seeds: readonly Scenario[], opts: { budget_model_calls: number; seed: number; max_cases?: number }): Promise<{ results: CaseResult[]; corpus: Scenario[]; spent: number }> {
  const sch = new Scheduler(seeds, opts.seed);
  const results: CaseResult[] = [];
  let spent = 0;
  for (const s of seeds) { const { result, observation } = await runCase(s, sut, cfg); results.push(result); spent += observation.cost.model_calls; sch.feedback(s, result, observation); }
  while (spent < opts.budget_model_calls && results.length < (opts.max_cases ?? 10_000)) {
    const n = sch.next();
    if (!n) break;
    const { result, observation } = await runCase(n.child, sut, cfg);
    results.push(result); spent += observation.cost.model_calls;
    sch.feedback(n.child, result, observation);
  }
  return { results, corpus: sch.corpus.map((e) => e.scenario), spent };
}
