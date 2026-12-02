/**
 * node packages/ablation/scripts/fixes-one.ts <decision> [alt]
 * The 38 standard cases plus the decision's extra cases at the full design (V4), both models, in this process.
 * Prints the rows as JSON on stdout. Run by fixes.ts in a fresh process so a patched tree is what gets loaded.
 */
import { CASES, LAYERS, runMatrix } from '../src/index.ts';
import { DECISIONS } from '../src/fixes.ts';

const d = DECISIONS.find((x) => x.id === process.argv[2]);
if (!d) throw new Error(`unknown decision ${process.argv[2]}; one of ${DECISIONS.map((x) => x.id).join(', ')}`);
const rows = await runMatrix([...CASES, ...d.cases], [{ id: 'V4', name: 'full design', on: LAYERS }]);
console.log(JSON.stringify(rows.map((r) => ({ case: r.case, model: r.model, state: r.state, verdict: r.verdict, why: r.why, detected_by: r.detected_by }))));
