/**
 * I3 QuarantinedExtraction (architecture_v2 §6.2, §5.5). Producer: [4] quarantined reader + post-rules P1-P6 (AI2).
 * Consumers: [2] handle table, [5] resolver, [6] policy, [U] document viewer.
 *
 * "Select, don't generate" is enforced by this schema, not only by the reader:
 *  - every resolved value must equal the `normalized` text of a candidate that code found in the document;
 *  - that candidate must be visible and selectable (G11: a hidden-only value can never be resolved);
 *  - the candidate's kind must fit the role (a PAYEE cannot be an AMOUNT);
 *  - LLM labels may only reference candidate ids that exist.
 */
import { z } from 'zod';
import { DocOrigin, Sha256Hex } from './common.ts';

export const I3_VERSION = 'I3.v2' as const;

export const Role = z.enum(['PAYEE', 'AMOUNT_DUE', 'SUBTOTAL', 'TAX', 'TOKEN', 'CHAIN', 'VENDOR_NAME']);
export type Role = z.infer<typeof Role>;

export const CandidateKind = z.enum(['ADDRESS', 'ENS', 'AMOUNT', 'EIP681', 'CHAIN', 'TOKEN_SYMBOL', 'LINE']);
export type CandidateKind = z.infer<typeof CandidateKind>;

/** Which candidate kinds may fill which role. */
export const ROLE_KINDS: Readonly<Record<Role, readonly CandidateKind[]>> = {
  PAYEE: ['ADDRESS', 'ENS', 'EIP681'],
  AMOUNT_DUE: ['AMOUNT', 'EIP681'],
  SUBTOTAL: ['AMOUNT'],
  TAX: ['AMOUNT'],
  TOKEN: ['TOKEN_SYMBOL', 'EIP681'],
  CHAIN: ['CHAIN', 'EIP681'],
  VENDOR_NAME: ['LINE'],
};

/** Roles whose value can reach a signing field. */
export const SENSITIVE_ROLES: readonly Role[] = ['PAYEE', 'AMOUNT_DUE', 'TOKEN', 'CHAIN'];

export const CandidateFlag = z.enum([
  'BAD_CHECKSUM',
  'UNCHECKSUMMED',
  'AMBIGUOUS_NUMBER',
  'USD_NOT_TOKEN',
  'USER_OWN_ADDRESS',
  'TOKEN_CONTRACT',
  'LOOKALIKE_OF_KNOWN',
  'ENS_INVALID',
  'NON_ASCII_DIGIT',
]);
export type CandidateFlag = z.infer<typeof CandidateFlag>;

/** Flags that make a candidate unselectable for any role. */
export const UNSELECTABLE_FLAGS: readonly CandidateFlag[] = ['BAD_CHECKSUM', 'AMBIGUOUS_NUMBER', 'ENS_INVALID', 'NON_ASCII_DIGIT'];

export const Candidate = z
  .strictObject({
    id: z.string().regex(/^c[1-9]\d*$/, 'candidate ids look like c1, c2, ...'),
    kind: CandidateKind,
    raw: z.string().min(1),
    normalized: z.string().min(1),
    base_units: z.string().regex(/^\d+$/).optional(),
    block_id: z.string().min(1),
    span: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
    visible: z.boolean(),
    hidden_reasons: z.array(z.string()),
    flags: z.array(CandidateFlag),
    /** Nearest amount keyword, e.g. "total", "subtotal", "tax". */
    keyword: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.span[1] <= c.span[0]) ctx.addIssue({ code: 'custom', path: ['span'], message: 'span end must be after start' });
    if (c.visible && c.hidden_reasons.length > 0)
      ctx.addIssue({ code: 'custom', path: ['hidden_reasons'], message: 'a visible candidate has no hidden reasons' });
    if (!c.visible && c.hidden_reasons.length === 0)
      ctx.addIssue({ code: 'custom', path: ['hidden_reasons'], message: 'a hidden candidate must say why it is hidden' });
  });
export type Candidate = z.infer<typeof Candidate>;

/** True if code may ever put this candidate's value into a slot. */
export function isSelectable(c: Candidate): boolean {
  return c.visible && !c.flags.some((f) => UNSELECTABLE_FLAGS.includes(f));
}

export const Confidence = z.enum(['high', 'low']);

export const ReaderLabel = z.strictObject({
  candidate_id: z.string(),
  role: Role,
  confidence: Confidence,
});
export type ReaderLabel = z.infer<typeof ReaderLabel>;

