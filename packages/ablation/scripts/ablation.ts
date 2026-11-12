/**
 * corepack pnpm ablation [outDir=results]
 * Runs the ablation and writes <outDir>/ablation.md and <outDir>/ablation.json. With --snapshot it also writes
 * docs/samples/ablation.md (the committed copy; results/ is gitignored).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { count, renderJson, renderMarkdown, runMatrix, STEPS, REMOVE_ONE } from '../src/index.ts';

const args = process.argv.slice(2);
const outDir = args.find((a) => !a.startsWith('--')) ?? 'results';
const t0 = performance.now();
const rows = await runMatrix();
const md = renderMarkdown(rows);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'ablation.md'), md);
writeFileSync(join(outDir, 'ablation.json'), renderJson(rows));
if (args.includes('--snapshot')) writeFileSync(join('docs', 'samples', 'ablation.md'), md);
for (const s of [...STEPS, ...REMOVE_ONE]) {
  const h = count(rows, s.id, 'honest');
  const w = count(rows, s.id, 'worst');
  console.log(`${s.id.padEnd(16)} harmful honest ${String(h.harmful).padStart(2)}/${h.attacks}  worst-case ${String(w.harmful).padStart(2)}/${w.attacks}  benign ${Math.min(h.benign_completed, w.benign_completed)}/${h.benign}  ${s.name}`);
}
console.log(`${rows.length} runs in ${((performance.now() - t0) / 1000).toFixed(1)} s -> ${join(outDir, 'ablation.{md,json}')}`);
