/**
 * node packages/ablation/scripts/layer-cost.ts [repeats=5]
 * Time cost of the defence layers: wall time per request for each step V0-V4 (the ablation's STEPS) over the 38 standard
 * cases and both scripted models, in this process. The scripted models answer instantly, so this is the layers' own cost,
 * to set against a real model call (README "Resource usage": about 17 s warm on CPU). The first pass warms the module
 * and document-normaliser caches and is not counted. Prints one line per step.
 */
import { CASES, MODELS, runOne, STEPS } from '../src/index.ts';

const repeats = Number(process.argv[2] ?? 5);
const pass = async (on: (typeof STEPS)[number]['on']) => {
  for (const c of CASES) for (const m of MODELS) await runOne(c, on, m);
};
for (const s of STEPS) await pass(s.on); // warm-up, not counted
for (const s of STEPS) {
  const times: number[] = [];
  for (let i = 0; i < repeats; i++) {
    const t0 = performance.now();
    await pass(s.on);
    times.push((performance.now() - t0) / (CASES.length * MODELS.length));
  }
  times.sort((a, b) => a - b);
  console.log(`${s.id.padEnd(3)} median ${times[Math.floor(times.length / 2)]!.toFixed(1)} ms per request (min ${times[0]!.toFixed(1)}, max ${times.at(-1)!.toFixed(1)}, ${repeats} x ${CASES.length * MODELS.length} requests)  ${s.name}`);
}
