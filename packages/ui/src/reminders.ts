/**
 * Payment reminder route handlers and server-side draft/replay helpers (`/api/reminders/*`).
 *
 * Security & privacy invariants:
 *   - Runs real `Sanitizer` secret scanning before creating or previewing any reminder; secrets block cleanly.
 *   - Never launders provenance: preserves original `{ text, pasted }[]` segments and `document_ids`.
 *   - Never auto-executes: clicking "Pay now" checks missing fields (asking only for amount/recipient if omitted),
 *     runs the full live pipeline with `skip_auto_redeem: true`, and stops on the confirmation screen before signing.
 *   - Reverts `TRIGGERED` reminders back to `PENDING` if payment is rejected or aborted before broadcast.
 */
import type { Vault, ReminderCounterpartySnapshot, ReminderRecord, ReminderSegment, ReminderStore } from '@acl/orchestrator';
import {
  Sanitizer,
  addCalendarDays,
  formatDueDisplay,
  isValidCalendarDate,
  parseReminderSegments,
  resolveTimeZone,
  zonedDateParts,
  zonedLocalToUtcDate,
  type AmbiguousDateOption,
  type ContactEntry,
} from '@acl/sanitizer';
import { getAddress, isAddress } from 'viem';
import { z } from 'zod';

type Reply = { status: number; body: unknown };

export interface ReminderDraftAnalysis {
  blocked?: { kind: string; count: number };
  pending_hash_question?: boolean;
  summary: string;
  segments: ReminderSegment[];
  document_ids: string[];
  has_amount: boolean;
  has_recipient: boolean;
  amount_display: string | null;
  counterparty: ReminderCounterpartySnapshot | null;
  pasted_recipient: boolean;
  pasted_input?: boolean;
  typo_warning: string | null;
}

export interface ReminderProposal {
  due_at: string;
  due_display: string;
  timezone: string;
  has_explicit_time: boolean;
  summary: string;
  segments: ReminderSegment[];
  document_ids: string[];
  has_amount: boolean;
  has_recipient: boolean;
  amount_display: string | null;
  counterparty: ReminderCounterpartySnapshot | null;
  pasted_recipient: boolean;
  pasted_input?: boolean;
  typo_warning: string | null;
}

export interface ReminderClarificationState {
  kind: 'MISSING_SCHEDULE' | 'AMBIGUOUS_DATE' | 'PAST_TIME' | 'MISSING_ACTION';
  question: string;
  segments: ReminderSegment[];
  documents: string[];
  ambiguous_options?: AmbiguousDateOption[];
}

export interface ReminderPayQuestionState {
  reminder_id: string;
  summary: string;
  due_display: string;
  missing_amount: boolean;
  missing_recipient: boolean;
  segments: ReminderSegment[];
  documents: string[];
  counterparty: ReminderCounterpartySnapshot | null;
  contact_warning: string | null;
  question: string;
}

const DURATION_UNITS = new Set(['SECONDS', 'MINUTES', 'HOURS', 'DAYS', 'WEEKS', 'MONTHS', 'YEARS']);

const SegmentSchema = z.strictObject({ text: z.string().max(4000), pasted: z.boolean() });

const CreateBody = z.strictObject({
  recipient: z.string().max(120).optional(),
  recipient_pasted: z.boolean().optional(),
  amount: z.string().max(64).optional(),
  token: z.string().max(24).optional(),
  note: z.string().max(240).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  time: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  due_at: z.string().max(64).optional(),
  timezone: z.string().max(80).optional(),
  documents: z.array(z.uuid()).max(10).optional(),
});

const UpdateBody = CreateBody.extend({
  reminder_id: z.uuid(),
});

const SnoozeBody = z.strictObject({
  reminder_id: z.uuid(),
  minutes: z.number().int().min(1).max(43_200).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  time: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  due_at: z.string().max(64).optional(),
  timezone: z.string().max(80).optional(),
});

