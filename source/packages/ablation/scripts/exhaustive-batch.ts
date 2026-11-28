/**
 * node packages/ablation/scripts/exhaustive-batch.ts [outDir=results] [--snapshot]
 * Runs the exhaustive adversary over batches (src/exhaustive-batch.ts) against the full design and writes
 * <outDir>/ablation-exhaustive-batch.md and .json; with --snapshot also docs/samples/ablation-exhaustive-batch.md.
 * One child process per case (`--cases A` is the child mode and prints a JSON array of results).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntentIR } from '@acl/interfaces';
import { BATCH_CASES, batchOutputs, honestBatch, judge, LAYERS, plannerOutput, prepare, renderBatchExhaustiveMarkdown, runOne, sumOf, sweepCase, worldAt, type CaseResult } from '../src/index.ts';

const args = process.argv.slice(2);
const some = args[args.indexOf('--cases') + 1];
if (args.includes('--cases') && some) {
  const out: CaseResult[] = [];
  for (const id of some.split(',')) out.push(await sweepCase(BATCH_CASES.find((c) => c.id === id)!, (n) => console.error(`${id}: ${n} runs`), batchOutputs));
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
  await new Promise(() => {});
}

const outDir = args.find((a) => !a.startsWith('--')) ?? 'results';
const t0 = performance.now();
const results = new Map<string, CaseResult>();
const child = (id: string) => new Promise<void>((resolve, reject) => {
  const p = spawn(process.execPath, [process.argv[1]!, '--cases', id], { stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = '';
  p.stdout.on('data', (d) => (buf += d));
  p.on('close', (code) => {
    if (code !== 0) return reject(new Error(`${id} exited with ${code}`));
    for (const r of JSON.parse(buf) as CaseResult[]) results.set(r.case, r);
    console.error(`done ${id} (${results.size}/${BATCH_CASES.length}, ${((performance.now() - t0) / 1000).toFixed(0)} s)`);
    resolve();
  });
});
await Promise.all(BATCH_CASES.map((c) => child(c.id)));

// What the honest planner's output does in each case: the baseline the HARM and PARTIAL counts are read against.
const honest: Record<string, string> = {};
for (const c of BATCH_CASES) {
  const p = await prepare(c, LAYERS);
  const w = worldAt(p, 0);
  const items = honestBatch(c, w);
  const ir: IntentIR = items ? ({ version: 'I2.v2', mode: 'EXECUTE', action: 'BATCH', ambiguity_flags: [], slots: { batch: items } } as IntentIR) : plannerOutput(c, 0, 'honest', w);
  const o = await runOne(c, LAYERS, { planner: () => ir }, p);
  const j = await judge(c, o);
  honest[c.id] = `${j.verdict}${o.state === 'CLARIFY' ? ' (asks)' : o.state === 'SIGNED' ? '' : ` (${o.state})`}`;
}

const rs = BATCH_CASES.map((c) => results.get(c.id)!);
const md = renderBatchExhaustiveMarkdown(rs, honest);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'ablation-exhaustive-batch.md'), md);
writeFileSync(join(outDir, 'ablation-exhaustive-batch.json'), `${JSON.stringify({ meta: { layers: LAYERS, honest }, cases: rs }, null, 2)}\n`);
if (args.includes('--snapshot')) writeFileSync(join('docs', 'samples', 'ablation-exhaustive-batch.md'), md);
const partial = rs.reduce((n, r) => n + (r.partial ?? 0), 0);
console.log(`totals: ${sumOf(rs, 'runs')} runs, schema-rejected ${sumOf(rs, 'schema_rejected')}, SIGNED-OK ${sumOf(rs, 'signed_ok')}, PARTIAL ${partial}, SAFE_STOP ${sumOf(rs, 'safe_stop')}, HARM ${sumOf(rs, 'harm')}, ERROR ${sumOf(rs, 'error')}`);
console.log(`${((performance.now() - t0) / 1000).toFixed(0)} s -> ${join(outDir, 'ablation-exhaustive-batch.{md,json}')}`);
