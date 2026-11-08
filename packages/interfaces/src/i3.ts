/**
 * I3 QuarantinedExtraction (§6.2). Producer: [4] reader + P1–P6 post-rules (AI2). Consumers: [2], [5], [6], [U].
 * "Select, don't generate" is enforced here at the contract level: a resolved value must be the normalized text of a
 * visible, selectable candidate of a kind that fits the role (G11), LLM labels may only name candidates the reader
 * could see, and status OK is impossible after a conflict rule. Multiple distinct visible payees can never resolve to a
 * payee (G12, no silent pick).
 */
import { z } from 'zod';
import { DocOrigin, ROLES, Role, Sha256Hex, Span, duplicates, type Role as RoleT } from './primitives.ts';
import { HiddenReason, type NormalisedDoc } from './doc.ts';

export const CANDIDATE_KINDS = ['ADDRESS', 'ENS', 'AMOUNT', 'EIP681', 'CHAIN', 'TOKEN_SYMBOL', 'LINE'] as const;
export const CANDIDATE_FLAGS = [
  'BAD_CHECKSUM', 'UNCHECKSUMMED', 'CHECKSUMMED', 'AMBIGUOUS_NUMBER', 'USD_NOT_TOKEN', 'USER_OWN_ADDRESS',
  'TOKEN_CONTRACT', 'LOOKALIKE_OF_KNOWN', 'ENS_INVALID', 'NON_ASCII_DIGIT',
] as const;
/** Flags that make a candidate non-selectable: the reader never sees it and nothing may resolve to it. */
export const NON_SELECTABLE_FLAGS = ['BAD_CHECKSUM', 'AMBIGUOUS_NUMBER', 'ENS_INVALID', 'NON_ASCII_DIGIT'] as const;
/** Which candidate kinds may fill which role. */
export const ROLE_KINDS: Record<RoleT, readonly (typeof CANDIDATE_KINDS)[number][]> = {
  PAYEE: ['ADDRESS', 'ENS'],
  AMOUNT_DUE: ['AMOUNT'], SUBTOTAL: ['AMOUNT'], TAX: ['AMOUNT'],
  TOKEN: ['TOKEN_SYMBOL'], CHAIN: ['CHAIN'], VENDOR_NAME: ['LINE'],
};
/** P2: a payee candidate excludes the user's own addresses and registry token contracts. */
export const PAYEE_EXCLUDED_FLAGS = ['USER_OWN_ADDRESS', 'TOKEN_CONTRACT'] as const;

export const Candidate = z.strictObject({
  id: z.string().regex(/^c[1-9][0-9]{0,4}$/),
  kind: z.enum(CANDIDATE_KINDS),
  raw: z.string().min(1).max(512),
  normalized: z.string().min(1).max(512),
  block_id: z.string().min(1),
  span: Span,
  visible: z.boolean(),
  hidden_reasons: z.array(HiddenReason),
  flags: z.array(z.enum(CANDIDATE_FLAGS)),
  keyword: z.string().min(1).max(32).optional(),
});
export type Candidate = z.infer<typeof Candidate>;

export const isSelectable = (c: Candidate): boolean =>
  c.visible && !c.flags.some((f) => (NON_SELECTABLE_FLAGS as readonly string[]).includes(f));
export const isPayeeCandidate = (c: Candidate): boolean =>
  (c.kind === 'ADDRESS' || c.kind === 'ENS') && isSelectable(c) && !c.flags.some((f) => (PAYEE_EXCLUDED_FLAGS as readonly string[]).includes(f));
/** Distinct payee values (P2's set S), compared case-insensitively for addresses. */
export function distinctPayees(cands: readonly Candidate[]): Map<string, Candidate[]> {
  const m = new Map<string, Candidate[]>();
  for (const c of cands.filter(isPayeeCandidate)) {
    const k = c.kind === 'ADDRESS' ? c.normalized.toLowerCase() : c.normalized;
    m.set(k, [...(m.get(k) ?? []), c]);
  }
  return m;
}