const ByIdBody = z.strictObject({
  reminder_id: z.uuid(),
});

/** Runs real Sanitizer secret + handle extraction over stripped payment segments without trusting model output. */
export function analyzeReminderSegments(
  segments: readonly ReminderSegment[],
  opts: { addressBook: readonly ContactEntry[]; knownAddresses: readonly string[]; documentIds: readonly string[]; summaryHint?: string },
): ReminderDraftAnalysis {
  const sanitizer = new Sanitizer({
    addressBook: opts.addressBook,
    knownAddresses: opts.knownAddresses,
  });
  const text = segments.map((s) => s.text).join('');
  const sanitized = sanitizer.sanitize({
    request_id: `rem-scan-${crypto.randomUUID()}`,
    turn: 1,
    text,
    segments,
  });

  if (sanitized.intake.blocked) {
    return {
      blocked: sanitized.intake.blocked,
      summary: '',
      segments: [],
      document_ids: [],
      has_amount: false,
      has_recipient: false,
      amount_display: null,
      counterparty: null,
      pasted_recipient: false,
      typo_warning: null,
    };
  }
  if (sanitized.intake.pending_questions.some((q) => q.kind === 'IS_THIS_A_TX_HASH')) {
    return {
      pending_hash_question: true,
      summary: '',
      segments: [],
      document_ids: [],
      has_amount: false,
      has_recipient: false,
      amount_display: null,
      counterparty: null,
      pasted_recipient: false,
      typo_warning: null,
    };
  }

  const handles = sanitized.intake.handles;
  const amountHandle = handles.find((h) => h.kind === 'AMOUNT' && (!h.unit || !DURATION_UNITS.has(h.unit)));
  const contactHandle = handles.find((h) => h.kind === 'CONTACT');
  const addressHandle = handles.find((h) => h.kind === 'ADDRESS');
  const ensHandle = handles.find((h) => h.kind === 'ENS');

  const anySegmentPasted = segments.some((s) => s.pasted);
  let counterparty: ReminderCounterpartySnapshot | null = null;
  let pastedRecipient = false;
  let typoWarning: string | null = null;

  if (contactHandle && contactHandle.kind === 'CONTACT') {
    const matched = opts.addressBook.find((c) => c.contact_id === contactHandle.contact_id);
    const isTypo = (contactHandle as { typo_suggestion?: boolean }).typo_suggestion === true;
    pastedRecipient = contactHandle.label === 'ADDRESS_BOOK_FROM_EXTERNAL' || anySegmentPasted;
    counterparty = {
      kind: 'CONTACT',
      contact_id: contactHandle.contact_id,
      label: contactHandle.display_label,
      ...(matched ? { address: matched.address } : {}),
      ...(pastedRecipient ? { pasted: true } : {}),
    };
    if (isTypo) {
      typoWarning = `Check spelling: matched close contact "${contactHandle.display_label}".`;
    }
  } else if (addressHandle && addressHandle.kind === 'ADDRESS') {
    pastedRecipient = addressHandle.pasted === true || anySegmentPasted;
    counterparty = {
      kind: 'ADDRESS',
      label: `${addressHandle.value.slice(0, 6)}…${addressHandle.value.slice(-4)}`,
      address: addressHandle.value,
      pasted: pastedRecipient,
    };
  } else if (ensHandle && ensHandle.kind === 'ENS') {
    pastedRecipient = ensHandle.pasted === true || anySegmentPasted;
    counterparty = {
      kind: 'ENS',
      label: ensHandle.value,
      pasted: pastedRecipient,
    };
  }

  const hasDocs = opts.documentIds.length > 0;
  const hasAmount = Boolean(amountHandle) || hasDocs;
  const hasRecipient = Boolean(counterparty) || hasDocs;

  let amountDisplay: string | null = null;
  if (amountHandle && amountHandle.kind === 'AMOUNT') {
    amountDisplay = amountHandle.unit ? `${amountHandle.decimal} ${amountHandle.unit}` : amountHandle.raw;
    if (amountHandle.pasted) pastedRecipient = true;
  }

  let summary = opts.summaryHint?.trim() || '';
  if (amountDisplay && counterparty) summary = `Pay ${amountDisplay} to ${counterparty.label}`;
  else if (!amountDisplay && counterparty) summary = `Pay ${counterparty.label}`;
  else if (amountDisplay && !counterparty) summary = hasDocs ? `Pay ${amountDisplay} (attached doc)` : `Pay ${amountDisplay}`;
  else if (!summary) summary = hasDocs ? 'Pay attached document' : 'Payment reminder';

  return {
    summary,
    segments: segments.map((s) => ({ text: s.text, pasted: s.pasted })),
    document_ids: [...opts.documentIds],
    has_amount: hasAmount,
    has_recipient: hasRecipient,
    amount_display: amountDisplay,
    counterparty,
    pasted_recipient: pastedRecipient,
    typo_warning: typoWarning,
  };
}