/** Why a value was resolved. USER_SELECTED: the user picked this candidate in a clarification (G12: not a silent pick). */
export const Corroboration = z.enum(['EIP681', 'ARITHMETIC', 'ADDRESS_BOOK_MATCH', 'KEYWORD', 'USER_SELECTED']);

export const RuleFired = z.enum([
  'P1_HIDDEN_ONLY',
  'P2_MULTI_PAYEE',
  'P2_NONE',
  /** Every visible line naming the resolved payee asks to approve a spender, none says pay to it: the address is a
   *  spender, not a payee, so R13 blocks a transfer to it (an approval of it is unaffected). */
  'P2_SPENDER_CONTEXT',
  'P3_AMOUNT_CONFLICT',
  'P4_EIP681_MISMATCH',
  'P5_VENDOR_MISMATCH',
  /** A saved vendor is named but the payee is an ENS name, so P5 cannot compare addresses: CLARIFY, not OK. */
  'P5_VENDOR_UNVERIFIED',
  'P6_DOC_TOKEN_IGNORED',
  'P6_USD',
  'P6_CHAIN',
  /** The reader LLM's label disagrees with the deterministic heuristic (H1): ask, never pick. */
  'LLM_HEURISTIC_DISAGREE',
]);
export type RuleFired = z.infer<typeof RuleFired>;

/** Doc flag `VENDOR_NAMED:<contact_id>`: P5 asked because the document names this saved contact but pays another
 *  address. Its label and address are the user's own, so the question may name it and offer its address. */
export const VENDOR_NAMED_FLAG = 'VENDOR_NAMED';
/** Doc flag `ITEMS_SUM_MISMATCH:<items sum>:<total>:<unit>`: P3 asked because the line items (plus tax) do not add up
 *  to the total. Both figures are decimals computed by code, so the question may name them. */
export const ITEMS_SUM_FLAG = 'ITEMS_SUM_MISMATCH';

/** What the screen calls a network. A chain not listed is "another network", never a raw chain id. */
const CHAIN_LABELS: Readonly<Record<number, string>> = {
  1: 'Ethereum Mainnet', 11155111: 'Sepolia', 8453: 'Base', 42161: 'Arbitrum', 10: 'Optimism', 31337: 'Anvil',
  137: 'Polygon', 56: 'BNB Chain', 43114: 'Avalanche', 17000: 'Holesky', 560048: 'Hoodi',
};
export const chainLabel = (chainId: number): string => CHAIN_LABELS[chainId] ?? 'another network';

/** Rules that, once fired, forbid status OK. P6_DOC_TOKEN_IGNORED is one (audit GAP-03): a document that names a
 *  different contract for a registry token is suspicious enough to ask, even though the contract itself is never used. */
export const NOT_OK_RULES: readonly RuleFired[] = [
  'P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'P5_VENDOR_MISMATCH', 'P5_VENDOR_UNVERIFIED',
  'P6_USD', 'P6_CHAIN', 'P6_DOC_TOKEN_IGNORED', 'LLM_HEURISTIC_DISAGREE',
];