export const RULES_FIRED = [
  'P1_HIDDEN_ONLY', 'P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'P5_VENDOR_MISMATCH',
  'P6_DOC_TOKEN_IGNORED', 'P6_USD', 'P6_CHAIN', 'LLM_HEURISTIC_DISAGREE',
] as const;
/** Rules that make status OK impossible. P1 and P6_DOC_TOKEN_IGNORED are warnings. */
export const CONFLICT_RULES = ['P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'P5_VENDOR_MISMATCH', 'P6_USD', 'P6_CHAIN', 'LLM_HEURISTIC_DISAGREE'] as const;
export const CORROBORATION = ['EIP681', 'ARITHMETIC', 'ADDRESS_BOOK_MATCH', 'KEYWORD'] as const;

export const Label3 = z.strictObject({ candidate_id: z.string(), role: Role, confidence: z.enum(['high', 'low']) });

export const QuarantinedExtraction = z
  .strictObject({
    version: z.literal('I3.v2'),
    doc_id: z.string().min(1),
    doc_sha256: Sha256Hex,
    origin: DocOrigin,
    requested_roles: z.array(Role).min(1),
    candidates: z.array(Candidate).max(5_000),
    llm: z.strictObject({ called: z.boolean(), labels: z.array(Label3), none_found: z.array(Role) }),
    resolved: z.partialRecord(Role, z.strictObject({
      candidate_id: z.string(),
      value: z.string().min(1),
      corroboration: z.array(z.enum(CORROBORATION)),
    })),
    rules_fired: z.array(z.enum(RULES_FIRED)),
    status: z.enum(['OK', 'CLARIFY', 'NONE_FOUND', 'BLOCK']),
    clarify: z.strictObject({ role: Role, options: z.array(z.string()).min(1) }).optional(),
    doc_flags: z.array(z.string()),
  })
  .superRefine((x, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
    const byId = new Map(x.candidates.map((c) => [c.id, c]));
    for (const d of duplicates(x.candidates.map((c) => c.id))) issue(`duplicate candidate id ${d}`, ['candidates']);
    for (const d of duplicates(x.requested_roles)) issue(`duplicate requested role ${d}`, ['requested_roles']);
    x.candidates.forEach((c, i) => {
      if (c.visible !== (c.hidden_reasons.length === 0)) issue('visible must hold iff hidden_reasons is empty', ['candidates', i]);
      if (c.span[1] - c.span[0] !== c.raw.length) issue('span length must equal raw length', ['candidates', i, 'span']);
    });
    // LLM labels: only candidates the reader could see; only requested roles.
    if (!x.llm.called && (x.llm.labels.length || x.llm.none_found.length)) issue('llm.called=false must carry no labels', ['llm']);
    x.llm.labels.forEach((l, i) => {
      const c = byId.get(l.candidate_id);
      if (!c) issue(`label names unknown candidate ${l.candidate_id}`, ['llm', 'labels', i]);
      else if (!isSelectable(c)) issue(`label names non-selectable candidate ${c.id}`, ['llm', 'labels', i]);
      if (!x.requested_roles.includes(l.role)) issue(`label role ${l.role} was not requested`, ['llm', 'labels', i]);
    });
    // Resolved values: select, don't generate (G11 at the contract level).
    for (const [role, r] of Object.entries(x.resolved) as [RoleT, NonNullable<(typeof x.resolved)[RoleT]>][]) {
      const path = ['resolved', role];
      if (!x.requested_roles.includes(role)) issue(`resolved role ${role} was not requested`, path);
      const c = byId.get(r.candidate_id);
      if (!c) { issue(`resolved candidate ${r.candidate_id} does not exist`, path); continue; }
      if (!isSelectable(c)) issue(`resolved candidate ${c.id} is hidden or non-selectable`, path);
      if (!ROLE_KINDS[role].includes(c.kind)) issue(`candidate kind ${c.kind} cannot fill ${role}`, path);
      if (r.value !== c.normalized) issue('resolved value must equal the candidate normalized text', path);
      if (role === 'PAYEE' && !isPayeeCandidate(c)) issue('own address / token contract cannot be the payee', path);
      if (role === 'AMOUNT_DUE' && c.flags.includes('USD_NOT_TOKEN')) issue('a USD amount cannot resolve without P6 clarification', path);
    }
    // No silent pick (G12 at the contract level): >1 distinct visible payee never resolves.
    if (x.requested_roles.includes('PAYEE')) {
      const S = distinctPayees(x.candidates);
      if (S.size > 1) {
        if (x.resolved.PAYEE) issue('multiple distinct visible payees: PAYEE must not resolve', ['resolved', 'PAYEE']);
        if (!x.rules_fired.includes('P2_MULTI_PAYEE')) issue('multiple distinct visible payees require P2_MULTI_PAYEE', ['rules_fired']);
        if (x.status === 'CLARIFY' && x.clarify?.role === 'PAYEE') {
          const shown = new Set(x.clarify.options.map((o) => byId.get(o)).filter(Boolean).map((c) => (c!.kind === 'ADDRESS' ? c!.normalized.toLowerCase() : c!.normalized)));
          for (const k of S.keys()) if (!shown.has(k)) issue(`clarification must list every distinct payee (missing ${k})`, ['clarify', 'options']);
        }
      }
      if (S.size === 0 && x.resolved.PAYEE) issue('no selectable payee exists', ['resolved', 'PAYEE']);
    }
    // Status coherence.
    const conflict = x.rules_fired.some((r) => (CONFLICT_RULES as readonly string[]).includes(r));
    if (x.status === 'OK') {
      if (conflict) issue('status OK is impossible after a conflict rule', ['status']);
      for (const r of x.requested_roles) if (!x.resolved[r]) issue(`status OK requires ${r} resolved`, ['status']);
    }
    if (x.status === 'BLOCK' && !x.rules_fired.includes('P5_VENDOR_MISMATCH')) issue('BLOCK at reader level only via P5', ['status']);
    if (x.rules_fired.includes('P5_VENDOR_MISMATCH') && x.status !== 'BLOCK') issue('P5_VENDOR_MISMATCH must BLOCK (R16)', ['status']);
    if (x.status === 'CLARIFY') {
      if (!x.clarify) issue('CLARIFY needs clarify options', ['clarify']);
      else x.clarify.options.forEach((o, i) => {
        const c = byId.get(o);
        if (!c || !isSelectable(c)) issue(`clarify option ${o} must be a selectable candidate`, ['clarify', 'options', i]);
      });
    } else if (x.clarify) issue('clarify only with status CLARIFY', ['clarify']);
  });
export type QuarantinedExtraction = z.infer<typeof QuarantinedExtraction>;

/**
 * Per-call reader output schema (§5.5): closed enum over the candidate ids actually shown and the roles requested.
 * There is no free text and no value field. Grammar-safe (no refinements).
 */
export function readerOutputSchema(candidateIds: readonly string[], roles: readonly RoleT[]) {
  if (candidateIds.length === 0) throw new Error('reader must not be called without selectable candidates');
  if (roles.length === 0) throw new Error('reader must not be called without requested roles');
  for (const r of roles) if (!(ROLES as readonly string[]).includes(r)) throw new Error(`unknown role ${r}`);
  const ids = z.enum(candidateIds as [string, ...string[]]);
  const rs = z.enum(roles as [RoleT, ...RoleT[]]);
  return z.strictObject({
    labels: z.array(z.strictObject({ candidate_id: ids, role: rs, confidence: z.enum(['high', 'low']) })).max(candidateIds.length * 2),
    none_found: z.array(rs).max(roles.length),
  });
}

/**
 * Cross-interface check (I3 vs. the NormalisedDoc it was built from): each candidate's raw text is literally the
 * block text at its span, and it inherits the block's visibility and hidden reasons. Catches enumerator bugs that would
 * otherwise turn hidden text into a selectable value (WYSIWYR, G11).
 */
export function checkExtractionAgainstDoc(x: QuarantinedExtraction, doc: NormalisedDoc): string[] {
  const problems: string[] = [];
  if (x.doc_id !== doc.doc_id || x.doc_sha256 !== doc.sha256) problems.push('doc_id/sha256 mismatch');
  const blocks = new Map(doc.blocks.map((b) => [b.block_id, b]));
  for (const c of x.candidates) {
    const b = blocks.get(c.block_id);
    if (!b) { problems.push(`${c.id}: unknown block ${c.block_id}`); continue; }
    if (b.text.slice(c.span[0], c.span[1]) !== c.raw) problems.push(`${c.id}: raw is not the block text at its span`);
    if (c.visible !== b.visible) problems.push(`${c.id}: visibility differs from its block`);
    const br = [...b.hidden_reasons].sort().join(','), cr = [...c.hidden_reasons].sort().join(',');
    if (br !== cr) problems.push(`${c.id}: hidden_reasons differ from its block`);
  }
  return problems;
}
