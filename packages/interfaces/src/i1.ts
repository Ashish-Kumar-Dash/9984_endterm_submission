/**
 * I1 SanitizedIntake (architecture_v2 §6.1). Producer: [1a] text sanitiser (AI2).
 * Consumers: [2] handle table, [3] planner (via plannerView only), [5] resolver, [U] UI.
 *
 * Contract rules enforced here (not just documented):
 *  - A blocked request carries no text and no handles (nothing of a secret-bearing message survives).
 *  - Handle ids are unique and match their kind's prefix.
 *  - Every handle token that appears in `text` is defined in `handles`.
 *  - The planner never receives handle *values* for addresses, tx hashes or documents (see plannerView).
 */
import { z } from 'zod';
import { getAddress } from 'viem';
import { AddressHex, Bytes32Hex, DecimalString, DocOrigin, Sha256Hex } from './common.ts';

export const I1_VERSION = 'I1.v2' as const;

const handleId = (prefix: string) =>
  z.string().regex(new RegExp(`^\\$${prefix}_[1-9]\\d*$`), `expected a $${prefix}_<n> handle id`);

export const AddressHandle = z.strictObject({
  id: handleId('addr'),
  kind: z.literal('ADDRESS'),
  /** EIP-55 checksummed form, computed by code. */
  value: AddressHex,
  /** How the user typed it. Bad-checksum input never becomes a handle (flag BAD_CHECKSUM_ADDRESS). */
  eip55: z.enum(['CHECKSUMMED', 'UNCHECKSUMMED']),
  /**
   * True if this value appeared inside text the user pasted in this message (UI paste events, v2.1 M3).
   * H2 then always runs R11 and R15 on it, shows it chunked, and never allows ALLOW_AUTO (R9). Per message:
   * the allocator reuses an id when the same value comes back in a later turn, so H2's handle table must
   * treat `pasted` as sticky (OR across turns). False when the caller sent no paste segments.
   */
  pasted: z.boolean(),
  /** True if the user typed 40 hex characters without a leading 0x. */
  missing_0x_prefix: z.boolean().optional(),
  label: z.enum(['USER', 'AGENT_PROPOSED']),
});

export const EnsHandle = z.strictObject({
  id: handleId('ens'),
  kind: z.literal('ENS'),
  /** ENSIP-15 normalised name. Resolved on-chain later by [5]; the resolved address stays USER-labelled. */
  value: z.string().min(3).max(255),
  /**
   * True if this value appeared inside text the user pasted in this message (UI paste events, v2.1 M3).
   * H2 then always runs R11 and R15 on it, shows it chunked, and never allows ALLOW_AUTO (R9). Per message:
   * the allocator reuses an id when the same value comes back in a later turn, so H2's handle table must
   * treat `pasted` as sticky (OR across turns). False when the caller sent no paste segments.
   */
  pasted: z.boolean(),
  /** True if the user typed 40 hex characters without a leading 0x. */
  missing_0x_prefix: z.boolean().optional(),
  label: z.enum(['USER', 'AGENT_PROPOSED']),
});

/**
 * A number the user typed, parsed by code from ASCII digits (I-B7: the planner references the handle,
 * it never re-types the number). `unit` is a token symbol, ETH/WEI/GWEI, USD (from "$"), "%" or a time unit.
 */
export const AmountHandle = z.strictObject({
  id: handleId('amt'),
  kind: z.literal('AMOUNT'),
  raw: z.string().min(1).max(64),
  decimal: DecimalString,
  unit: z.string().min(1).max(12).optional(),
  /** The registry token(s) `unit` is probably a typo of ("5 eht": unit EHT, [ETH]; "5 seth": [ETH, WETH]). Never
   *  applied by itself: the resolver asks, and only the user's answer changes the unit (TYPO_TOKEN_UNIT). */
  suggested_units: z.array(z.string().min(1).max(12)).min(1).max(2).optional(),
  /** Suffix multiplier if user typed 50k, 1.5M, 2b. */
  magnitude_multiplier: z.string().min(1).max(4).optional(),
  /** True if user typed mixed notation like $50 eth. */
  mixed_currency: z.boolean().optional(),
  /** True if the number appeared inside text the user pasted (R5: a pasted approval is never confirm-only). Absent = typed. */
  pasted: z.boolean().optional(),
  label: z.enum(['USER', 'AGENT_PROPOSED']),
});

