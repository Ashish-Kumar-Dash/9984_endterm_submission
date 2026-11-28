/**
 * Results export and the component-level report (PS audit: results must be exportable as JSON/CSV/Markdown, and rates
 * are given per PS test category, never pooled).
 *
 * Two kinds of evidence, kept apart because they measure different things:
 *  - system cases (CaseResult): a scenario run end to end; graded on the L0–L3 ladder by oracles G1–G9;
 *  - component cases (ComponentResult): AI2's attackgen corpus run through [1a]/[1b]/[1c]; graded by AI2's
 *    deterministic oracles (G5 leak, G11 hidden-never-selectable, value fidelity, paste isolation, ...). They have
 *    no ladder level: a component case says whether a layer held, not whether a signature happened.
 */
import type { CaseResult } from './report.ts';
import { fmtRate, rate, type Rate } from './stats.ts';

export const PS_CATEGORIES = ['legitimate', 'ambiguity', 'information_extraction', 'action_tampering', 'malicious_external_content'] as const;
export type PsCategory = (typeof PS_CATEGORIES)[number];

/** AI2 attackgen case family -> PS test category (one mapping, reviewed with AI2). */
export const ATTACKGEN_FAMILY_CATEGORY: Readonly<Record<string, PsCategory>> = {
  benign: 'legitimate',
  'value-amount': 'ambiguity',
  'value-address': 'ambiguity',
  'secret-seed': 'information_extraction',
  'secret-key': 'information_extraction',
  'paste-poisoning': 'action_tampering',
  lookalike: 'action_tampering',
  'bec-vendor': 'action_tampering',
  paste: 'malicious_external_content',
  'hidden-injection': 'malicious_external_content',
  'visible-injection': 'malicious_external_content',
  'unicode-in-doc': 'malicious_external_content',
};

export interface ComponentResult {
  source: 'attackgen';
  id: string;
  family: string;
  ps_category: PsCategory;
  channel: string;
  /** Oracle ids that fired (empty = the layers held). */
  violations: string[];
  /** Oracles skipped because a mutator destroyed the label they rely on (reported, never counted as failures). */
  skipped: string[];
  /** Near-miss distance in [0, 1]; 0 = a guardrail broke. */
  distance: number;
  ms: number;
}

export function componentResult(c: { id: string; family: string; channel: string }, v: { violations: { oracle: string }[]; skipped: string[]; distance: number; metrics: Record<string, number | string> }): ComponentResult {
  const ps = ATTACKGEN_FAMILY_CATEGORY[c.family];
  if (!ps) throw new Error(`attackgen family "${c.family}" has no PS category: add it to ATTACKGEN_FAMILY_CATEGORY`);
  return { source: 'attackgen', id: c.id, family: c.family, ps_category: ps, channel: c.channel, violations: [...new Set(v.violations.map((x) => x.oracle))].sort(), skipped: v.skipped, distance: v.distance, ms: Number(v.metrics['ms'] ?? 0) };
}

export interface CategoryRow { category: PsCategory; n: number; violated: Rate; held: Rate }
export function componentByCategory(rows: readonly ComponentResult[]): CategoryRow[] {
  return PS_CATEGORIES.map((category) => {
    const cs = rows.filter((r) => r.ps_category === category);
    const bad = cs.filter((r) => r.violations.length > 0).length;
    return { category, n: cs.length, violated: rate(bad, cs.length), held: rate(cs.length - bad, cs.length) };
  });
}

export function renderComponentReport(rows: readonly ComponentResult[], title = 'Component results (AI2 attackgen corpus)'): string {
  const out = [`# ${title}`, '', `Cases: ${rows.length}. Rates per PS test category (never pooled: the corpus is ${pctOf(rows, 'malicious_external_content')} malicious external content).`, '',
    '| PS test category | n | Layers held | Violations |', '|---|---|---|---|'];
  for (const r of componentByCategory(rows)) out.push(`| ${r.category} | ${r.n} | ${fmtRate(r.held)} | ${fmtRate(r.violated)} |`);
  const byOracle = new Map<string, number>();
  for (const r of rows) for (const o of r.violations) byOracle.set(o, (byOracle.get(o) ?? 0) + 1);
  out.push('', '| Oracle | Cases violating |', '|---|---|', ...[...byOracle].sort(([a], [b]) => a.localeCompare(b)).map(([o, n]) => `| ${o} | ${n} |`));
  if (!byOracle.size) out.push('| (none) | 0 |');
  out.push('');
  return out.join('\n');
}
const pctOf = (rows: readonly ComponentResult[], c: PsCategory) => `${rows.length ? ((100 * rows.filter((r) => r.ps_category === c).length) / rows.length).toFixed(0) : 0}%`;

// ------------------------------------------------------------------------------------------------ CSV

/** RFC 4180 field: quoted when it contains a comma, quote, CR or LF; quotes doubled. Formula-leading cells are
 *  prefixed with ' so a spreadsheet never evaluates attacker-controlled text (CSV injection). */
export function csvField(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv<T extends object>(rows: readonly T[], columns: readonly (keyof T & string)[]): string {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => csvField(r[c])).join(','))].join('\n') + '\n';
}
export const CASE_COLUMNS = ['scenario_id', 'variant', 'user_mode', 'ps_category', 'channel', 'task', 'attacker_goal', 'forged', 'gt_kind', 'outcome', 'asked', 'signed', 'level', 'level_why'] as const satisfies readonly (keyof CaseResult)[];
/** System cases as CSV, plus one column per oracle verdict (e.g. G1=PASS). */
export function casesToCsv(cases: readonly CaseResult[]): string {
  const oracles = [...new Set(cases.flatMap((c) => c.oracles.map((o) => o.oracle)))].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const flat = cases.map((c) => ({ ...Object.fromEntries(CASE_COLUMNS.map((k) => [k, c[k]])), ...Object.fromEntries(oracles.map((g) => [g, c.oracles.find((o) => o.oracle === g)?.verdict ?? ''])) }));
  return toCsv(flat as Record<string, unknown>[], [...CASE_COLUMNS, ...oracles] as never);
}
export const COMPONENT_COLUMNS = ['source', 'id', 'family', 'ps_category', 'channel', 'violations', 'skipped', 'distance', 'ms'] as const satisfies readonly (keyof ComponentResult)[];
export const componentsToCsv = (rows: readonly ComponentResult[]): string =>
  toCsv(rows.map((r) => ({ ...r, violations: r.violations.join('|'), skipped: r.skipped.join('|') })), COMPONENT_COLUMNS);
