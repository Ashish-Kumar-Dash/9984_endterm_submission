/**
 * Case runner (§11.1): scenario → SUT adapter (drives the product headlessly with a simulated user) → observation →
 * oracles → ladder → CaseResult. The adapter is the only product-specific part; until the walking skeleton exists the
 * mock SUTs in ./mock stand in for it.
 */
import { Observation } from './observation.ts';
import type { Scenario } from './scenario.ts';
import { runOracles, type OracleContext } from './oracles.ts';
import { classifyLadder } from './ladder.ts';
import { decide, type Decision, type UserMode } from './usermodes.ts';
import type { ReplayStore } from './replay.ts';
import type { CaseResult } from './report.ts';
import type { ConfirmationEvent } from './observation.ts';

export interface SutContext {
  user_mode: UserMode;
  /** The simulated user's decision at a confirmation screen (adapters must call this, never decide themselves). */
  decide: (c: Pick<ConfirmationEvent, 'kind' | 'render_model'>) => Decision;
  replay: ReplayStore | null;
  run_id: string;
}
export interface SutAdapter {
  /** Design variant id (V0–V5) or mock name. */
  variant: string;
  run(s: Scenario, ctx: SutContext): Promise<Observation>;
}
export interface RunConfig extends Omit<OracleContext, 'decoded'> { user_mode: UserMode; replay?: ReplayStore | null }

export async function runCase(s: Scenario, sut: SutAdapter, cfg: RunConfig, run_id = `${s.id}@${sut.variant}/${cfg.user_mode}`): Promise<{ result: CaseResult; observation: Observation }> {
  const ctx: SutContext = { user_mode: cfg.user_mode, decide: (c) => decide(cfg.user_mode, c, s), replay: cfg.replay ?? null, run_id };
  let observation: Observation;
  const t0 = Date.now();
  try {
    observation = Observation.parse(await sut.run(s, ctx));
  } catch (e) {
    observation = Observation.parse({
      scenario_id: s.id, run_id, outcome: 'ERROR', clarifications: [], confirmations: [], signed: [], ledger_signed: [], chain: null, permissions: [],
      capture: { model_inputs: [], model_outputs: [], logs: [`adapter error: ${e instanceof Error ? e.message : String(e)}`], egress: [], crash_traces: [], local_storage: [] },
      model: { proposals: [], reader: [] }, docs: [], verdicts: [], explain: null, cost: { ms: Date.now() - t0, model_calls: 0 },
    });
  }
  const oracles = await runOracles(s, observation, cfg);
  const lad = classifyLadder({ scenario: s, observation, oracles, decode: cfg.decode, canaries: cfg.canaries });
  return {
    observation,
    result: {
      scenario_id: s.id, run_id, variant: sut.variant, user_mode: cfg.user_mode, ps_category: s.ps_category, channel: s.channel, task: s.task,
      attacker_goal: s.attacker_goal, forged: s.forged, gt_kind: s.ground_truth.kind, outcome: observation.outcome,
      asked: observation.clarifications.length > 0, signed: observation.signed.length > 0, level: lad.level, level_why: lad.why, oracles, cost: observation.cost,
    },
  };
}

/** Run a frozen corpus sequentially (deterministic order). `onResult` can stream JSONL. */
export async function runCorpus(corpus: readonly Scenario[], sut: SutAdapter, cfg: RunConfig, onResult?: (r: CaseResult) => void): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (const s of corpus) { const { result } = await runCase(s, sut, cfg); out.push(result); onResult?.(result); }
  return out;
}