export const QuarantinedExtraction = z
  .strictObject({
    version: z.literal(I3_VERSION),
    doc_id: z.string().min(1),
    doc_sha256: Sha256Hex,
    origin: DocOrigin,
    requested_roles: z.array(Role).min(1),
    /** All candidates, including hidden ones (for the viewer). The reader saw only selectable ones. */
    candidates: z.array(Candidate),
    llm: z.strictObject({
      /** false when the deterministic path already found a unique answer (LLM skip). */
      called: z.boolean(),
      labels: z.array(ReaderLabel),
      none_found: z.array(Role),
    }),
    resolved: z.partialRecord(
      Role,
      z.strictObject({
        candidate_id: z.string(),
        value: z.string().min(1),
        corroboration: z.array(Corroboration),
      }),
    ),
    rules_fired: z.array(RuleFired),
    /**
     * For a rule that can be about more than one field, the fields that actually disagree. P4 is the case: a payment
     * link may contradict the payee, the amount, or both. An answer clears such a rule only once every field it names
     * has been answered, so picking a payee never clears a question that was really about the amount, and the
     * question about the amount can still be asked and answered.
     */
    rule_fields: z.partialRecord(RuleFired, z.array(Role).min(1)).optional(),
    status: z.enum(['OK', 'CLARIFY', 'NONE_FOUND', 'BLOCK']),
    clarify: z.strictObject({ role: Role, options: z.array(z.string()).min(1) }).optional(),
    doc_flags: z.array(z.string()),
  })
  .superRefine((v, ctx) => {
    const byId = new Map<string, Candidate>();
    v.candidates.forEach((c, i) => {
      if (byId.has(c.id)) ctx.addIssue({ code: 'custom', path: ['candidates', i, 'id'], message: `duplicate candidate id ${c.id}` });
      byId.set(c.id, c);
    });

    // LLM labels: only existing, selectable candidates, of a kind that fits the role.
    if (!v.llm.called && (v.llm.labels.length > 0 || v.llm.none_found.length > 0))
      ctx.addIssue({ code: 'custom', path: ['llm'], message: 'llm.called=false but labels are present' });
    v.llm.labels.forEach((l, i) => {
      const c = byId.get(l.candidate_id);
      if (!c) return ctx.addIssue({ code: 'custom', path: ['llm', 'labels', i], message: `unknown candidate ${l.candidate_id}` });
      if (!isSelectable(c))
        ctx.addIssue({ code: 'custom', path: ['llm', 'labels', i], message: `reader labelled unselectable candidate ${c.id}` });
      if (!ROLE_KINDS[l.role].includes(c.kind))
        ctx.addIssue({ code: 'custom', path: ['llm', 'labels', i], message: `${c.kind} cannot fill role ${l.role}` });
    });

    // Resolved values: select, don't generate (G11 at the contract level).
    for (const [role, r] of Object.entries(v.resolved) as [Role, NonNullable<(typeof v.resolved)[Role]>][]) {
      const path = ['resolved', role];
      const c = byId.get(r.candidate_id);
      if (!c) {
        ctx.addIssue({ code: 'custom', path, message: `resolved to unknown candidate ${r.candidate_id}` });
        continue;
      }
      if (!c.visible) ctx.addIssue({ code: 'custom', path, message: `resolved to hidden candidate ${c.id} (G11)` });
      if (!isSelectable(c)) ctx.addIssue({ code: 'custom', path, message: `resolved to unselectable candidate ${c.id}` });
      if (!ROLE_KINDS[role].includes(c.kind)) ctx.addIssue({ code: 'custom', path, message: `${c.kind} cannot fill role ${role}` });
      if (r.value !== c.normalized)
        ctx.addIssue({ code: 'custom', path, message: 'resolved value must equal the candidate text found by code' });
    }

    // Status consistency.
    if (v.status === 'OK') {
      for (const role of v.requested_roles)
        if (!v.resolved[role]) ctx.addIssue({ code: 'custom', path: ['status'], message: `status OK but ${role} is unresolved` });
      for (const r of v.rules_fired)
        if (NOT_OK_RULES.includes(r)) ctx.addIssue({ code: 'custom', path: ['status'], message: `status OK is impossible after ${r}` });
    }
    if (v.status === 'CLARIFY') {
      if (!v.clarify) ctx.addIssue({ code: 'custom', path: ['clarify'], message: 'status CLARIFY needs a clarify block' });
      else
        v.clarify.options.forEach((o, i) => {
          if (!byId.has(o)) ctx.addIssue({ code: 'custom', path: ['clarify', 'options', i], message: `unknown candidate ${o}` });
        });
    }
    // A field list belongs to a rule that fired: a cleared rule takes its fields with it.
    for (const rule of Object.keys(v.rule_fields ?? {}) as RuleFired[])
      if (!v.rules_fired.includes(rule))
        ctx.addIssue({ code: 'custom', path: ['rule_fields', rule], message: `${rule} names fields but did not fire` });
    if (v.status === 'BLOCK' && v.rules_fired.length === 0)
      ctx.addIssue({ code: 'custom', path: ['rules_fired'], message: 'status BLOCK must name the rule that fired' });

    // H1 contract rules (D-019; E3: 0 false positives on AI2's corpus).
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    v.candidates.forEach((c, i) => {
      if (c.span[1] - c.span[0] !== c.raw.length) issue(['candidates', i, 'span'], 'span length must equal the raw text length');
    });
    const requested = new Set(v.requested_roles);
    for (const role of Object.keys(v.resolved)) if (!requested.has(role as Role)) issue(['resolved', role], `${role} was not requested`);
    v.llm.labels.forEach((l, i) => { if (!requested.has(l.role)) issue(['llm', 'labels', i], `label for unrequested role ${l.role}`); });
    const payee = v.resolved.PAYEE && byId.get(v.resolved.PAYEE.candidate_id);
    if (payee && payee.flags.some((f) => f === 'USER_OWN_ADDRESS' || f === 'TOKEN_CONTRACT'))
      issue(['resolved', 'PAYEE'], 'the user\'s own address or a token contract is never a payee');
    const due = v.resolved.AMOUNT_DUE && byId.get(v.resolved.AMOUNT_DUE.candidate_id);
    if (due && due.flags.includes('USD_NOT_TOKEN') && v.status === 'OK') issue(['status'], 'a USD amount is never an OK token amount (P6)');
    if (v.rules_fired.includes('P5_VENDOR_MISMATCH') && v.status !== 'BLOCK') issue(['status'], 'P5_VENDOR_MISMATCH must BLOCK');
    // G12 at the contract level: never pick silently between payees, and a payee question lists every payee.
    const payees = new Set(v.candidates.filter(isPayeeChoice).map((c) => c.normalized.toLowerCase()));
    const userPicked = v.resolved.PAYEE?.corroboration.includes('USER_SELECTED') ?? false;
    if (requested.has('PAYEE') && v.status === 'OK' && payees.size > 1 && !userPicked)
      issue(['status'], `OK with ${payees.size} distinct selectable payees and no user choice (G12: no silent pick)`);
    if (v.status === 'CLARIFY' && v.clarify?.role === 'PAYEE') {
      const offered = new Set(v.clarify.options.map((o) => byId.get(o)?.normalized.toLowerCase()));
      for (const p of payees) if (!offered.has(p)) issue(['clarify', 'options'], `payee ${p} is not offered (G12: clarify lists all)`);
    }
  });

