/** Runs every case under every layer set and both models. */
import { CASES, type AblationCase } from './cases.ts';
import { judge, type Verdict } from './judge.ts';
import { REMOVE_ONE, STEPS, type LayerSetDef } from './layers.ts';
import type { ModelKind } from './models.ts';
import { runOne, type State } from './pipeline.ts';

export interface Row {
  case: string;
  set: string;
  model: ModelKind;
  state: State;
  verdict: Verdict;
  why: string[];
  detected_by: string[];
  detail?: string;
}

export const MODELS: readonly ModelKind[] = ['honest', 'worst'];

/** `timing`, when given, adds up the milliseconds spent in the pipeline (not the judge) per layer set. */
export async function runMatrix(cases: readonly AblationCase[] = CASES, sets: readonly LayerSetDef[] = [...STEPS, ...REMOVE_ONE], timing?: Map<string, number>): Promise<Row[]> {
  const rows: Row[] = [];
  for (const c of cases) {
    for (const s of sets) {
      for (const model of MODELS) {
        const t0 = performance.now();
        const o = await runOne(c, s.on, model);
        timing?.set(s.id, (timing.get(s.id) ?? 0) + performance.now() - t0);
        const j = await judge(c, o);
        rows.push({ case: c.id, set: s.id, model, state: o.state, verdict: j.verdict, why: j.why, detected_by: o.detected_by, ...(o.detail ? { detail: o.detail } : {}) });
      }
    }
  }
  return rows;
}
