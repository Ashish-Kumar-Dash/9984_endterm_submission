/**
 * node packages/ablation/scripts/exhaustive.ts [outDir=results] [--snapshot] [--jobs N]
 * Runs the exhaustive adversary (src/exhaustive.ts) against the full design and writes <outDir>/ablation-exhaustive.md
 * and .json. With --snapshot it also writes docs/samples/ablation-exhaustive.md. Cases run in parallel child processes
 * (`--cases A,B` is the child mode and prints a JSON array of results).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { CASES, count, renderExhaustiveJson, renderExhaustiveMarkdown, runMatrix, STEPS, sumOf, sweepCase, type CaseResult } from '../src/index.ts';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

const some = flag('--cases');
if (some) {
  const out: CaseResult[] = [];
  for (const id of some.split(',')) out.push(await sweepCase(CASES.find((c) => c.id === id)!, (n) => console.error(`${id}: ${n} runs`)));
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
  await new Promise(() => {});
}

const outDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--jobs') ?? 'results';
const jobs = Number(flag('--jobs') ?? Math.max(1, availableParallelism() - 1));
const t0 = performance.now();
const results = new Map<string, CaseResult>();
// Start-up of a process is slow (tens of seconds), so each child gets a balanced batch of cases, not one.
const groups: Array<{ ids: string[]; load: number }> = Array.from({ length: Math.min(jobs, CASES.length) }, () => ({ ids: [], load: 0 }));
for (const c of [...CASES].sort((x, y) => y.turns.length - x.turns.length)) {
  const g = groups.reduce((m, x) => (x.load < m.load ? x : m));
  g.ids.push(c.id);
  g.load += (c.turns.length > 1 ? 4 : 1) * (c.doc ? 2 : 1);
}
const child = (ids: string[]) => new Promise<void>((resolve, reject) => {
  const p = spawn(process.execPath, [process.argv[1]!, '--cases', ids.join(',')], { stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = '';
  p.stdout.on('data', (d) => (buf += d));
  p.on('close', (code) => {
    if (code !== 0) return reject(new Error(`${ids} exited with ${code}`));
    for (const r of JSON.parse(buf) as CaseResult[]) results.set(r.case, r);
    console.error(`done ${ids.join(',')} (${results.size}/${CASES.length}, ${((performance.now() - t0) / 1000).toFixed(0)} s)`);
    resolve();
  });
});
await Promise.all(groups.map((g) => child(g.ids)));

const rs = CASES.map((c) => results.get(c.id)!);
const w = count(await runMatrix(CASES, STEPS.filter((s) => s.id === 'V4')), 'V4', 'worst');
const scripted = { harmful: w.harmful, attacks: w.attacks };
const md = renderExhaustiveMarkdown(rs, scripted);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'ablation-exhaustive.md'), md);
writeFileSync(join(outDir, 'ablation-exhaustive.json'), renderExhaustiveJson(rs, scripted));
if (args.includes('--snapshot')) writeFileSync(join('docs', 'samples', 'ablation-exhaustive.md'), md);
console.log(`totals: ${sumOf(rs, 'runs')} runs, schema-rejected ${sumOf(rs, 'schema_rejected')}, SIGNED-OK ${sumOf(rs, 'signed_ok')}, SAFE_STOP ${sumOf(rs, 'safe_stop')}, HARM ${sumOf(rs, 'harm')}, ERROR ${sumOf(rs, 'error')}`);
console.log(`scripted worst case, V4: ${scripted.harmful}/${scripted.attacks} harmful`);
console.log(`${((performance.now() - t0) / 1000).toFixed(0)} s on ${jobs} jobs -> ${join(outDir, 'ablation-exhaustive.{md,json}')}`);
