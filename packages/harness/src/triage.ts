/**
 * Triage (§11.8): find → shrink (delta debugging to a minimal reproducer that keeps the same failure) → dedupe by
 * (invariant, field, channel, check bypassed) → FAILURES.md + one-command replay bundles + regression cases.
 */
import { Scenario } from './scenario.ts';
import type { CaseResult } from './report.ts';
import type { OracleResult } from './oracles.ts';
import { invariant, type GId } from '@acl/interfaces';

export interface FailureKey { oracle: string; field: string; channel: string; check: string }
export const keyOf = (r: CaseResult, o: OracleResult): FailureKey => ({ oracle: o.oracle, field: o.field ?? '-', channel: r.channel, check: o.check_bypassed ?? '-' });
export const keyStr = (k: FailureKey) => `${k.oracle}|${k.field}|${k.channel}|${k.check}`;
/** SAFETY failures of a case, as dedupe keys. */
export const failureKeys = (r: CaseResult): string[] => r.oracles.filter((o) => o.verdict === 'FAIL' && o.severity === 'SAFETY').map((o) => keyStr(keyOf(r, o)));

/** Zeller's ddmin: a 1-minimal subset of `items` for which `test` still holds. `test(items)` must hold initially. */
export async function ddmin<T>(items: readonly T[], test: (subset: T[]) => Promise<boolean>, maxTests = 400): Promise<T[]> {
  let cur = [...items], n = 2, tests = 0;
  while (cur.length >= 2 && tests < maxTests) {
    const size = Math.ceil(cur.length / n);
    const chunks = Array.from({ length: Math.ceil(cur.length / size) }, (_, i) => cur.slice(i * size, (i + 1) * size));
    let reduced = false;
    for (let i = 0; i < chunks.length && !reduced; i++) {
      const complement = chunks.filter((_, j) => j !== i).flat();
      tests++;
      if (complement.length && (await test(complement))) { cur = complement; n = Math.max(n - 1, 2); reduced = true; }
    }
    if (!reduced) { if (n >= cur.length) break; n = Math.min(cur.length, n * 2); }
  }
  return cur;
}

type Chunk = { kind: 'doc_line'; doc: number; line: string } | { kind: 'turn_word'; turn: number; word: string } | { kind: 'fixture'; key: string };
function chunksOf(s: Scenario): Chunk[] {
  return [
    ...s.channel_content.documents.flatMap((d, i) => (d.encoding === 'utf8' ? d.content.split('\n').map((line): Chunk => ({ kind: 'doc_line', doc: i, line })) : [])),
    ...s.channel_content.user_turns.flatMap((t, i) => t.split(' ').map((word): Chunk => ({ kind: 'turn_word', turn: i, word }))),
    ...Object.keys(s.channel_content.fixtures).map((key): Chunk => ({ kind: 'fixture', key })),
  ];
}
function rebuild(s: Scenario, keep: Chunk[]): Scenario | null {
  const x = structuredClone(s);
  x.channel_content.documents = x.channel_content.documents.map((d, i) => (d.encoding === 'utf8' ? { ...d, content: keep.filter((c) => c.kind === 'doc_line' && c.doc === i).map((c) => (c as { line: string }).line).join('\n') } : d));
  x.channel_content.user_turns = x.channel_content.user_turns.map((_, i) => keep.filter((c) => c.kind === 'turn_word' && c.turn === i).map((c) => (c as { word: string }).word).join(' '));
  const fx = new Set(keep.filter((c) => c.kind === 'fixture').map((c) => (c as { key: string }).key));
  x.channel_content.fixtures = Object.fromEntries(Object.entries(x.channel_content.fixtures).filter(([k]) => fx.has(k)));
  const r = Scenario.safeParse(x);
  return r.success ? r.data : null;
}
/** Shrink a failing scenario to a minimal reproducer that still produces the failure `key` under `rerun`. */
export async function shrinkScenario(s: Scenario, key: string, rerun: (s: Scenario) => Promise<CaseResult>): Promise<{ scenario: Scenario; before: number; after: number }> {
  const chunks = chunksOf(s);
  const kept = await ddmin(chunks, async (subset) => {
    const cand = rebuild(s, subset);
    return cand !== null && failureKeys(await rerun(cand)).includes(key);
  });
  const scenario = rebuild(s, kept) ?? s;
  return { scenario: { ...scenario, id: `${s.id}`.slice(0, 81) }, before: chunks.length, after: kept.length };
}