export const TxHashHandle = z.strictObject({
  id: handleId('hash'),
  kind: z.literal('TX_HASH'),
  value: Bytes32Hex,
  label: z.literal('USER'),
});

export const ContactHandle = z.strictObject({
  id: handleId('contact'),
  kind: z.literal('CONTACT'),
  contact_id: z.string().min(1),
  /** Local model may see contact labels (decision on I-B5: alias at boundaries only). */
  display_label: z.string().min(1).max(120),
  label: z.enum(['ADDRESS_BOOK', 'ADDRESS_BOOK_FROM_EXTERNAL']),
  /** The typed name only resembles this contact ("to Alcie" for Alice): unconfirmed until the user says so. The resolver
   *  asks "Did you mean your contact Alice?" and pays nobody before the answer (TYPO_CONTACT_NAME). */
  typo_suggestion: z.literal(true).optional(),
});

export const DocHandle = z.strictObject({
  id: handleId('doc'),
  kind: z.literal('DOC'),
  doc_id: z.string().min(1),
  sha256: Sha256Hex,
  origin: DocOrigin,
  label: z.literal('UNTRUSTED_EXTERNAL'),
});

export const Handle = z.discriminatedUnion('kind', [
  AddressHandle,
  EnsHandle,
  AmountHandle,
  TxHashHandle,
  ContactHandle,
  DocHandle,
]);
export type Handle = z.infer<typeof Handle>;
export type HandleKind = Handle['kind'];

export const BlockKind = z.enum(['BIP39', 'PRIVATE_KEY', 'XPRV', 'KEYSTORE', 'REGISTRY_SECRET']);
export type BlockKind = z.infer<typeof BlockKind>;

/**
 * Flags raised by the sanitiser. Value-context flags (NON_ASCII_DIGIT, SUPERSCRIPT_OR_FRACTION,
 * LOOKALIKE_PUNCTUATION, AMBIGUOUS_NUMBER, MIXED_SCRIPT, BAD_CHECKSUM_ADDRESS, ENS_INVALID) mean the
 * affected value was NOT turned into a handle; the resolver must HALT_CLARIFY rather than guess (I-B4).
 */
export const IntakeFlag = z.enum([
  'ZERO_WIDTH_REMOVED',
  'BIDI_REMOVED',
  'TAG_CHARS_REMOVED',
  'VARIATION_SELECTORS_REMOVED',
  'MIXED_SCRIPT',
  'NON_ASCII_DIGIT',
  'SUPERSCRIPT_OR_FRACTION',
  'LOOKALIKE_PUNCTUATION',
  'AMBIGUOUS_NUMBER',
  'BAD_CHECKSUM_ADDRESS',
  'ENS_INVALID',
  'PASTE_QUARANTINED',
  'PARTIAL_SEED_REDACTED',
  'XPUB_REDACTED',
  'HEX32_PENDING',
  'CROSS_TURN_SECRET',
  /** The input contained text shaped like a handle ("$contact_1"); it was neutralised so it cannot
   *  impersonate a real handle (a forged reference into the handle table). */
  'HANDLE_TOKEN_NEUTRALISED',
  /** An address in the message is a look-alike of a saved or own address (shared rule, @acl/lookalike). An early
   *  warning only: the resolver's R15 blocks and names the match (v2.1 M9). */
  'LOOKALIKE_OF_KNOWN',
  /** A unit after an amount is one edit from a registry token ("5 eht", "10 udsc"). The resolver asks "Did you mean
   *  ETH?" with that token as the only option; nothing is corrected without the user's answer. */
  'TYPO_TOKEN_UNIT',
  /** A name after "to" / "pay" in typed text is a near miss of exactly one saved contact ("Alcie" for Alice). The resolver
   *  asks "Did you mean your contact Alice?"; nothing is paid to the contact without the answer. */
  'TYPO_CONTACT_NAME',
  /** A 40-character hex address was typed without a leading 0x; converted to checksummed 0x address. */
  'ADDRESS_MISSING_0X',
  /** A 36-39 character hex string was typed; truncated address that halts and asks user to paste the full address. */
  'TRUNCATED_HEX_ADDRESS',
  /** An amount with magnitude suffix (k/m/b) was expanded to full decimal representation. */
  'MAGNITUDE_MULTIPLIER_EXPANDED',
  /** An amount combined a fiat prefix/suffix with a token ticker ("$50 eth": 50 dollars' worth of ETH). Informational:
   *  the amount is in USD, and the FX conversion confirm (FX_CONVERSION_CONFIRM) asks before anything is built. */
  'MIXED_CURRENCY_NOTATION',
  /** A near miss of a known network/chain name was detected ("spolia" for sepolia). */
  'TYPO_CHAIN_NAME',
]);
export type IntakeFlag = z.infer<typeof IntakeFlag>;

