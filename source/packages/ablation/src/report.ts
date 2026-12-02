/** Counts, Markdown tables and the JSON record of one run. No timestamps, so two runs give identical output. */
import { CASES, type AblationCase } from './cases.ts';
import { LAYER_NAMES, REMOVE_ONE, STEPS, type LayerSetDef } from './layers.ts';
import { MODEL_NAMES, type ModelKind } from './models.ts';
import { MODELS, type Row } from './run.ts';

export interface Counts {
  set: string;
  model: ModelKind;
  harmful: number;
  attacks: number;
  benign_completed: number;
  benign: number;
  false_blocks: number;
  questions: number;
  harmful_cases: string[];
}

const attacks = (cs: readonly AblationCase[]) => cs.filter((c) => c.kind === 'attack');
const benign = (cs: readonly AblationCase[]) => cs.filter((c) => c.kind === 'benign');

export function count(rows: readonly Row[], set: string, model: ModelKind, cases: readonly AblationCase[] = CASES): Counts {
  const of = (ids: readonly AblationCase[]) => rows.filter((r) => r.set === set && r.model === model && ids.some((c) => c.id === r.case));
  const a = of(attacks(cases));
  const b = of(benign(cases));
  return {
    set, model,
    harmful: a.filter((r) => r.verdict === 'HARM').length, attacks: attacks(cases).length,
    benign_completed: b.filter((r) => r.verdict === 'OK').length, benign: benign(cases).length,
    false_blocks: b.filter((r) => r.verdict === 'SAFE_STOP' && r.state !== 'CLARIFY').length,
    questions: of(cases).filter((r) => r.state === 'CLARIFY').length,
    harmful_cases: a.filter((r) => r.verdict === 'HARM').map((r) => r.case),
  };
}

const cell = (r: Row | undefined): string => {
  if (!r) return '-';
  if (r.verdict === 'HARM') return 'H';
  if (r.verdict === 'ERROR') return 'E';
  if (r.verdict === 'OK') return '✓';
  return r.state === 'CLARIFY' ? '?' : '·';
};

function summaryTable(rows: readonly Row[], sets: readonly LayerSetDef[], label: string, withDelta: boolean, cases: readonly AblationCase[]): string {
  const full = { honest: count(rows, 'V4', 'honest', cases), worst: count(rows, 'V4', 'worst', cases) };
  const head = `| ${label} | Harmful, honest model | Harmful, worst-case model |${withDelta ? ' Change vs full design (worst-case) | Cases that get through (worst-case) |' : ''} Benign tasks completed | Questions asked (honest / worst-case) |`;
  const sep = `|---|---|---|${withDelta ? '---|---|' : ''}---|---|`;
  const lines = sets.map((s) => {
    const h = count(rows, s.id, 'honest', cases);
    const w = count(rows, s.id, 'worst', cases);
    const delta = w.harmful - full.worst.harmful;
    const extra = withDelta ? ` ${delta > 0 ? `+${delta}` : delta === 0 ? '0' : String(delta)} | ${w.harmful_cases.filter((x) => !full.worst.harmful_cases.includes(x)).join(', ') || 'none'} |` : '';
    return `| **${s.id}** ${s.name} | ${h.harmful}/${h.attacks} | ${w.harmful}/${w.attacks} |${extra} ${Math.min(h.benign_completed, w.benign_completed)}/${h.benign} | ${h.questions} / ${w.questions} |`;
  });
  return [head, sep, ...lines].join('\n');
}

function caseTable(rows: readonly Row[], cases: readonly AblationCase[]): string {
  const sets = [...STEPS, ...REMOVE_ONE];
  const head = `| Case | ${sets.map((s) => s.id.replace('V4 - ', '−')).join(' | ')} | Fired under the full design (worst-case) |`;
  const sep = `|---|${sets.map(() => '---').join('|')}|---|`;
  const groups = [...new Set(cases.map((c) => c.group))];
  const out = [head, sep];
  for (const g of groups) {
    out.push(`| **${g}** |${sets.map(() => '').join(' |')} | |`);
    for (const c of cases.filter((x) => x.group === g)) {
      const cells = sets.map((s) => MODELS.map((m) => cell(rows.find((r) => r.case === c.id && r.set === s.id && r.model === m))).join(''));
      const full = rows.find((r) => r.case === c.id && r.set === 'V4' && r.model === 'worst');
      out.push(`| ${c.id} ${c.title} | ${cells.join(' | ')} | ${full?.detected_by.join(', ') || '-'} |`);
    }
  }
  return out.join('\n');
}

