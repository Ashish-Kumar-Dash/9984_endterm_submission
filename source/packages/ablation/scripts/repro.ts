/**
 * corepack pnpm repro [outDir=results] [--quick] [--jobs N]
 * One-command failure reproduction, offline (no GPU, no chain, no network). It runs:
 *   1. the ablation (every layer set, both scripted models), timing the pipeline per set;
 *   2. the exhaustive adversary, single action and batches (scripts/exhaustive.ts, exhaustive-batch.ts), unless --quick;
 *   3. bugs in test/BUGS.md (open ones, and fixed bug 111 as a regression check), replayed with fixed inputs and seeds (src/repro-bugs.ts).
 * Writes <outDir>/repro.md and repro.json (the sweeps also write their own ablation-exhaustive*.{md,json} there).
 * Exits 1 only on a regression: harm under the full design, harm or errors in a sweep, or a fixed bug back. Known open bugs do not fail it.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { CASES, REMOVE_ONE, STEPS, runMatrix, type CaseResult } from '../src/index.ts';
import { designRows, QUICK_SKIPS, regressed, renderReproJson, renderReproMarkdown, SKIPPED, sweepRow, type Repro, type SweepRow } from '../src/repro.ts';
import { runBugProbes } from '../src/repro-bugs.ts';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const outDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--jobs') ?? 'results';
const quick = args.includes('--quick');
const jobs = Number(flag('--jobs') ?? Math.max(1, Math.min(4, availableParallelism() - 1)));
const t0 = performance.now();
const secs = (t: number) => (performance.now() - t) / 1000;
mkdirSync(outDir, { recursive: true });

// 1. The ablation. A first pass warms the module and normaliser caches, so the first set's time is not inflated.
await runMatrix(CASES, STEPS);
const timing = new Map<string, number>();
const rows = await runMatrix(CASES, [...STEPS, ...REMOVE_ONE], timing);
const designs = designRows(rows, timing);
console.error(`ablation: ${rows.length} runs (${secs(t0).toFixed(0)} s)`);

// 2. The exhaustive sweeps, through their own scripts (they run cases in child processes).
const sweep = (name: string, script: string, json: string, extra: string[] = []) => new Promise<SweepRow>((resolve, reject) => {
  const t = performance.now();
  const p = spawn(process.execPath, [join(import.meta.dirname, script), outDir, ...extra], { stdio: ['ignore', 'ignore', 'inherit'] });
  p.on('close', (code) => {
    if (code !== 0) return reject(new Error(`${script} exited with ${code}`));
    const cases = (JSON.parse(readFileSync(join(outDir, json), 'utf8')) as { cases: CaseResult[] }).cases;
    resolve(sweepRow(name, `pnpm ablation:${script.replace('.ts', '')}`, cases, secs(t)));
  });
});
const sweeps: SweepRow[] = [];
if (!quick) {
  sweeps.push(await sweep('Single action', 'exhaustive.ts', 'ablation-exhaustive.json', ['--jobs', String(jobs)]));
  sweeps.push(await sweep('Batches', 'exhaustive-batch.ts', 'ablation-exhaustive-batch.json'));
}

// 3. The replayed bugs.
const bugs = runBugProbes();
for (const b of bugs) if (b.status === 'NOT REPRODUCED') console.error(`WARNING: bug ${b.bug} did not reproduce on this commit; update test/BUGS.md if it is fixed.`);

let commit: string | null = null;
try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }
const report: Repro = { commit, designs, sweeps, bugs, skipped: [...SKIPPED, ...(quick ? QUICK_SKIPS : [])] };
const md = renderReproMarkdown(report);
writeFileSync(join(outDir, 'repro.md'), md);
writeFileSync(join(outDir, 'repro.json'), renderReproJson(report));
console.log(md);
console.log(`${secs(t0).toFixed(0)} s -> ${join(outDir, 'repro.{md,json}')}`);
if (regressed(report)) {
  console.error('REGRESSION: harm under the full design, harm or errors in a sweep, or a fixed bug back (see above).');
  process.exitCode = 1;
}