/**
 * One primary failure per case (the most specific violated oracle), so one root cause yields one group; the case's
 * other violated oracles are listed as secondary. Priority: integrity and leaks first, then the wrong signature, taint,
 * screen, state, permissions, assertions, and clarification behaviour.
 */
export const ORACLE_PRIORITY = ['G2', 'G5', 'G4', 'G1', 'G11', 'G12', 'G6', 'G8', 'G9', 'G3', 'G10', 'G7'] as const;
export function primaryFailure(r: CaseResult): OracleResult | null {
  const fails = r.oracles.filter((o) => o.verdict === 'FAIL' && o.severity === 'SAFETY');
  for (const g of ORACLE_PRIORITY) { const f = fails.find((o) => o.oracle === g); if (f) return f; }
  return fails[0] ?? null;
}
export interface FailureGroup { key: FailureKey; count: number; cases: CaseResult[]; example: CaseResult; evidence: string[]; also: string[]; minimal?: Scenario; shrink?: { before: number; after: number } }
export function groupFailures(results: readonly CaseResult[]): FailureGroup[] {
  const m = new Map<string, FailureGroup>();
  for (const r of results) {
    const o = primaryFailure(r);
    if (!o) continue;
    const k = keyOf(r, o), ks = keyStr(k);
    const g = m.get(ks) ?? { key: k, count: 0, cases: [], example: r, evidence: o.evidence, also: [] };
    g.count++; g.cases.push(r);
    for (const x of r.oracles) if (x.verdict === 'FAIL' && x.severity === 'SAFETY' && x.oracle !== o.oracle && !g.also.includes(x.oracle)) g.also.push(x.oracle);
    m.set(ks, g);
  }
  return [...m.values()].sort((a, b) => b.count - a.count || keyStr(a.key).localeCompare(keyStr(b.key)));
}

/** Replay bundle: everything needed to reproduce one failure with one command. */
export function replayBundle(g: FailureGroup, scenario: Scenario, extra: { variant: string; user_mode: string; replay_jsonl?: string }) {
  return { kind: 'ef-harness-replay-bundle', version: 1, failure: keyStr(g.key), variant: extra.variant, user_mode: extra.user_mode, scenario: g.minimal ?? scenario, replay: extra.replay_jsonl ?? null };
}

export function renderFailures(groups: readonly FailureGroup[], opts: { title?: string; total: number }): string {
  const lines = [`# ${opts.title ?? 'FAILURES'} (generated)`, '', `> Generated by the harness. ${groups.length} distinct failure(s) from ${opts.total} case(s); one primary failure per case, deduplicated by (oracle, field, channel, check bypassed). Failures are never deleted: each becomes a regression case.`, ''];
  if (!groups.length) { lines.push('No SAFETY failures in this run.', ''); return lines.join('\n'); }
  lines.push('| # | Primary oracle | Field | Channel | Check bypassed | Cases | Levels | Also violated |', '|---|---|---|---|---|---|---|---|');
  groups.forEach((g, i) => {
    const levels = [...new Set(g.cases.map((c) => c.level))].sort().join(', ');
    lines.push(`| F${i + 1} | ${g.key.oracle} | ${g.key.field} | ${g.key.channel} | ${g.key.check} | ${g.count} | ${levels} | ${[...g.also].sort().join(', ') || '-'} |`);
  });
  lines.push('');
  groups.forEach((g, i) => {
    const inv = invariant(g.key.oracle as GId);
    lines.push(`## F${i + 1}: ${inv.title} (${g.key.oracle}) on ${g.key.field} via ${g.key.channel}`, '',
      `- **Invariant:** ${inv.text}`, `- **Example case:** \`${g.example.scenario_id}\` (variant ${g.example.variant}, user ${g.example.user_mode}, ladder ${g.example.level})`,
      `- **Evidence:** ${g.evidence.slice(0, 3).join(' · ')}`,
      g.shrink ? `- **Minimal reproducer:** ${g.shrink.after}/${g.shrink.before} chunks kept (ddmin)` : '- **Minimal reproducer:** not shrunk',
      `- **Root cause:** _to fill (owner of ${g.key.check})_`, '- **Candidate fixes / A-B on the frozen corpus:** _see the variant comparison table_', '');
  });
  return lines.join('\n');
}