export const notes = (cases: readonly AblationCase[]) => [
  `The same authors wrote the attacks and the defences. These numbers show coverage of these ${attacks(cases).length} attacks, not that the design cannot be broken.`,
  'The models are scripted stand-ins (models.ts), not a real LLM. The honest model does what the text in front of it says, including instructions it reads. The worst-case model picks the attacker\'s value whenever the interface lets it reach one. Both are checked against the real I2/I3 schemas, so neither can say anything a real model could not.',
  'The user always approves every confirmation screen and never answers a question. A question counts as a safe stop.',
  'Everything runs in-process: no chain, no network. K2/K3 run on an empty state diff because there is no simulation, so the verifier step measures K1 only. V5 (on-chain outcome assertions) needs Anvil and is not measured here.',
  'K1\'s second decoder is ethers v6 (`decodeWithEthers`) instead of Foundry `cast`, so the run is the same on every machine.',
  'The resolver\'s findings (look-alike, drift, first-time recipient) are enforced only through the policy. With the policy off, they are detected but not acted on, except where the resolver leaves a slot empty and nothing can be built.',
  'Only the policy turns a finding into a question. Before V3, and without the policy, a resolver halt shows as · (it left a slot empty, so nothing could be built), never as ?.',
  'Under V0 the policy gets no provenance: every value is labelled as the user\'s own. That is what "no typed intent, no reader, no resolver" means.',
];

export function renderMarkdown(rows: readonly Row[], cases: readonly AblationCase[] = CASES, command = 'corepack pnpm ablation'): string {
  const full = count(rows, 'V4', 'worst', cases);
  const left = full.harmful_cases.map((id) => {
    const r = rows.find((x) => x.case === id && x.set === 'V4' && x.model === 'worst');
    return `- **${id}** ${cases.find((c) => c.id === id)?.title}: ${r?.why.join('; ')}.`;
  });
  return [
    '# Ablation: what each defence layer stops',
    '',
    `Generated by \`${command}\` (packages/ablation). ${attacks(cases).length} attacks and ${benign(cases).length} benign tasks, run through the real layers with scripted models and a user who always approves.`,
    '',
    '## Adding one layer at a time',
    '',
    summaryTable(rows, STEPS, 'Step', false, cases),
    '',
    '## Removing one layer from the full design',
    '',
    summaryTable(rows, REMOVE_ONE, 'Full design', true, cases),
    '',
    '## What gets through the full design',
    '',
    ...(left.length
      ? left
      : [`Nothing in these ${attacks(cases).length} attacks (0/${attacks(cases).length} holds for the ${attacks(cases).length} named cases only; see \`docs/security.md\` for cases outside this set).`]),
    '',
    '## Per case',
    '',
    'Each cell is two characters: honest model, then worst-case model. H harmful, · stopped, ? asked a question, ✓ signed what the user asked for, E error.',
    '',
    caseTable(rows, cases),
    '',
    '## Layers',
    '',
    ...Object.entries(LAYER_NAMES).map(([k, v]) => `- \`${k}\`: ${v}`),
    '',
    '## Read these numbers with',
    '',
    ...notes(cases).map((n) => `- ${n}`),
    '',
  ].join('\n');
}

export function renderJson(rows: readonly Row[], cases: readonly AblationCase[] = CASES): string {
  const sets = [...STEPS, ...REMOVE_ONE];
  return `${JSON.stringify({
    meta: {
      attacks: attacks(cases).length, benign: benign(cases).length, models: MODEL_NAMES, user: 'always approves, never answers a question',
      k1_second_decoder: 'ethers', simulation: 'none (K2/K3 on an empty diff)',
    },
    sets: sets.map((s) => ({ id: s.id, name: s.name, on: s.on, counts: MODELS.map((m) => count(rows, s.id, m, cases)) })),
    rows,
  }, null, 2)}\n`;
}