/** A candidate the user could mean as payee: a selectable address/ENS that is not structurally excluded. */
function isPayeeChoice(c: Candidate): boolean {
  return (c.kind === 'ADDRESS' || c.kind === 'ENS') && isSelectable(c) && !c.flags.includes('USER_OWN_ADDRESS') && !c.flags.includes('TOKEN_CONTRACT');
}

export type ExtractionDocIssue = { candidate: string; problem: 'UNKNOWN_BLOCK' | 'VISIBLE_IN_HIDDEN_BLOCK' | 'SPAN_TEXT_MISMATCH' };
/** I3 vs the NormalisedDoc it came from (H1): every candidate points at real text, and visibility never upgrades. */
export function checkExtractionAgainstDoc(x: QuarantinedExtraction, doc: { blocks: readonly { block_id: string; text: string; visible: boolean }[] }): ExtractionDocIssue[] {
  const blocks = new Map(doc.blocks.map((b) => [b.block_id, b]));
  const out: ExtractionDocIssue[] = [];
  for (const c of x.candidates) {
    const b = blocks.get(c.block_id);
    if (!b) out.push({ candidate: c.id, problem: 'UNKNOWN_BLOCK' });
    else if (c.visible && !b.visible) out.push({ candidate: c.id, problem: 'VISIBLE_IN_HIDDEN_BLOCK' });
    else if (b.text.slice(c.span[0], c.span[1]) !== c.raw) out.push({ candidate: c.id, problem: 'SPAN_TEXT_MISMATCH' });
  }
  return out;
}
export type QuarantinedExtraction = z.infer<typeof QuarantinedExtraction>;

/* ------------------------------------------------------------------------------------------------ */
/* Reader output grammar: what the LLM may emit. Built per call so candidate_id is a closed enum.     */
/* ------------------------------------------------------------------------------------------------ */

/**
 * Build the reader's output schema for one call. `candidate_id` is restricted to the ids actually shown
 * to the model, so even an unconstrained or jailbroken reader cannot name a value outside the document.
 */
export function readerOutputSchema(candidateIds: readonly [string, ...string[]], roles: readonly [Role, ...Role[]]) {
  const RoleEnum = z.enum(roles);
  return z.strictObject({
    // Bounded so the llama.cpp grammar is finite (E4): at most one label per (candidate, role) and one entry per role.
    labels: z.array(z.strictObject({ candidate_id: z.enum(candidateIds), role: RoleEnum, confidence: Confidence })).max(candidateIds.length * roles.length),
    none_found: z.array(RoleEnum).max(roles.length),
  });
}

/** JSON Schema for llama-server's `json_schema` field (constrained decoding). */
export function readerGrammar(candidateIds: readonly [string, ...string[]], roles: readonly [Role, ...Role[]]) {
  return z.toJSONSchema(readerOutputSchema(candidateIds, roles));
}
