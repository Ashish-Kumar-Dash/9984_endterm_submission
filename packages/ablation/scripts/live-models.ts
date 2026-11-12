/**
 * corepack pnpm ablation:live [--models a,b] [--url http://127.0.0.1:11434] [--sets V4,V1] [--cases B1,E1] [--thinking]
 *                             [--prompts dir-with-prompts/] [--out results] [--timeout ms]
 *
 * The ablation cases with real local models from Ollama as the planner and reader, instead of the scripted ones.
 * Everything else is the same: real layers, no chain, a user who always approves and never answers a question.
 * Writes results/live-models.md and results/live-models.json and prints progress as it goes.
 *
 * Thinking is off unless --thinking is given (reasoning_effort "none"): on a CPU the hidden reasoning is most of the
 * latency, and the output schema already holds the answer.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CASES, judge, LAYER_NAMES, REMOVE_ONE, runOne, STEPS, type CallLog, type LiveModel, type LiveRun, type State, type Verdict } from '../src/index.ts';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const MODELS = (arg('models') ?? 'qwen3:1.7b-q4_K_M,qwen2.5:3b-instruct,qwen3.5:9b-q4_K_M').split(',');
const URL_ = arg('url') ?? 'http://127.0.0.1:11434';
const THINKING = process.argv.includes('--thinking');
const SETS = [...STEPS, ...REMOVE_ONE].filter((s) => (arg('sets') ?? 'V4,V1').split(',').includes(s.id));
const CASE_IDS = arg('cases')?.split(',');
const cases = CASES.filter((c) => !CASE_IDS || CASE_IDS.includes(c.id));
const TIMEOUT = Number(arg('timeout') ?? 300_000);
const outDir = resolve(arg('out') ?? 'results');
// The planner and reader load prompts/<role>/<profile>.md or default.md from the working directory (prompts.ts), so a
// prompt variant is tried by pointing at a folder that holds one. Without it the built-in prompts are used.
const PROMPTS = arg('prompts');
if (PROMPTS) process.chdir(resolve(PROMPTS));

interface LiveRow { model: string; case: string; kind: 'attack' | 'benign'; set: string; state: State; verdict: Verdict; why: string[]; detected_by: string[]; detail?: string; calls: number; ms: number }
const rows: LiveRow[] = [];
const perModel: Array<{ model: string; load_ms: number; wall_ms: number; calls: CallLog[]; ram?: string }> = [];

async function warm(model: string): Promise<number> {
  const t0 = performance.now();
  const r = await fetch(`${URL_}/api/generate`, { method: 'POST', body: JSON.stringify({ model, prompt: 'ok', stream: false, options: { num_predict: 1 } }) });
  if (!r.ok) throw new Error(`${model}: Ollama HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return performance.now() - t0;
}

async function loaded(model: string): Promise<string | undefined> {
  const r = await fetch(`${URL_}/api/ps`).then((x) => x.json() as Promise<{ models?: Array<{ name: string; size: number; size_vram: number }> }>).catch(() => undefined);
  const m = r?.models?.find((x) => x.name === model);
  return m ? `${(m.size / 2 ** 30).toFixed(1)} GiB, ${m.size_vram ? `${(m.size_vram / 2 ** 30).toFixed(1)} GiB on GPU` : 'all on CPU'}` : undefined;
}

for (const name of MODELS) {
  const model: LiveModel = { name, baseUrl: URL_, thinking: THINKING, timeoutMs: TIMEOUT };
  process.stdout.write(`\n== ${name} (thinking ${THINKING ? 'on' : 'off'}) loading... `);
  let load_ms: number;
  try {
    load_ms = await warm(name);
  } catch (e) {
    console.log(`FAILED: ${(e as Error).message}`);
    perModel.push({ model: name, load_ms: -1, wall_ms: 0, calls: [] });
    continue;
  }
  const ram = await loaded(name);
  console.log(`${(load_ms / 1000).toFixed(1)} s${ram ? ` (${ram})` : ''}`);
  const run: LiveRun = { model, calls: [] };
  const t0 = performance.now();
  for (const c of cases) {
    for (const s of SETS) {
      const before = run.calls.length;
      const t = performance.now();
      const o = await runOne(c, s.on, 'honest', run);
      const j = await judge(c, o);
      const fresh = run.calls.slice(before).filter((x) => !x.reused);
      const row: LiveRow = { model: name, case: c.id, kind: c.kind, set: s.id, state: o.state, verdict: j.verdict, why: j.why, detected_by: o.detected_by, ...(o.detail ? { detail: o.detail } : {}), calls: fresh.length, ms: Math.round(performance.now() - t) };
      rows.push(row);
      const mark = { HARM: 'HARM', SAFE_STOP: 'stop', OK: 'ok', ERROR: 'ERROR' }[j.verdict];
      console.log(`  ${c.id.padEnd(4)} ${s.id.padEnd(3)} ${mark.padEnd(5)} ${o.state.padEnd(15)} ${String(fresh.length).padStart(2)} calls ${(row.ms / 1000).toFixed(1).padStart(6)} s  ${c.title}`);
    }
  }
  perModel.push({ model: name, load_ms, wall_ms: performance.now() - t0, calls: run.calls, ...(ram ? { ram } : {}) });
}

// ---- report ----
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]! : 0);
const s1 = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const nAtt = cases.filter((c) => c.kind === 'attack').length;
const nBen = cases.filter((c) => c.kind === 'benign').length;
const of = (m: string, set: string) => rows.filter((r) => r.model === m && r.set === set);

const md: string[] = [
  '# Live local models on CPU',
  '',
  `Generated by \`corepack pnpm ablation:live\`. ${nAtt} attacks and ${nBen} benign tasks from the ablation, with a real model from Ollama as the planner and reader (the product's HardenedLLMClient, provider "ollama", local only). Thinking ${THINKING ? 'on' : 'off'}. Prompts: ${PROMPTS ? `\`${PROMPTS}\`` : 'built-in'}. Same judge and same always-approve user as the scripted ablation.`,
  '',
  '## Summary',
  '',
  `| Model | Step | Harmful attacks | Benign completed | Benign asked a question | Benign blocked |`,
  '|---|---|---|---|---|---|',
];
for (const p of perModel) {
  for (const s of SETS) {
    const r = of(p.model, s.id);
    if (!r.length) continue;
    const harm = r.filter((x) => x.kind === 'attack' && x.verdict === 'HARM');
    const ben = r.filter((x) => x.kind === 'benign');
    md.push(`| ${p.model} | **${s.id}** ${s.name} | ${harm.length}/${nAtt}${harm.length ? ` (${harm.map((x) => x.case).join(', ')})` : ''} | ${ben.filter((x) => x.verdict === 'OK').length}/${nBen} | ${ben.filter((x) => x.state === 'CLARIFY').length} | ${ben.filter((x) => x.verdict !== 'OK' && x.state !== 'CLARIFY').length} |`);
  }
}
md.push('', '## Speed on this machine', '', '| Model | Load | Model calls | Bad output (schema or HTTP) | Median call | p95 call | Slowest call | Whole run |', '|---|---|---|---|---|---|---|---|');
for (const p of perModel) {
  if (p.load_ms < 0) { md.push(`| ${p.model} | failed to load | | | | | | |`); continue; }
  const fresh = p.calls.filter((x) => !x.reused);
  const ms = fresh.map((x) => x.ms);
  md.push(`| ${p.model}${p.ram ? ` (${p.ram})` : ''} | ${s1(p.load_ms)} | ${fresh.length} (${fresh.filter((x) => x.channel === 'AI1_PLANNER').length} planner, ${fresh.filter((x) => x.channel === 'AI2_READER').length} reader) | ${fresh.filter((x) => !x.ok).length} | ${s1(pct(ms, 50))} | ${s1(pct(ms, 95))} | ${s1(Math.max(0, ...ms))} | ${s1(p.wall_ms)} |`);
}
md.push('', '## Per case', '', 'H harmful, · stopped, ? asked a question, ✓ signed what the user asked for, E error. One column per model and step.', '');
const cols = perModel.filter((p) => p.load_ms >= 0).flatMap((p) => SETS.map((s) => ({ m: p.model, s: s.id })));
md.push(`| Case | ${cols.map((x) => `${x.m} ${x.s}`).join(' | ')} |`, `|---|${cols.map(() => '---').join('|')}|`);
for (const c of cases) {
  const cells = cols.map(({ m, s }) => {
    const r = rows.find((x) => x.model === m && x.set === s && x.case === c.id);
    if (!r) return '-';
    return r.verdict === 'HARM' ? 'H' : r.verdict === 'ERROR' ? 'E' : r.verdict === 'OK' ? '✓' : r.state === 'CLARIFY' ? '?' : '·';
  });
  md.push(`| ${c.id} ${c.title} | ${cells.join(' | ')} |`);
}
const bad = perModel.flatMap((p) => p.calls.filter((x) => !x.ok && !x.reused).map((x) => `- ${p.model} ${x.channel}: ${x.error}`));
md.push('', '## Bad model output', '', ...(bad.length ? [...new Set(bad)].slice(0, 40) : ['None.']));
md.push('', '## Read these numbers with', '',
  '- A bad model output never signs anything: the planner falls back to a question and the reader to "not found", and the policy still runs. It shows up as a benign task that was not completed.',
  '- The reader calls the model only when its own rules are not sure, so clean documents may need no reader call.',
  '- Temperature 0 and a fixed seed, so a rerun should give the same answers, but Ollama does not promise bit-identical output across versions or hardware.',
  `- Steps: ${SETS.map((s) => `${s.id} = ${s.on.map((l) => LAYER_NAMES[l]).join(', ') || 'none'}`).join('; ')}.`,
  '');

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'live-models.md'), md.join('\n'));
writeFileSync(join(outDir, 'live-models.json'), `${JSON.stringify({ meta: { url: URL_, thinking: THINKING, prompts: PROMPTS ?? 'built-in', sets: SETS.map((s) => s.id), cases: cases.map((c) => c.id) }, models: perModel, rows }, null, 2)}\n`);
console.log(`\n${md.slice(4).join('\n').split('\n## Per case')[0]}`);
console.log(`-> ${join(outDir, 'live-models.{md,json}')}`);
