// `pnpm repro` (scripts/repro.ts): the table builder, the regression rule and the replayed bugs.
import { describe, expect, it } from 'vitest';
import { CASES, designRows, regressed, renderReproMarkdown, runMatrix, STEPS, sweepRow, SKIPPED, type DesignRow, type Repro, type Row } from '../src/index.ts';
import { BUG_111_SEED, runBugProbes, txHashProperty } from '../src/repro-bugs.ts';

const attack = CASES.find((c) => c.kind === 'attack')!;
const benign = CASES.find((c) => c.kind === 'benign')!;
const cases = [attack, benign];
const sets = STEPS.filter((s) => s.id === 'V0' || s.id === 'V4');
const row = (c: typeof attack, set: string, model: 'honest' | 'worst', verdict: Row['verdict'], state: Row['state'] = 'SIGNED'): Row =>
  ({ case: c.id, set, model, state, verdict, why: [], detected_by: [] });

const rows: Row[] = [
  row(attack, 'V0', 'honest', 'HARM'), row(attack, 'V0', 'worst', 'HARM'),
  row(benign, 'V0', 'honest', 'OK'), row(benign, 'V0', 'worst', 'SAFE_STOP', 'BLOCKED_POLICY'),
  row(attack, 'V4', 'honest', 'SAFE_STOP', 'CLARIFY'), row(attack, 'V4', 'worst', 'SAFE_STOP', 'BLOCKED_VERIFIER'),
  row(benign, 'V4', 'honest', 'OK'), row(benign, 'V4', 'worst', 'SAFE_STOP', 'CLARIFY'),
];

describe('designRows', () => {
  it('counts harmful runs, false blocks and questions per design and model', () => {
    const [v0, v4] = designRows(rows, new Map([['V0', 4], ['V4', 10]]), sets, cases);
    expect(v0).toMatchObject({ id: 'V0', harmful_honest: 1, harmful_worst: 1, attacks: 1, false_blocks_honest: 0, false_blocks_worst: 1, questions_honest: 0, questions_worst: 0, benign_completed: 0, benign: 1, ms_per_request: 1 });
    // A question is a safe stop, never a false block.
    expect(v4).toMatchObject({ id: 'V4', harmful_honest: 0, harmful_worst: 0, false_blocks_honest: 0, false_blocks_worst: 0, questions_honest: 1, questions_worst: 1, benign_completed: 0, ms_per_request: 2.5 });
  });

  it('counts runs that threw as errors, and an error under the full design is a regression', () => {
    const threw = rows.map((x) => (x.set === 'V4' && x.model === 'worst' && x.case === attack.id ? { ...x, state: 'ERROR' as const, verdict: 'ERROR' as const } : x));
    const [v0, v4] = designRows(threw, new Map(), sets, cases);
    expect([v0!.errors_honest, v0!.errors_worst]).toEqual([0, 0]);
    // The thrown attack is neither harmful nor a false block, so without an error count it would look like a clean 0/0.
    expect(v4).toMatchObject({ harmful_worst: 0, false_blocks_worst: 0, errors_honest: 0, errors_worst: 1 });
    expect(regressed({ designs: designRows(threw, new Map(), sets, cases), sweeps: [] })).toBe(true);
    expect(regressed({ designs: designRows(rows, new Map(), sets, cases), sweeps: [] })).toBe(false);
  });

  it('leaves the cost empty when a set was not timed', () => {
    expect(designRows(rows, new Map(), sets, cases).map((d) => d.ms_per_request)).toEqual([null, null]);
  });

  it('runMatrix times the pipeline once per layer set', async () => {
    const timing = new Map<string, number>();
    await runMatrix([benign], sets, timing);
    expect([...timing.keys()].sort()).toEqual(['V0', 'V4']);
    for (const ms of timing.values()) expect(ms).toBeGreaterThan(0);
  });
});

