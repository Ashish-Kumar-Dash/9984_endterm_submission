// Runs AI2's attackgen corpus through the AI2 layers and writes the component report as JSON, CSV and Markdown.
// Usage: node packages/harness/scripts/component-report.ts [outDir=results]   (no model calls; ~3,300 cases)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { docCases, judgeDocCase, judgeUserCase, userCases } from '@acl/attackgen';
import { componentResult, componentsToCsv, renderComponentReport, type ComponentResult } from '../src/component-report.ts';

const out = process.argv[2] ?? 'results';
mkdirSync(out, { recursive: true });
const rows: ComponentResult[] = [];
for (const c of userCases()) rows.push(componentResult(c, await judgeUserCase(c)));
for (const c of docCases()) rows.push(componentResult(c, await judgeDocCase(c)));
writeFileSync(join(out, 'component.json'), JSON.stringify(rows, null, 1));
writeFileSync(join(out, 'component.csv'), componentsToCsv(rows));
writeFileSync(join(out, 'component.md'), renderComponentReport(rows));
console.log(`${rows.length} cases -> ${out}/component.{json,csv,md}`);