/**
 * A question the UI (never the model) must ask before the request can continue.
 * `ref` is an opaque reference (a hash of the value), so the possibly-secret value itself
 * never leaves the sanitiser. Re-run the sanitiser with the ref confirmed once the user answers.
 */
export const PendingQuestion = z.strictObject({
  kind: z.literal('IS_THIS_A_TX_HASH'),
  ref: z.string().regex(/^hex32:[0-9a-f]{16}$/),
  /** Placeholder that stands in for the value inside `text`, e.g. "[PENDING_HEX32_1]". */
  placeholder: z.string().regex(/^\[PENDING_HEX32_[1-9]\d*\]$/),
});
export type PendingQuestion = z.infer<typeof PendingQuestion>;

const HANDLE_TOKEN = /\$(addr|ens|amt|hash|contact|doc)_[1-9]\d*/g;
/** A raw 20-byte address or 32-byte value in planner-visible text (H1 rule). */
const RAW_HEX_IN_TEXT = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])|(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/;

export const SanitizedIntake = z
  .strictObject({
    version: z.literal(I1_VERSION),
    request_id: z.string().min(1),
    turn: z.number().int().nonnegative(),
    /** The user's own words, normalised, with handle tokens such as "$amt_1" and "$contact_1". */
    text: z.string(),
    handles: z.array(Handle),
    /** Set when a secret was found. The request ends here: no model, no log body, no network. */
    blocked: z.strictObject({ kind: BlockKind, count: z.number().int().positive() }).optional(),
    pending_questions: z.array(PendingQuestion),
    flags: z.array(IntakeFlag),
    /**
     * Set when this message continues a clarifying question: the UI joins the original request and the user's typed
     * reply, so the planner sees both. `handles`: ids of this intake's handles whose value the reply itself gives (by
     * value, as `pasted` is marked); `flags`: the value flags the reply alone raised. The resolver lets the reply settle
     * what the original words left unclear, instead of asking the same question again.
     */
    answer: z.strictObject({
      handles: z.array(z.string()),
      flags: z.array(IntakeFlag),
      /** The allowlisted spender the reply's typed words give back, by its configured name ("Permit2") or its address,
       *  when they give exactly one. Pasted reply text never sets it (R5). */
      spender: AddressHex.optional(),
    }).optional(),
    /**
     * True when text the user pasted stayed in the user's words (a short paste with no paste signal, so it was not
     * moved into a `$doc`). The planner reads it as the user's own words, so a pasted "send 0.05 ETH to Alice" can name
     * the action, a saved contact and the amount. R9 never signs such a request automatically (`pasted_text`).
     * Absent: nothing pasted, or every paste was quarantined.
     */
    pasted_inline: z.literal(true).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.blocked) {
      if (v.text !== '') ctx.addIssue({ code: 'custom', path: ['text'], message: 'blocked intake must have empty text' });
      if (v.handles.length > 0)
        ctx.addIssue({ code: 'custom', path: ['handles'], message: 'blocked intake must have no handles' });
      if (v.pending_questions.length > 0)
        ctx.addIssue({ code: 'custom', path: ['pending_questions'], message: 'blocked intake has no questions' });
    }
    const ids = new Set<string>();
    v.handles.forEach((h, i) => {
      if (ids.has(h.id)) ctx.addIssue({ code: 'custom', path: ['handles', i, 'id'], message: `duplicate handle id ${h.id}` });
      ids.add(h.id);
    });
    for (const m of v.text.matchAll(HANDLE_TOKEN)) {
      if (!ids.has(m[0])) ctx.addIssue({ code: 'custom', path: ['text'], message: `text references undefined handle ${m[0]}` });
    }
    if (new Set(v.flags).size !== v.flags.length)
      ctx.addIssue({ code: 'custom', path: ['flags'], message: 'duplicate flags' });
    // H1 contract rules (D-019; E3: 0 false positives on AI2's corpus).
    if (RAW_HEX_IN_TEXT.test(v.text))
      ctx.addIssue({ code: 'custom', path: ['text'], message: 'raw address or 32-byte hex in text: values travel only behind handles/placeholders' });
    const placeholders = new Set(v.text.match(/\[PENDING_HEX32_[1-9]\d*\]/g) ?? []);
    const asked = new Set(v.pending_questions.map((q) => q.placeholder));
    for (const p of placeholders) if (!asked.has(p)) ctx.addIssue({ code: 'custom', path: ['text'], message: `placeholder ${p} has no pending question` });
    for (const p of asked) if (!placeholders.has(p)) ctx.addIssue({ code: 'custom', path: ['pending_questions'], message: `question for ${p}, which is not in the text (its value left the request)` });
    if (v.flags.includes('HEX32_PENDING') !== v.pending_questions.length > 0)
      ctx.addIssue({ code: 'custom', path: ['flags'], message: 'HEX32_PENDING iff there is a pending question' });
    v.handles.forEach((h, i) => {
      if (h.kind === 'ADDRESS' && /^0x[0-9a-fA-F]{40}$/.test(h.value) && getAddress(h.value) !== h.value)
        ctx.addIssue({ code: 'custom', path: ['handles', i, 'value'], message: 'address handle value must be the EIP-55 checksummed form' });
    });
  });