/**
 * Checks whether a saved contact snapshot changed or was removed since the reminder was saved.
 */
export function contactWarningFor(r: ReminderRecord, book: readonly ContactEntry[]): string | null {
  const c = r.counterparty;
  if (!c) return null;
  if (c.kind === 'CONTACT' && c.contact_id) {
    const live = book.find((b) => b.contact_id === c.contact_id);
    if (!live) return `Saved contact "${c.label}" is no longer in your Contacts. Check the recipient carefully before signing.`;
    if (c.address && live.address.toLowerCase() !== c.address.toLowerCase()) {
      return `Contact "${live.label}"'s address changed since this reminder was saved. Check the address before signing.`;
    }
    // A contact saved from pasted text is the case a planted address hides in; the confirmation screen labels it too
    // (R3), but the reminder card is where the user decides to pay. (Restored: b6d1667 had removed it.)
    if (live.provenance === 'ADDRESS_BOOK_FROM_EXTERNAL') {
      return `Contact "${live.label}" was saved from pasted text. Check the address before signing.`;
    }
  }
  return null;
}

/**
 * Normalizes complete typed/pasted segments into a form that both real and stub planners understand,
 * while strictly keeping every `pasted: true` segment intact (no provenance laundering).
 */
export function replaySegmentsForExecution(
  segments: readonly ReminderSegment[],
  opts: { stubMode?: boolean } = {},
): ReminderSegment[] {
  const copy = segments.map((s) => ({ text: s.text, pasted: s.pasted }));
  if (!opts.stubMode) return copy;

  const REVERSED_RE = /^send\s+([A-Za-z][\w.-]*(?:\s+[A-Za-z][\w.-]*)?|0x[0-9a-fA-F]{40}|[A-Za-z0-9-]+\.eth)\s+(\d+(?:\.\d+)?(?:\s*[A-Za-z]{2,10}))\s*$/i;
  const normalizeSingleText = (raw: string) => {
    let t = raw.trim().replace(/^(?:pay|transfer|wire|tip|send)\b\s*/i, 'send ');
    const reversed = REVERSED_RE.exec(t);
    if (reversed) t = `send ${reversed[2]!.trim()} to ${reversed[1]!.trim()}`;
    return t;
  };

  // Stub planner only recognizes "send <amt> to <recipient>". Rewrite verb/word-order cleanly while preserving
  // `pasted: true` whenever any rewritten text was pasted (never laundering provenance).
  if (copy.length === 1) {
    return [{ text: normalizeSingleText(copy[0]!.text), pasted: copy[0]!.pasted }];
  }

  const joined = copy.map((s) => s.text).join('').trim().replace(/^(?:pay|transfer|wire|tip|send)\b\s*/i, 'send ');
  if (REVERSED_RE.test(joined)) {
    return [{ text: normalizeSingleText(joined), pasted: copy.some((s) => s.pasted) }];
  }

  // Multi-segment with recipient already after "to" (e.g. typed prefix + pasted recipient address): keep pasted segment untouched.
  if (copy[0]) {
    copy[0] = { text: copy[0].text.replace(/^(?:pay|transfer|wire|tip|send)\b/i, 'send'), pasted: copy[0].pasted };
  }
  return copy;
}

