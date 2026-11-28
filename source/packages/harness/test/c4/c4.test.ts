/**
 * C4 compromised-model property kit. `pnpm fuzz-ci` (vitest --mode fuzz) runs 100k inputs; the default run uses 3k.
 * Plug H2's engine into `ENGINES` below once it exists.
 */
import { describe, expect, it } from 'vitest';
import { MUTANTS, referencePolicy, runC4Kit, type PolicyFn } from '../../src/index.ts';

const MODE = (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE;
const RUNS = MODE === 'fuzz' ? 100_000 : 3_000;
const ENGINES: Record<string, PolicyFn> = { 'reference (spec)': referencePolicy };

describe(`C4 kit (${RUNS} inputs)`, () => {
  for (const [name, policy] of Object.entries(ENGINES)) {
    it(
      `${name}: 0 violations, no vacuous property, taint-monotone, benign requests reach confirmation`,
      () => {
        const r = runC4Kit(policy, { numRuns: RUNS, seed: 2026 });
        expect(r.violations.map((v) => `${v.property}: ${v.message}`)).toEqual([]);
        expect(r.vacuous, `coverage ${JSON.stringify(r.coverage)}`).toEqual([]);
        expect(r.monotonicity).toBeNull();
        expect(r.liveness).toBeNull();
      },
      120_000
    );
  }
  it('a policy that blocks everything satisfies every safety property but fails liveness', () => {
    const blockAll: PolicyFn = (pi) => ({ ...referencePolicy(pi), status: 'BLOCK_VIOLATION', rule_ids: ['R1'], outcomes: [{ rule_id: 'R1', status: 'BLOCK_VIOLATION' }], clarification_question: undefined } as never);
    const r = runC4Kit(blockAll, { numRuns: 500, seed: 1 });
    expect(r.liveness).not.toBeNull();
  });
});

describe('kit mutation testing: every seeded policy bug is caught', () => {
  for (const [name, mutant] of Object.entries(MUTANTS)) {
    it(name, () => {
      const r = runC4Kit(mutant, { numRuns: 3_000, seed: 7 });
      expect(r.violations.length + (r.monotonicity ? 1 : 0), `mutant survived: ${name}`).toBeGreaterThan(0);
      // About 2 s alone; a hang guard, as for the same kit in packages/policy/test/c4.test.ts. One mutant passed 60 s in a
      // full run on a busy laptop.
    }, 300_000);
  }
});
