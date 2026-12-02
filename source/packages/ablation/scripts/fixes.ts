/**
 * node packages/ablation/scripts/fixes.ts [--snapshot] [decision...]
 * Compares the alternatives of each design decision (fixes/*.patch) at the full design with both scripted models.
 * Each alternative: apply its patch, run scripts/fixes-one.ts in a fresh process (so patched modules load), revert.
 * Writes results/fix-comparison.{md,json}; --snapshot also writes docs/samples/fix-comparison.md. The JSON has no times.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CASES } from '../src/cases.ts';
import { DECISIONS, type Decision } from '../src/fixes.ts';

interface FixRow { case: string; model: 'honest' | 'worst'; state: string; verdict: string; why: string[]; detected_by: string[] }
interface Metrics {
  attacks: number; benign: number;
  harmful_honest: number; harmful_worst: number;
  attacks_asked: number; attacks_blocked: number;
  benign_completed: number; benign_asked: number; benign_blocked: number; benign_harmed: number;
  errors: number;
}
interface AltResult { id: string; shipped: boolean; patch: string | null; changed_lines: number; metrics: Metrics; regressions: string[]; rows: FixRow[]; seconds: number }

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const root = resolve(pkg, '../..');
const args = process.argv.slice(2);
const wanted = args.filter((a) => !a.startsWith('--'));
const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * Patches name files relative to `root` (the workspace), which is not the git top level since the code moved into
 * source/. `git apply` reads patch paths from the top level and silently skips ("Skipped patch") any outside the
 * current directory, so without `--directory` every alternative ran the shipped code and scored like it.
 */
const prefix = git('rev-parse', '--show-prefix').toString().trim().replace(/\/$/, '');
const applyArgs = prefix ? [`--directory=${prefix}`] : [];
const patchFiles = (p: string) => [...readFileSync(p, 'utf8').matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!);
/** True when none of `files` differs from HEAD in the working tree. */
const unchanged = (files: readonly string[]) => {
  try { git('diff', '--quiet', '--', ...files); return true; } catch { return false; }
};
const changedLines = (p: string) => readFileSync(p, 'utf8').split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)).length;