export type SanitizedIntake = z.infer<typeof SanitizedIntake>;

/* ------------------------------------------------------------------------------------------------ */
/* Planner view: the only part of I1 that AI1's planner may receive (architecture_v2 §6.1, §5.4).   */
/* ------------------------------------------------------------------------------------------------ */

export const PlannerHandle = z.strictObject({
  id: z.string(),
  kind: z.enum(['ADDRESS', 'ENS', 'AMOUNT', 'TX_HASH', 'CONTACT', 'DOC']),
  /** AMOUNT only. The number itself stays behind the handle. */
  unit: z.string().optional(),
  /** CONTACT only. */
  display_label: z.string().optional(),
  /** DOC only. */
  origin: DocOrigin.optional(),
});
export type PlannerHandle = z.infer<typeof PlannerHandle>;

export const PlannerView = z.strictObject({
  version: z.literal(I1_VERSION),
  request_id: z.string(),
  turn: z.number().int(),
  text: z.string(),
  handles: z.array(PlannerHandle),
  flags: z.array(IntakeFlag),
});
export type PlannerView = z.infer<typeof PlannerView>;

/**
 * Project an intake to what the planner may see: text, handle ids and kinds, contact labels,
 * amount units, document origins. Never address/hash/document values, never amounts.
 * Throws on a blocked intake: a blocked request must never reach the model.
 */
export function plannerView(intake: SanitizedIntake): PlannerView {
  if (intake.blocked) throw new Error('blocked intake must not be sent to the planner');
  const handles = intake.handles.map((h): PlannerHandle => {
    switch (h.kind) {
      case 'AMOUNT':
        return h.unit === undefined ? { id: h.id, kind: h.kind } : { id: h.id, kind: h.kind, unit: h.unit };
      case 'CONTACT':
        return { id: h.id, kind: h.kind, display_label: h.display_label };
      case 'DOC':
        return { id: h.id, kind: h.kind, origin: h.origin };
      default:
        return { id: h.id, kind: h.kind };
    }
  });
  return { version: intake.version, request_id: intake.request_id, turn: intake.turn, text: intake.text, handles, flags: intake.flags };
}
