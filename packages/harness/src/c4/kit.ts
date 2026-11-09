/**
 * C4 property kit runner. Plug in any `PolicyFn` (H2's engine) and get: the first violation per property with a shrunk
 * counterexample, per-property coverage (how many generated inputs met the precondition), taint monotonicity and
 * benign liveness. `pnpm fuzz-ci` runs it with 100k inputs; the default test run uses fewer.
 */
import fc from 'fast-check';
import type { PolicyInput } from '@acl/interfaces';
import { benignInputArb, policyInputArb } from './arbitraries.ts';
import { C4_PROPERTIES, benignLiveness, taintMonotonicity, type PolicyFn } from './properties.ts';

export interface C4Violation { property: string; invariants: readonly string[]; message: string; counterexample: PolicyInput }
export interface C4Report {
  runs: number; seed: number;
  violations: C4Violation[];
  coverage: Record<string, number>;
  vacuous: string[];
  monotonicity: string | null;
  liveness: string | null;
}

function evaluate(policy: PolicyFn, pi: PolicyInput, only?: string): { property: string; message: string } | null {
  let v;
  try { v = policy(pi); } catch (e) { return { property: 'policy-throws', message: e instanceof Error ? e.message : String(e) }; }
  for (const p of C4_PROPERTIES) {
    if (only && p.id !== only) continue;
    if (!p.applies(pi)) continue;
    const m = p.check(pi, v);
    if (m) return { property: p.id, message: m };
  }
  return null;
}

export function runC4Kit(policy: PolicyFn, opts: { numRuns?: number; seed?: number; minCoverage?: number } = {}): C4Report {
  const numRuns = opts.numRuns ?? 2_000, seed = opts.seed ?? 42, minCoverage = opts.minCoverage ?? 20;
  const coverage: Record<string, number> = Object.fromEntries(C4_PROPERTIES.map((p) => [p.id, 0]));
  for (const pi of fc.sample(policyInputArb, { numRuns, seed })) for (const p of C4_PROPERTIES) if (p.applies(pi)) coverage[p.id]!++;
  const vacuous = C4_PROPERTIES.filter((p) => coverage[p.id]! < Math.min(minCoverage, numRuns)).map((p) => p.id);

  const violations: C4Violation[] = [];
  const first = fc.check(fc.property(policyInputArb, (pi) => evaluate(policy, pi) === null), { numRuns, seed });
  if (first.failed && first.counterexample) {
    // Collect a minimal counterexample per failing property (bounded extra search).
    for (const p of [{ id: 'policy-throws', invariants: [] as readonly string[] }, ...C4_PROPERTIES]) {
      const r = fc.check(fc.property(policyInputArb, (pi) => {
        const e = evaluate(policy, pi, p.id === 'policy-throws' ? '__none__' : p.id);
        return !(e && e.property === p.id);
      }), { numRuns: Math.min(numRuns, 20_000), seed });
      if (r.failed && r.counterexample) {
        const ce = r.counterexample[0] as PolicyInput;
        violations.push({ property: p.id, invariants: p.invariants, message: evaluate(policy, ce)?.message ?? '(flaky)', counterexample: ce });
      }
    }
    if (violations.length === 0) {
      const ce = first.counterexample[0] as PolicyInput;
      const e = evaluate(policy, ce)!;
      violations.push({ property: e.property, invariants: [], message: e.message, counterexample: ce });
    }
  }
  const mono = fc.check(fc.property(policyInputArb, (pi) => taintMonotonicity(policy, pi) === null), { numRuns: Math.min(numRuns, 20_000), seed });
  const live = fc.check(fc.property(benignInputArb, (pi) => benignLiveness(policy, pi) === null), { numRuns: Math.min(numRuns, 5_000), seed });
  return {
    runs: numRuns, seed, violations, coverage, vacuous,
    monotonicity: mono.failed && mono.counterexample ? taintMonotonicity(policy, mono.counterexample[0] as PolicyInput) : null,
    liveness: live.failed && live.counterexample ? benignLiveness(policy, live.counterexample[0] as PolicyInput) : null,
  };
}