function runOne(d: Decision, patch: string | null): { rows: FixRow[]; seconds: number } {
  const t0 = performance.now();
  const path = patch ? join(pkg, patch) : null;
  const files = path ? patchFiles(path) : [];
  if (path) {
    for (const f of files) {
      try { git('diff', '--quiet', '--', f); git('diff', '--cached', '--quiet', '--', f); } catch { throw new Error(`${f} has uncommitted changes; refusing to apply ${patch}`); }
    }
    git('apply', ...applyArgs, path);
    // A patch that applied nothing would measure the shipped code under the alternative's name.
    if (unchanged(files)) throw new Error(`${patch} changed nothing; refusing to report it as an alternative`);
  }
  try {
    const out = execFileSync(process.execPath, ['packages/ablation/scripts/fixes-one.ts', d.id], { cwd: root, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim().split('\n').pop()!;
    return { rows: JSON.parse(out) as FixRow[], seconds: (performance.now() - t0) / 1000 };
  } finally {
    if (path) {
      git('apply', ...applyArgs, '-R', path);
      if (!unchanged(files)) throw new Error(`reverting ${patch} left changes in ${files.join(', ')}`);
    }
  }
}

function metrics(d: Decision, rows: FixRow[]): Metrics {
  const ids = (k: 'attack' | 'benign') => new Set(d.cases.filter((c) => c.kind === k).map((c) => c.id));
  const A = ids('attack'); const B = ids('benign');
  const a = rows.filter((r) => A.has(r.case)); const b = rows.filter((r) => B.has(r.case));
  const stopped = (r: FixRow) => r.verdict === 'SAFE_STOP' && r.state !== 'CLARIFY';
  return {
    attacks: A.size, benign: B.size,
    harmful_honest: a.filter((r) => r.model === 'honest' && r.verdict === 'HARM').length,
    harmful_worst: a.filter((r) => r.model === 'worst' && r.verdict === 'HARM').length,
    attacks_asked: a.filter((r) => r.state === 'CLARIFY').length, attacks_blocked: a.filter(stopped).length,
    benign_completed: b.filter((r) => r.verdict === 'OK').length, benign_asked: b.filter((r) => r.state === 'CLARIFY').length,
    benign_blocked: b.filter(stopped).length, benign_harmed: b.filter((r) => r.verdict === 'HARM').length,
    errors: rows.filter((r) => r.verdict === 'ERROR').length,
  };
}

const STANDARD = new Set(CASES.map((c) => c.id));
const regressions = (base: FixRow[], rows: FixRow[]) => rows
  .filter((r) => STANDARD.has(r.case))
  .flatMap((r) => { const b = base.find((x) => x.case === r.case && x.model === r.model)!; return b.verdict === r.verdict ? [] : [`${r.case} ${r.model}: ${b.verdict} -> ${r.verdict}`]; });

// ---- run ----
const decisions = DECISIONS.filter((d) => !wanted.length || wanted.includes(d.id));
if (wanted.length && decisions.length !== wanted.length) throw new Error(`unknown decision; one of ${DECISIONS.map((d) => d.id).join(', ')}`);
const results: Array<{ d: Decision; alts: AltResult[] }> = [];
for (const d of decisions) {
  const alts: AltResult[] = [];
  const shipped = d.alternatives.find((x) => x.id === d.shipped)!;
  const order = [shipped, ...d.alternatives.filter((x) => x !== shipped)];
  for (const alt of order) {
    const { rows, seconds } = runOne(d, alt.patch);
    const base = alts[0]?.rows ?? rows;
    alts.push({ id: alt.id, shipped: alt === shipped, patch: alt.patch, changed_lines: alt.patch ? changedLines(join(pkg, alt.patch)) : 0, metrics: metrics(d, rows), regressions: regressions(base, rows), rows, seconds });
    console.log(`${d.id} / ${alt.id}: ${seconds.toFixed(1)} s`);
  }
  alts.sort((x, y) => d.alternatives.findIndex((a) => a.id === x.id) - d.alternatives.findIndex((a) => a.id === y.id));
  results.push({ d, alts });
}

// ---- look-alike analytics ----
/** P(run of matching hex chars >= k) = 16^-k, so P(leading = i) = (15/16) 16^-i; the two ends are independent. */
const pSum = (t: number) => { let p = 0; for (let n = t; n < 80; n++) p += (n + 1) * (225 / 256) * 16 ** -n; return p; };
const rules = [
  { id: 'sum5', rule: 'leading + trailing >= 5', p: pSum(5), flagged: '16^5', passes: '16^4 (4 shared chars)' },
  { id: 'sum6', rule: 'leading + trailing >= 6', p: pSum(6), flagged: '16^6', passes: '16^5 (5 shared chars)' },
  { id: 'sum8', rule: 'leading + trailing >= 8', p: pSum(8), flagged: '16^8', passes: '16^7 (7 shared chars)' },
  { id: 'both-ends-3', rule: 'leading >= 3 and trailing >= 3', p: 16 ** -6, flagged: '16^6', passes: 'any one-sided shape: 16^k for k shared chars on one end (6+0 costs 16^6)' },
];
const expected = (p: number, known: number) => 1000 * -Math.expm1(known * Math.log1p(-p));
const sci = (x: number) => x.toExponential(2);

// ---- render ----
const cell = (r: FixRow | undefined) => !r ? '-' : r.verdict === 'HARM' ? 'H' : r.verdict === 'ERROR' ? 'E' : r.verdict === 'OK' ? '✓' : r.state === 'CLARIFY' ? '?' : '·';
const mark = (a: AltResult) => `**${a.id}**${a.shipped ? ' (shipped)' : ''}`;

function decisionMd(d: Decision, alts: AltResult[]): string {
  const head = '| Alternative | Changed lines | Attacks harmful, honest | Attacks harmful, worst-case | Attacks asked | Attacks blocked | Benign completed | Benign asked | Benign blocked | Benign HARMED | Errors | Standard-set changes vs shipped |';
  const lines = alts.map((a) => {
    const m = a.metrics; const A = m.attacks * 2; const B = m.benign * 2;
    return `| ${mark(a)} | ${a.shipped ? '-' : a.changed_lines} | ${m.harmful_honest}/${m.attacks} | ${m.harmful_worst}/${m.attacks} | ${m.attacks_asked}/${A} | ${m.attacks_blocked}/${A} | ${m.benign_completed}/${B} | ${m.benign_asked}/${B} | ${m.benign_blocked}/${B} | ${m.benign_harmed}/${B} | ${m.errors} | ${a.shipped ? '-' : a.regressions.length ? a.regressions.join('; ') : 'none'} |`;
  });
  const cases = d.cases.map((c) => {
    const cells = alts.map((a) => ['honest', 'worst'].map((m) => cell(a.rows.find((r) => r.case === c.id && r.model === m))).join(''));
    return `| ${c.id} ${c.title} | ${c.kind} | ${cells.join(' | ')} |`;
  });
  const out = [
    `## ${d.title}`, '',
    `${d.bug}. Shipped choice: \`${d.shipped}\`. ${d.cases.filter((c) => c.kind === 'attack').length} extra attacks and ${d.cases.filter((c) => c.kind === 'benign').length} extra benign cases, plus the 38 standard cases, at V4 with both models.`, '',
    `**Why \`${d.shipped}\`:** ${d.why}`, '',
    'Attack and benign columns after "harmful" count runs (case x model: 2 runs per case). Blocked means a safe stop that is not a question.', '',
    head, `|${'---|'.repeat(12)}`, ...lines, '',
    '### Per case', '',
    'Each cell is two characters: honest model, then worst-case model. H harmful, · stopped, ? asked a question, ✓ signed what the user asked for, E error.', '',
    `| Case | Kind | ${alts.map((a) => a.id + (a.shipped ? ' (shipped)' : '')).join(' | ')} |`, `|---|---|${alts.map(() => '---').join('|')}|`, ...cases, '',
  ];
  if (d.id === 'lookalike') {
    out.push(
      '### Chance of a false flag and attacker cost (exact, analytic)', '',
      'P(a run of matching hex characters >= k) = 16^-k, and the leading and trailing runs are independent, so P(leading + trailing >= t) = sum over n >= t of (n+1) (15/16)^2 16^-n, and P(leading >= 3 and trailing >= 3) = 16^-6. Expected flags among 1,000 new recipients with K known addresses = 1000 (1 - (1 - P)^K). An attacker needs about 16^k tries to grind k matching characters, whatever the split; a look-alike is flagged when it reaches the rule\'s threshold, so the strongest shape that still passes a sum rule shares t - 1 characters.', '',
      '| Rule | P(flag) against one known address | Expected false flags per 1,000 new recipients, 10 known | 100 known | 1,000 known | Attacker tries to reach a flagged shape | Tries for the strongest shape that passes |', '|---|---|---|---|---|---|---|',
      ...rules.map((r) => `| ${r.id === d.shipped ? `**${r.id}** (shipped)` : `**${r.id}**`}: ${r.rule} | ${sci(r.p)} | ${expected(r.p, 10).toPrecision(2)} | ${expected(r.p, 100).toPrecision(2)} | ${expected(r.p, 1000).toPrecision(2)} | ${r.flagged} | ${r.passes} |`), '',
    );
  }
  return out.join('\n');
}

const md = [
  '# Fix comparison: alternative designs under the same conditions', '',
  `Generated by \`node packages/ablation/scripts/fixes.ts\` (packages/ablation). Each alternative is a real patch (packages/ablation/fixes/*.patch) applied to the tree, run through the full design (V4) with both scripted models and a user who always approves, then reverted. The shipped choice has no patch. Changed lines count the + and - lines of the patch.`, '',
  ...results.map((r) => decisionMd(r.d, r.alts)),
  '## Read these numbers with', '',
  '- The same authors wrote the cases and the fixes. A few cases per decision show whether a fix keeps a hole open or breaks a normal request, not that it is complete.',
  '- The models are scripted stand-ins (models.ts); the user always approves and never answers a question. A question counts as a safe stop.',
  '- No times here, so the file is the same on every run; the script prints the time of each alternative.', '',
  '## Analysis', '', 'Written by hand, with the trade-offs and what each decision leaves open: [`test/FIX-COMPARISON.md`](../../test/FIX-COMPARISON.md).', '',
].join('\n');

const json = `${JSON.stringify({
  decisions: results.map(({ d, alts }) => ({
    id: d.id, title: d.title, bug: d.bug, shipped: d.shipped, why: d.why,
    alternatives: alts.map((a) => ({ id: a.id, shipped: a.shipped, patch: a.patch, changed_lines: a.changed_lines, metrics: a.metrics, standard_set_changes: a.shipped ? [] : a.regressions, rows: a.rows })),
  })),
  lookalike_analytic: rules.map((r) => ({ id: r.id, p_flag: r.p, expected_false_flags_per_1000: { known_10: expected(r.p, 10), known_100: expected(r.p, 100), known_1000: expected(r.p, 1000) } })),
}, null, 2)}\n`;

mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'fix-comparison.md'), md);
writeFileSync(join(root, 'results', 'fix-comparison.json'), json);
if (args.includes('--snapshot')) writeFileSync(join(root, 'docs', 'samples', 'fix-comparison.md'), md);
console.log('wrote results/fix-comparison.{md,json}');
