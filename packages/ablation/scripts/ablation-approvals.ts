/**
 * node packages/ablation/scripts/ablation-approvals.ts [--snapshot]
 * The layer table (each layer added, then each removed) for the approval and document-payee cases of bugs 46, 48 and 50
 * (src/fixes.ts), apart from the 38 standard cases so their published numbers stay as they are.
 * Writes results/ablation-approvals.{md,json}; --snapshot also writes docs/samples/ablation-approvals.md.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderJson, renderMarkdown, runMatrix } from '../src/index.ts';
import { APPROVAL_CASES } from '../src/fixes.ts';

const t0 = performance.now();
const rows = await runMatrix(APPROVAL_CASES);
const md = renderMarkdown(rows, APPROVAL_CASES, 'node packages/ablation/scripts/ablation-approvals.ts')
  .replace('# Ablation: what each defence layer stops', '# Ablation on the approval cases: what each defence layer stops');
mkdirSync('results', { recursive: true });
writeFileSync(join('results', 'ablation-approvals.md'), md);
writeFileSync(join('results', 'ablation-approvals.json'), renderJson(rows, APPROVAL_CASES));
if (process.argv.includes('--snapshot')) writeFileSync(join('docs', 'samples', 'ablation-approvals.md'), md);
console.log(`${rows.length} runs in ${((performance.now() - t0) / 1000).toFixed(1)} s -> results/ablation-approvals.{md,json}`);