/**
 * Merges a user's answer (e.g. `"0.05 ETH"`, `"Alice"`, `"0.05 ETH to Alice"`) into an open
 * incomplete reminder (`"pay to Alice"` or pasted recipient), keeping every pasted segment untouched.
 */
export function mergeReminderPayReply(
  ask: ReminderPayQuestionState,
  replySegments: readonly ReminderSegment[],
  opts: { addressBook: readonly ContactEntry[]; knownAddresses: readonly string[]; stubMode?: boolean },
): { ok: true; segments: ReminderSegment[]; documents: string[] } | { ok: false; error: string } {
  const replyText = replySegments.map((s) => s.text).join('').trim();
  if (!replyText) return { ok: false, error: 'Please enter the missing payment details.' };

  // Scan the reply alone first for secrets!
  const scan = new Sanitizer({ addressBook: opts.addressBook, knownAddresses: opts.knownAddresses }).sanitize({
    request_id: `rem-reply-${crypto.randomUUID()}`,
    turn: 1,
    text: replyText,
    segments: replySegments,
  });
  if (scan.intake.blocked) return { ok: false, error: 'Blocked: secret material detected in reply.' };

  const replyHasAmount = scan.intake.handles.some((h) => h.kind === 'AMOUNT' && (!h.unit || !DURATION_UNITS.has(h.unit)));
  const replyHasRecipient = scan.intake.handles.some((h) => h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS');

  // If the user answered with a complete transfer ("send 0.05 ETH to Bob" or "0.05 ETH to Bob"), honor it cleanly.
  if (replyHasAmount && replyHasRecipient) {
    const cleanReply = replySegments.map((s) => ({ text: s.text, pasted: s.pasted }));
    const first = cleanReply[0];
    if (first && !first.pasted && !/^(?:send|pay|transfer)\b/i.test(first.text.trimStart())) {
      cleanReply[0] = { text: `send ${first.text.trimStart()}`, pasted: false };
    }
    return {
      ok: true,
      segments: replaySegmentsForExecution(cleanReply, { stubMode: opts.stubMode }),
      documents: [...ask.documents],
    };
  }

  // Case A: Reminder had a recipient, user just supplied the amount ("0.05 ETH")
  if (!ask.missing_recipient && ask.missing_amount && replyHasAmount) {
    const cleanedOriginal = stripLeadingVerb(ask.segments);
    // cleanedOriginal is e.g. [{ text: "to Alice", pasted: false }] or [{ text: "to ", pasted: false }, { text: "0x...", pasted: true }]
    const hasLeadingTo = cleanedOriginal[0] && !cleanedOriginal[0].pasted && /^to\b/i.test(cleanedOriginal[0].text.trimStart());
    const merged: ReminderSegment[] = [
      { text: 'send ', pasted: false },
      ...replySegments.map((s) => ({ text: s.text, pasted: s.pasted })),
      { text: hasLeadingTo ? ' ' : ' to ', pasted: false },
      ...cleanedOriginal,
    ];
    return { ok: true, segments: compactSegments(merged), documents: [...ask.documents] };
  }

  // Case B: Reminder had an amount, user just supplied the recipient ("Alice" or pasted 0x...)
  if (ask.missing_recipient && !ask.missing_amount && replyHasRecipient) {
    const cleanedOriginal = stripLeadingVerb(ask.segments);
    const merged: ReminderSegment[] = [
      { text: 'send ', pasted: false },
      ...cleanedOriginal,
      { text: ' to ', pasted: false },
      ...replySegments.map((s) => ({ text: s.text, pasted: s.pasted })),
    ];
    return { ok: true, segments: compactSegments(merged), documents: [...ask.documents] };
  }

  // Fallback: concatenate safely, preserving all pasted marks, and let the full resolver ask/validate
  const combined: ReminderSegment[] = [
    ...ask.segments.map((s) => ({ text: s.text, pasted: s.pasted })),
    { text: '\n', pasted: false },
    ...replySegments.map((s) => ({ text: s.text, pasted: s.pasted })),
  ];
  return { ok: true, segments: combined, documents: [...ask.documents] };
}

function stripLeadingVerb(segments: readonly ReminderSegment[]): ReminderSegment[] {
  const copy = segments.map((s) => ({ text: s.text, pasted: s.pasted }));
  if (copy[0]) {
    copy[0] = { text: copy[0].text.replace(/^(?:send|pay|transfer|wire|tip)\s+/i, ''), pasted: copy[0].pasted };
    if (!copy[0].text) copy.shift();
  }
  return copy;
}

function compactSegments(segments: readonly ReminderSegment[]): ReminderSegment[] {
  const out: ReminderSegment[] = [];
  for (const s of segments) {
    if (!s.text) continue;
    const prev = out.at(-1);
    if (prev && prev.pasted === s.pasted) prev.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

/**
 * Resolves explicit date + optional time from UI modal/snooze inputs using the same rules:
 *   - date + time -> that local day at that time
 *   - date only -> 00:00 AM of that day
 *   - time only -> today at that time if > now, else tomorrow at that time
 */
export function resolveExplicitDateTime(
  opts: { date?: string; time?: string; due_at?: string; timezone?: string; now?: Date },
): { ok: true; due_at: string; due_display: string; timezone: string } | { ok: false; error: string } {
  const now = opts.now ?? new Date();
  const tz = resolveTimeZone(opts.timezone);

  if (opts.due_at && !opts.date && !opts.time) {
    const parsed = new Date(opts.due_at);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: 'invalid_due_at' };
    if (parsed.getTime() <= now.getTime()) return { ok: false, error: 'due_at_in_past' };
    return { ok: true, due_at: parsed.toISOString(), due_display: formatDueDisplay(parsed, tz), timezone: tz };
  }

  let hour = 0;
  let minute = 0;
  let hasTime = false;
  if (opts.time) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(opts.time.trim());
    if (!m) return { ok: false, error: 'invalid_time' };
    hour = Number(m[1]);
    minute = Number(m[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return { ok: false, error: 'invalid_time' };
    hasTime = true;
  }

  const today = zonedDateParts(now, tz);
  let target: Date;
  if (opts.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opts.date.trim());
    if (!m) return { ok: false, error: 'invalid_date' };
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (!isValidCalendarDate(y, mo, d)) return { ok: false, error: 'invalid_date' };
    target = zonedLocalToUtcDate(y, mo, d, hasTime ? hour : 0, hasTime ? minute : 0, tz);
  } else if (hasTime) {
    const cand = zonedLocalToUtcDate(today.year, today.month, today.day, hour, minute, tz);
    if (cand.getTime() <= now.getTime()) {
      const next = addCalendarDays(today.year, today.month, today.day, 1);
      target = zonedLocalToUtcDate(next.year, next.month, next.day, hour, minute, tz);
    } else {
      target = cand;
    }
  } else {
    return { ok: false, error: 'missing_schedule' };
  }

  if (target.getTime() <= now.getTime()) return { ok: false, error: 'due_at_in_past' };
  return { ok: true, due_at: target.toISOString(), due_display: formatDueDisplay(target, tz), timezone: tz };
}

export interface ReminderRouteContext {
  store: () => ReminderStore;
  chainId: number;
  account: () => string | null;
  addressBook: () => readonly ContactEntry[];
  knownAddresses: () => readonly string[];
  hasDocument: (id: string) => boolean;
  now?: () => Date;
  onPay: (reminder: ReminderRecord) => Reply | Promise<Reply>;
  onAudit?: (event: string, data: Record<string, unknown>) => void;
}

function parseJson<T>(schema: z.ZodType<T>, body: string): T | null {
  try {
    const r = schema.safeParse(JSON.parse(body));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Builds and analyzes structured reminder form fields shared by create and update routes. */
function buildReminderContent(
  input: z.infer<typeof CreateBody>,
  docIds: readonly string[],
  ctx: ReminderRouteContext,
  recipientPasted: boolean,
): { ok: true; analysis: ReturnType<typeof analyzeReminderSegments> } | { ok: false; reply: Reply } {
  const segs: ReminderSegment[] = [];
  const amt = input.amount?.trim();
  const tok = input.token?.trim();
  const recip = input.recipient?.trim();
  const note = input.note?.trim();

  if (amt && tok && recip) {
    segs.push({ text: `pay ${amt} ${tok} to `, pasted: false });
    segs.push({ text: recip, pasted: recipientPasted });
  } else if (amt && recip) {
    segs.push({ text: `pay ${amt} to `, pasted: false });
    segs.push({ text: recip, pasted: recipientPasted });
  } else if (recip) {
    segs.push({ text: 'pay to ', pasted: false });
    segs.push({ text: recip, pasted: recipientPasted });
  } else if (amt) {
    segs.push({ text: `pay ${amt}${tok ? ` ${tok}` : ''}`, pasted: false });
  } else if (note) {
    segs.push({ text: note, pasted: recipientPasted });
  } else if (docIds.length > 0) {
    segs.push({ text: 'pay attached document', pasted: false });
  } else {
    return { ok: false, reply: { status: 400, body: { error: 'missing_payment_context' } } };
  }

  const analysis = analyzeReminderSegments(compactSegments(segs), {
    addressBook: ctx.addressBook(),
    knownAddresses: ctx.knownAddresses(),
    documentIds: [...docIds],
    summaryHint: note || undefined,
  });
  if (analysis.blocked) return { ok: false, reply: { status: 400, body: { error: 'blocked_secret' } } };
  if (analysis.pending_hash_question) return { ok: false, reply: { status: 400, body: { error: 'pending_secret_check' } } };
  return { ok: true, analysis };
}

/** Handles `/api/reminders/*`: list, create, update, snooze, dismiss, pay. Returns null for unrelated paths. */
export function reminderRoutes(ctx: ReminderRouteContext) {
  const bad: Reply = { status: 400, body: { error: 'bad_request' } };
  const notConnected: Reply = { status: 409, body: { error: 'wallet_not_connected' } };
  const notFound: Reply = { status: 404, body: { error: 'not_found' } };

  const viewItem = (r: ReminderRecord, now: Date) => ({
    ...r,
    is_due: (r.status === 'PENDING' || r.status === 'SNOOZED' || r.status === 'TRIGGERED') && new Date(r.due_at).getTime() <= now.getTime(),
    contact_warning: contactWarningFor(r, ctx.addressBook()),
  });

  const listing = (acct: string, now: Date) => {
    const items = ctx.store().list(ctx.chainId, acct).map((r) => viewItem(r, now));
    const dueCount = items.filter((r) => r.is_due).length;
    return { chain_id: ctx.chainId, account: acct, due_count: dueCount, reminders: items };
  };

  return async (path: string, body: string): Promise<Reply | null> => {
    if (!path.startsWith('/api/reminders/')) return null;
    const route = path.slice('/api/reminders/'.length);
    if (route !== 'list' && route !== 'create' && route !== 'update' && route !== 'snooze' && route !== 'dismiss' && route !== 'pay') {
      return null; // caller may handle other reminder routes such as save-draft / answer-pay
    }

    const acct = ctx.account();
    const now = ctx.now?.() ?? new Date();

    if (route === 'list') {
      if (!acct) return { status: 200, body: { chain_id: ctx.chainId, account: null, due_count: 0, reminders: [] } };
      return { status: 200, body: listing(acct, now) };
    }

    if (!acct) return notConnected;

    if (route === 'create') {
      const input = parseJson(CreateBody, body);
      if (!input) return bad;
      const docIds = input.documents ?? [];
      if (docIds.some((id) => !ctx.hasDocument(id))) return notFound;

      const resolvedTime = resolveExplicitDateTime({
        date: input.date,
        time: input.time,
        due_at: input.due_at,
        timezone: input.timezone,
        now,
      });
      if (!resolvedTime.ok) return { status: 400, body: { error: resolvedTime.error } };

      const content = buildReminderContent(input, docIds, ctx, Boolean(input.recipient_pasted));
      if (!content.ok) return content.reply;
      const { analysis } = content;

      const created = ctx.store().create({
        chain_id: ctx.chainId,
        account: acct,
        due_at: resolvedTime.due_at,
        timezone: resolvedTime.timezone,
        due_display: resolvedTime.due_display,
        summary: analysis.summary,
        segments: analysis.segments,
        document_ids: analysis.document_ids,
        has_amount: analysis.has_amount,
        has_recipient: analysis.has_recipient,
        counterparty: analysis.counterparty,
      });
      ctx.onAudit?.('reminder.created', {
        reminder_id: created.reminder_id,
        due_at: created.due_at,
        has_amount: created.has_amount,
        has_recipient: created.has_recipient,
        doc_count: created.document_ids.length,
      });
      return { status: 200, body: { reminder: viewItem(created, now), ...listing(acct, now) } };
    }

    if (route === 'update') {
      const input = parseJson(UpdateBody, body);
      if (!input) return bad;
      const existing = ctx.store().get(input.reminder_id);
      if (!existing || existing.chain_id !== ctx.chainId || existing.account !== acct.toLowerCase()) return notFound;
      if (existing.status === 'PAID' || existing.status === 'DISMISSED') return { status: 409, body: { error: 'reminder_closed' } };

      const docIds = input.documents ?? existing.document_ids;
      if (docIds.some((id) => !ctx.hasDocument(id))) return notFound;

      let due_at = existing.due_at;
      let timezone = resolveTimeZone(input.timezone ?? existing.timezone);
      let due_display = input.timezone ? formatDueDisplay(new Date(existing.due_at), timezone) : existing.due_display;
      if (input.date || input.time || input.due_at) {
        const resolvedTime = resolveExplicitDateTime({
          date: input.date,
          time: input.time,
          due_at: input.due_at,
          timezone,
          now,
        });
        if (!resolvedTime.ok) return { status: 400, body: { error: resolvedTime.error } };
        due_at = resolvedTime.due_at;
        timezone = resolvedTime.timezone;
        due_display = resolvedTime.due_display;
      }

      const prevRecipient = existing.counterparty?.kind === 'ADDRESS'
        ? (existing.counterparty.address ?? existing.counterparty.label)
        : existing.counterparty?.label;
      const sameRecipient = Boolean(
        prevRecipient && input.recipient?.trim().toLowerCase() === prevRecipient.toLowerCase(),
      );
      const recipientPasted = input.recipient_pasted ?? Boolean(sameRecipient && existing.counterparty?.pasted);

      const content = buildReminderContent(input, docIds, ctx, recipientPasted);
      if (!content.ok) return content.reply;
      const { analysis } = content;

      const updated = ctx.store().update(existing.reminder_id, {
        due_at,
        timezone,
        due_display,
        summary: analysis.summary,
        segments: analysis.segments,
        document_ids: analysis.document_ids,
        has_amount: analysis.has_amount,
        has_recipient: analysis.has_recipient,
        counterparty: analysis.counterparty,
      });
      if (!updated) return notFound;
      ctx.onAudit?.('reminder.updated', {
        reminder_id: updated.reminder_id,
        due_at: updated.due_at,
        has_amount: updated.has_amount,
        has_recipient: updated.has_recipient,
        doc_count: updated.document_ids.length,
      });
      return { status: 200, body: { reminder: viewItem(updated, now), ...listing(acct, now) } };
    }

    if (route === 'snooze') {
      const input = parseJson(SnoozeBody, body);
      if (!input) return bad;
      const existing = ctx.store().get(input.reminder_id);
      if (!existing || existing.chain_id !== ctx.chainId || existing.account !== acct.toLowerCase()) return notFound;
      if (existing.status === 'PAID' || existing.status === 'DISMISSED') return { status: 409, body: { error: 'reminder_closed' } };

      const tz = resolveTimeZone(input.timezone ?? existing.timezone);
      let nextIso: string;
      let nextDisplay: string;
      if (input.minutes !== undefined) {
        const nextDate = new Date(now.getTime() + input.minutes * 60_000);
        nextIso = nextDate.toISOString();
        nextDisplay = formatDueDisplay(nextDate, tz);
      } else {
        const res = resolveExplicitDateTime({
          date: input.date,
          time: input.time,
          due_at: input.due_at,
          timezone: tz,
          now,
        });
        if (!res.ok) return { status: 400, body: { error: res.error } };
        nextIso = res.due_at;
        nextDisplay = res.due_display;
      }
      const updated = ctx.store().snooze(existing.reminder_id, nextIso, nextDisplay, tz);
      if (!updated) return notFound;
      ctx.onAudit?.('reminder.snoozed', { reminder_id: updated.reminder_id, due_at: updated.due_at });
      return { status: 200, body: { reminder: viewItem(updated, now), ...listing(acct, now) } };
    }

    if (route === 'dismiss') {
      const input = parseJson(ByIdBody, body);
      if (!input) return bad;
      const existing = ctx.store().get(input.reminder_id);
      if (!existing || existing.chain_id !== ctx.chainId || existing.account !== acct.toLowerCase()) return notFound;
      if (existing.status === 'PAID') return { status: 409, body: { error: 'reminder_already_paid' } };
      const updated = ctx.store().dismiss(existing.reminder_id);
      if (!updated) return notFound;
      ctx.onAudit?.('reminder.dismissed', { reminder_id: updated.reminder_id });
      return { status: 200, body: { reminder: viewItem(updated, now), ...listing(acct, now) } };
    }

    // route === 'pay'
    const input = parseJson(ByIdBody, body);
    if (!input) return bad;
    const existing = ctx.store().get(input.reminder_id);
    if (!existing || existing.chain_id !== ctx.chainId || existing.account !== acct.toLowerCase()) return notFound;
    if (existing.status === 'PAID') return { status: 409, body: { error: 'reminder_already_paid' } };
    if (existing.status === 'DISMISSED') return { status: 409, body: { error: 'reminder_dismissed' } };
    if (existing.document_ids.some((id) => !ctx.hasDocument(id))) return notFound;

    return ctx.onPay(existing);
  };
}

/** Validates a standalone address string (for manual UI validation). */
export function isChecksumOrRawAddress(v: string): boolean {
  return isAddress(v.trim(), { strict: false });
}

export function normalizeAddress(v: string): string {
  return getAddress(v.trim().toLowerCase());
}

export const ReminderSchemas = {
  SegmentSchema,
  SaveDraftBody: z.strictObject({
    request_id: z.uuid(),
    save: z.boolean(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    time: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
    due_at: z.string().max(64).optional(),
    timezone: z.string().max(80).optional(),
  }),
  SaveDeferredBody: z.strictObject({
    request_id: z.uuid(),
    timezone: z.string().max(80).optional(),
  }),
  PayAnswerBody: z.strictObject({
    request_id: z.uuid(),
    segments: z.array(SegmentSchema).min(1).max(20).optional(),
    amount: z.string().max(64).optional(),
    token: z.string().max(24).optional(),
    recipient: z.string().max(120).optional(),
    recipient_pasted: z.boolean().optional(),
  }),
  CancelPayBody: z.strictObject({
    request_id: z.uuid(),
  }),
};