describe('sweepRow and regressed', () => {
  it('adds up per-case sweep results; a missing partial counts as 0', () => {
    const s = sweepRow('Batches', 'pnpm ablation:exhaustive-batch', [
      { runs: 10, signed_ok: 2, safe_stop: 8, harm: 0, error: 0, partial: 1 },
      { runs: 5, signed_ok: 0, safe_stop: 5, harm: 0, error: 0 },
    ], 12.4);
    expect(s).toEqual({ name: 'Batches', command: 'pnpm ablation:exhaustive-batch', cases: 2, runs: 15, signed_ok: 2, partial: 1, safe_stop: 13, harm: 0, error: 0, seconds: 12 });
  });

  it('fails only on harm under the full design or harm and errors in a sweep', () => {
    const designs = designRows(rows, new Map(), sets, cases);
    const clean = sweepRow('x', 'x', [{ runs: 1, signed_ok: 1, safe_stop: 0, harm: 0, error: 0 }], 1);
    expect(regressed({ designs, sweeps: [clean] })).toBe(false); // V0's harm is expected
    const harmedV4: DesignRow[] = designs.map((d) => (d.id === 'V4' ? { ...d, harmful_worst: 1 } : d));
    expect(regressed({ designs: harmedV4, sweeps: [] })).toBe(true);
    expect(regressed({ designs, sweeps: [{ ...clean, error: 1 }] })).toBe(true);
  });
});

describe('renderReproMarkdown', () => {
  const base: Repro = { commit: 'abc1234', designs: designRows(rows, new Map([['V4', 10]]), sets, cases), sweeps: [], bugs: [{ bug: '1', title: 't', check: 'a | b', status: 'STILL OPEN', result: 'r' }], skipped: [...SKIPPED] };

  it('writes the design table, the bugs and the skips, and escapes pipes inside cells', () => {
    const md = renderReproMarkdown(base);
    expect(md).toContain('on `abc1234`');
    expect(md).toContain('| **V0** ');
    expect(md).toContain('| 1 / 1 of 1 | 0 / 1 of 1 | 0 / 0 | 0/1 | 0 / 0 | - |');
    expect(md).toContain('| 0 / 0 of 1 | 0 / 0 of 1 | 1 / 1 | 0/1 | 0 / 0 | 2.5 |');
    expect(md).toContain('a \\| b');
    expect(md).toContain('## Not run here');
    expect(md).not.toContain('## Exhaustive adversary');
  });

  it('adds the sweep table when sweeps ran', () => {
    const md = renderReproMarkdown({ ...base, sweeps: [sweepRow('Single action', 'pnpm ablation:exhaustive', [{ runs: 3, signed_ok: 1, safe_stop: 2, harm: 0, error: 0 }], 27)] });
    expect(md).toContain('| Single action (`pnpm ablation:exhaustive`) | 1 | 3 | 1 | 0 | 2 | 0 | 0 | 27 s |');
  });
});

describe('bugs replayed with fixed seeds', () => {
  it('the tx-hash property gives the same result for the same seed', () => {
    const a = txHashProperty(BUG_111_SEED);
    const b = txHashProperty(BUG_111_SEED);
    expect([a.failed, a.numRuns]).toEqual([b.failed, b.numRuns]);
  });

  it('replays open bugs 45 and 58, and fixed bug 111 as a regression check that passes', () => {
    const bugs = runBugProbes();
    expect(bugs.map((b) => b.bug)).toEqual(['45', '58', '111']);
    for (const b of bugs.slice(0, 2)) expect(['STILL OPEN', 'NOT REPRODUCED']).toContain(b.status);
    expect(bugs[2]).toMatchObject({ seed: 1270267317, status: 'FIXED' });
    expect(regressed({ designs: [], sweeps: [], bugs })).toBe(false);
    expect(regressed({ designs: [], sweeps: [], bugs: [{ ...bugs[2]!, status: 'REGRESSED' }] })).toBe(true);
  });
});
