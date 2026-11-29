/**
 * [2] Value / Handle Table (architecture_v2 §5.3).
 */
import {
  joinLabels,
  plannerView,
  type ClarificationRole,
  type FxQuote,
  type Handle,
  type HandleKind,
  type IntentIR,
  type Label,
  type PlannerHandle,
  type PlannerView,
  type SanitizedIntake,
} from './types.ts';
import { parseWordsToNumber } from './words.ts';

export type ProvenanceLabel = Label;
export type Confidentiality = 'SECRET' | 'PRIVATE' | 'PUBLIC';

export interface UntrustedSource {
  source: string;
  sha256: string;
  span?: [number, number];
}

export interface HandleEntry {
  handle: string;
  kind: HandleKind | 'DERIVED';
  value: string;
  decimal?: string;
  provenance: ProvenanceLabel;
  sourceDetails?: UntrustedSource;
  selected_by: UntrustedSource | null;
  pasted: boolean;
  confidentiality: Confidentiality;
  corroboration: string[];
  turn_fixed_at: number;
  unit?: string;
  display_label?: string;
  origin?: 'UPLOAD' | 'PASTED' | 'URL';
}

export type PlannerHistoryEntry =
  | { turn: number; request_id?: string; kind: 'USER_TEXT'; text: string; handles: PlannerHandle[] }
  | { turn: number; request_id?: string; kind: 'PLANNER_INTENT'; intent: IntentIR }
  | { turn: number; request_id?: string; kind: 'CLARIFICATION_EVENT'; clarify_slot: string; reason_code: string; user_reply?: string };

export interface SlotFixContext {
  action?: string;
  /** The document the intent's doc_role slots point at. Written by the model, so never evidence on its own. */
  docHandle?: string;
}

export interface FixedSlotRecord {
  value: string;
  turn: number;
  request_id: string;
}

/** A clarification the user answered. Kept because the reader runs again on every turn of the request. */
export interface AnsweredClarification {
  request_id: string;
  slot: string;
  role: ClarificationRole;
  candidate_id: string;
  /** Replayed only while the candidate still has this value, so renumbering cannot redirect an old answer. */
  normalized: string;
}

export interface PendingClarification {
  role: ClarificationRole;
  options: string[];
  turn: number;
  request_id?: string;
  /** For non-document (e.g. GRANT_PERMISSION) clarifications: maps candidate_id -> canonical value. */
  optionValues?: Record<string, string>;
}

export class HandleTable {
  public readonly sessionId: string;
  private entries = new Map<string, HandleEntry>();
  private plannerHistory: PlannerHistoryEntry[] = [];
  private fixedSlots = new Map<string, FixedSlotRecord>();
  private driftViolationCount = 0;
  private lastDocHandle?: string;
  private lastRequestId?: string;
  private currentRequestId?: string;
  private answeredClarifications: AnsweredClarification[] = [];
  private pendingClarifications = new Map<string, PendingClarification>();
  private pendingFxQuote?: { key: string; quote: FxQuote };
  private confirmedFxQuotes = new Map<string, FxQuote>();
  private currentTurn = 0;

  constructor(sessionId: string = 'session-default') {
    this.sessionId = sessionId;
  }

  getTurn(): number {
    return this.currentTurn;
  }

  setTurn(turn: number): void {
    this.currentTurn = turn;
  }

  ingestIntake(intake: SanitizedIntake): PlannerView {
    if (intake.blocked) {
      throw new Error('Blocked intake cannot be ingested into the handle table');
    }
    this.currentTurn = intake.turn;
    this.currentRequestId = intake.request_id;

    for (const h of intake.handles) {
      this.registerIntakeHandle(h, intake.turn);
    }

    const view = plannerView(intake);
    const alreadyIngested = this.plannerHistory.some(
      (h) => h.turn === intake.turn && h.kind === 'USER_TEXT',
    );
    if (!alreadyIngested) {
      this.plannerHistory.push({
        turn: intake.turn,
        request_id: intake.request_id,
        kind: 'USER_TEXT',
        text: intake.text,
        handles: view.handles,
      });
    }

    return view;
  }

  private registerIntakeHandle(h: Handle, turn: number): void {
    const existing = this.entries.get(h.id);
    const isPasted = 'pasted' in h ? Boolean(h.pasted) : false;
    const pasted = existing ? Boolean(existing.pasted || isPasted) : isPasted;

    const entry: HandleEntry = {
      handle: h.id,
      kind: h.kind,
      value: h.kind === 'AMOUNT' ? h.decimal : h.kind === 'CONTACT' ? h.contact_id : h.kind === 'DOC' ? h.doc_id : h.value,
      decimal: h.kind === 'AMOUNT' ? h.decimal : undefined,
      provenance: h.label,
      sourceDetails: h.kind === 'DOC' ? { source: h.doc_id, sha256: h.sha256 } : undefined,
      selected_by: null,
      pasted,
      confidentiality: h.kind === 'CONTACT' ? 'PRIVATE' : 'PUBLIC',
      corroboration: [],
      turn_fixed_at: existing ? existing.turn_fixed_at : turn,
      unit: h.kind === 'AMOUNT' ? h.unit : undefined,
      display_label: h.kind === 'CONTACT' ? h.display_label : undefined,
      origin: h.kind === 'DOC' ? h.origin : undefined,
    };

    if (existing) {
      if (existing.provenance === 'UNTRUSTED_EXTERNAL' && entry.provenance !== 'UNTRUSTED_EXTERNAL') {
        throw new Error(`Illegal label upgrade: handle ${h.id} cannot be upgraded from UNTRUSTED_EXTERNAL to ${entry.provenance}`);
      }
      existing.pasted = existing.pasted || isPasted;
      if (existing.turn_fixed_at === turn) {
        return;
      }
    }

    this.entries.set(h.id, entry);
  }

  setEntry(entry: HandleEntry): void {
    const existing = this.entries.get(entry.handle);
    if (existing) {
      if (
        existing.provenance === 'UNTRUSTED_EXTERNAL' &&
        entry.provenance !== 'UNTRUSTED_EXTERNAL' &&
        entry.provenance !== 'ADDRESS_BOOK_FROM_EXTERNAL'
      ) {
        throw new Error(
          `Invariant violation: handle ${entry.handle} has provenance UNTRUSTED_EXTERNAL and cannot be upgraded to ${entry.provenance}`,
        );
      }
      entry.pasted = Boolean(existing.pasted || entry.pasted);
    }
    this.entries.set(entry.handle, { ...entry });
  }

  getEntry(handle: string): HandleEntry | undefined {
    return this.entries.get(handle);
  }

  hasEntry(handle: string): boolean {
    return this.entries.has(handle);
  }

  /**
   * The handles the user's own text minted in this request (every turn of it). The table lives for the whole
   * conversation, so an entry from an earlier request is still here; it is evidence for that request only.
   */
  handlesOfRequest(request_id: string): Set<string> {
    const ids = new Set<string>();
    for (const h of this.plannerHistory) {
      if (h.kind === 'USER_TEXT' && h.request_id === request_id) for (const x of h.handles) ids.add(x.id);
    }
    return ids;
  }

  getAllEntries(): HandleEntry[] {
    return Array.from(this.entries.values());
  }

  setDocExtractedRole(
    docHandle: string,
    role: string,
    value: string,
    docId: string,
    docSha256: string,
    turn: number,
    corroboration: string[] = [],
    span?: [number, number],
  ): string {
    const roleHandle = `${docHandle}.${role}`;
    const entry: HandleEntry = {
      handle: roleHandle,
      kind: 'DERIVED',
      value,
      provenance: 'UNTRUSTED_EXTERNAL',
      sourceDetails: { source: docId, sha256: docSha256, span },
      selected_by: null,
      pasted: false,
      confidentiality: 'PUBLIC',
      corroboration,
      turn_fixed_at: turn,
    };
    this.setEntry(entry);
    return roleHandle;
  }

  applySelectionTaint(handle: string, source: string, sha256: string, span?: [number, number]): void {
    const entry = this.entries.get(handle);
    if (!entry) throw new Error(`Handle not found: ${handle}`);
    entry.selected_by = { source, sha256, span };
  }

  createDerivedValue(
    handleId: string,
    value: string,
    inputHandles: string[],
    turn: number,
    unit?: string,
  ): HandleEntry {
    const inputs = inputHandles.map((h) => {
      const e = this.entries.get(h);
      if (!e) throw new Error(`Input handle ${h} not found for derived value`);
      return e;
    });

    const provenance = inputs.length === 0 ? 'USER' : joinLabels(inputs.map((i) => i.provenance));
    const anyPasted = inputs.some((i) => i.pasted);
    const tainted = inputs.find((i) => i.selected_by !== null)?.selected_by ?? null;
    const source = inputs.find((i) => i.sourceDetails !== undefined)?.sourceDetails;

    const entry: HandleEntry = {
      handle: handleId,
      kind: 'DERIVED',
      value,
      decimal: value,
      provenance,
      sourceDetails: source,
      selected_by: tainted,
      pasted: anyPasted,
      confidentiality: 'PUBLIC',
      corroboration: [],
      turn_fixed_at: turn,
      unit,
    };

    this.setEntry(entry);
    return entry;
  }

  saveAddressBookFromExternal(handle: string, contactId: string, label: string): HandleEntry {
    const entry = this.entries.get(handle);
    if (!entry) throw new Error(`Handle not found: ${handle}`);
    if (entry.provenance !== 'UNTRUSTED_EXTERNAL') {
      throw new Error(`Cannot upgrade non-external handle: ${entry.provenance}`);
    }

    const upgraded: HandleEntry = {
      ...entry,
      kind: 'CONTACT',
      value: contactId,
      display_label: label,
      provenance: 'ADDRESS_BOOK_FROM_EXTERNAL',
      turn_fixed_at: this.currentTurn,
    };

    this.entries.set(handle, upgraded);
    return upgraded;
  }

  getPlannerView(intake: SanitizedIntake): PlannerView {
    return plannerView(intake);
  }

  getPlannerHistory(): readonly PlannerHistoryEntry[] {
    return [...this.plannerHistory];
  }

  /**
   * Rewrites the user's words of earlier turns (BUGS #58): the sanitiser found that pieces typed there were part of a
   * secret completed later, so the history the planner reads from now on must not hold them. `apply` returns the text
   * with those pieces redacted; only USER_TEXT and a clarification's typed reply hold the user's words.
   */
  scrubUserText(turns: readonly number[], apply: (turn: number, text: string) => string): void {
    const set = new Set(turns);
    this.plannerHistory = this.plannerHistory.map((h) => {
      if (!set.has(h.turn)) return h;
      if (h.kind === 'USER_TEXT') return { ...h, text: apply(h.turn, h.text) };
      if (h.kind === 'CLARIFICATION_EVENT' && h.user_reply !== undefined) return { ...h, user_reply: apply(h.turn, h.user_reply) };
      return h;
    });
  }

  recordPlannerIntent(intent: IntentIR): void {
    const clean = structuredClone(intent);
    delete clean._slot_verification;
    delete clean.clarification_question;
    this.plannerHistory.push({
      turn: this.currentTurn,
      request_id: this.currentRequestId,
      kind: 'PLANNER_INTENT',
      intent: clean,
    });
  }

  recordClarificationEvent(clarify_slot: string, reason_code: string, user_reply?: string): void {
    this.plannerHistory.push({
      turn: this.currentTurn,
      request_id: this.currentRequestId,
      kind: 'CLARIFICATION_EVENT',
      clarify_slot,
      reason_code,
      user_reply,
    });
  }

  setPendingClarification(
    slot: string,
    role: ClarificationRole,
    options: string[],
    turn?: number,
    request_id?: string,
    optionValues?: Record<string, string>,
  ): void {
    const t = turn ?? (this.currentTurn > 0 ? this.currentTurn : 1);
    this.pendingClarifications.set(slot, {
      role,
      options: [...options],
      turn: t,
      request_id,
      ...(optionValues ? { optionValues: { ...optionValues } } : {}),
    });
  }

  getPendingClarification(slot: string): PendingClarification | undefined {
    return this.pendingClarifications.get(slot);
  }

  clearPendingClarification(slot: string): void {
    this.pendingClarifications.delete(slot);
  }

  recordAnsweredClarification(answer: AnsweredClarification): void {
    this.answeredClarifications = this.answeredClarifications.filter(
      (a) => !(a.request_id === answer.request_id && a.slot === answer.slot),
    );
    this.answeredClarifications.push({ ...answer });
  }

  getAnsweredClarifications(request_id: string): readonly AnsweredClarification[] {
    return this.answeredClarifications.filter((a) => a.request_id === request_id);
  }

  setPendingFxQuote(key: string, quote: FxQuote): void {
    this.pendingFxQuote = { key, quote };
  }

  getPendingFxQuote(): { key: string; quote: FxQuote } | undefined {
    return this.pendingFxQuote;
  }

  clearPendingFxQuote(): void {
    this.pendingFxQuote = undefined;
  }

  confirmPendingFxQuote(key?: string): FxQuote | undefined {
    if (!this.pendingFxQuote) return undefined;
    if (key && this.pendingFxQuote.key !== key) return undefined;
    const { key: k, quote } = this.pendingFxQuote;
    this.confirmedFxQuotes.set(k, quote);
    this.pendingFxQuote = undefined;
    return quote;
  }

  getConfirmedFxQuote(key: string): FxQuote | undefined {
    return this.confirmedFxQuotes.get(key);
  }

  checkAndRecordSlotFix(
    slotName: string,
    normalizedValue: string,
    intake: SanitizedIntake,
    addressBook?: Array<{ contact_id: string; label: string; address: string }>,
    context?: SlotFixContext,
  ): 'OK' | 'DRIFT_CLARIFY' | 'DRIFT_BLOCK' {
    // R7: fixed slots reset only on what the user did, never on the model's action or slots.
    //  1. A new request starting at turn 1.
    //  2. The payment moves to a document the user names in this very turn. Merely mentioning or pasting a document
    //     is not enough, and neither is the model pointing at one the user did not name.
    const namedDocs = new Set<string>();
    for (const h of intake.handles) if (h.kind === 'DOC') namedDocs.add(h.id);
    for (const m of intake.text.matchAll(/\$doc_[1-9]\d*/g)) namedDocs.add(m[0]);
    const usedDoc = context ? context.docHandle : [...namedDocs][0];

    const isNewRequest = this.lastRequestId !== undefined && this.lastRequestId !== intake.request_id && intake.turn === 1;
    const isNewUserDoc = usedDoc !== undefined && namedDocs.has(usedDoc) && usedDoc !== this.lastDocHandle;

    if (isNewRequest || isNewUserDoc) {
      this.fixedSlots.clear();
      this.driftViolationCount = 0;
    }
    if (isNewUserDoc || (usedDoc !== undefined && this.lastDocHandle === undefined)) this.lastDocHandle = usedDoc;
    this.lastRequestId = intake.request_id;

    const prev = this.fixedSlots.get(slotName);
    if (!prev || prev.turn >= intake.turn) {
      this.fixedSlots.set(slotName, { value: normalizedValue, turn: intake.turn, request_id: intake.request_id });
      return 'OK';
    }

    if (prev.value.toLowerCase() === normalizedValue.toLowerCase()) {
      return 'OK';
    }

    const normNew = normalizedValue.toLowerCase();

    // 1. Check handle match against intake.handles
    const handleMatch = intake.handles.some((h: Handle) => {
      if (h.kind === 'AMOUNT') return h.decimal.toLowerCase() === normNew;
      if (h.kind === 'CONTACT') {
        if (h.display_label.toLowerCase() === normNew || h.contact_id.toLowerCase() === normNew) return true;
        if (addressBook) {
          const c = addressBook.find(
            (contact) =>
              contact.contact_id.toLowerCase() === h.contact_id.toLowerCase() ||
              contact.label.toLowerCase() === h.display_label.toLowerCase(),
          );
          if (c && c.address.toLowerCase() === normNew) return true;
        }
        return false;
      }
      if (h.kind === 'ADDRESS' || h.kind === 'ENS') return h.value.toLowerCase() === normNew;
      if ('value' in h && typeof h.value === 'string') return h.value.toLowerCase() === normNew;
      return false;
    });

    // 2. Check if amount was provided in user text via number words
    let amountTextMatch = false;
    if (slotName === 'amount') {
      // Strip handle references ($amt_1, $addr_1, etc.) so handle IDs do not get mistaken for numbers
      const textWithoutHandles = intake.text.replace(/\$[a-zA-Z0-9_]+/g, ' ').toLowerCase();
      const words = textWithoutHandles.replace(/[^a-z0-9\s.-]/g, ' ').split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i++) {
        for (let len = 1; len <= Math.min(8, words.length - i); len++) {
          const phrase = words.slice(i, i + len).join(' ');
          const parsed = parseWordsToNumber(phrase);
          if (parsed !== null && String(parsed) === normNew) {
            amountTextMatch = true;
            break;
          }
        }
        if (amountTextMatch) break;
      }
    }

    // 3. Check asset symbol in user text or amount handle units
    const escaped = normNew.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const assetRegex = new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, 'iu');
    const assetMatch =
      slotName === 'asset' &&
      (assetRegex.test(intake.text) ||
        intake.handles.some((h: Handle) => h.kind === 'AMOUNT' && h.unit?.toLowerCase() === normNew));

    // 4. Check recipient / contact in user text or address book
    let recipientTextMatch = false;
    if (slotName === 'recipient' || slotName === 'party' || slotName === 'spender') {
      if (addressBook) {
        for (const c of addressBook) {
          if (
            c.address.toLowerCase() === normNew ||
            c.label.toLowerCase() === normNew ||
            c.contact_id.toLowerCase() === normNew
          ) {
            const labelRegex = new RegExp(
              `(?<![\\p{L}\\p{N}_$])${c.label.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_$])`,
              'iu'
            );
            if (labelRegex.test(intake.text)) {
              recipientTextMatch = true;
              break;
            }
          }
        }
      }
      if (!recipientTextMatch && /^0x[0-9a-fA-F]{40}$/.test(normNew)) {
        if (intake.text.toLowerCase().includes(normNew)) {
          recipientTextMatch = true;
        }
      }
    }

    const userProvidedInTurn = handleMatch || amountTextMatch || assetMatch || recipientTextMatch;

    if (userProvidedInTurn) {
      this.fixedSlots.set(slotName, { value: normalizedValue, turn: intake.turn, request_id: intake.request_id });
      return 'OK';
    }

    this.driftViolationCount++;
    return this.driftViolationCount > 1 ? 'DRIFT_BLOCK' : 'DRIFT_CLARIFY';
  }

  toJSON(): string {
    return JSON.stringify({
      sessionId: this.sessionId,
      currentTurn: this.currentTurn,
      entries: Array.from(this.entries.entries()),
      plannerHistory: this.plannerHistory,
      pendingClarifications: Array.from(this.pendingClarifications.entries()),
      answeredClarifications: this.answeredClarifications,
      fixedSlots: Array.from(this.fixedSlots.entries()),
      driftViolationCount: this.driftViolationCount,
      lastDocHandle: this.lastDocHandle,
      lastRequestId: this.lastRequestId,
      currentRequestId: this.currentRequestId,
    });
  }

  static fromJSON(json: string): HandleTable {
    const parsed = JSON.parse(json);
    const table = new HandleTable(parsed.sessionId);
    table.currentTurn = parsed.currentTurn ?? 0;
    for (const [k, v] of parsed.entries ?? []) {
      table.entries.set(k, v);
    }
    table.plannerHistory = parsed.plannerHistory ?? [];
    for (const [k, v] of parsed.pendingClarifications ?? []) {
      table.pendingClarifications.set(k, v);
    }
    table.answeredClarifications = parsed.answeredClarifications ?? [];
    for (const [k, v] of parsed.fixedSlots ?? []) {
      table.fixedSlots.set(k, v);
    }
    table.driftViolationCount = parsed.driftViolationCount ?? 0;
    table.lastDocHandle = parsed.lastDocHandle;
    table.lastRequestId = parsed.lastRequestId;
    table.currentRequestId = parsed.currentRequestId;
    return table;
  }

  clear(): void {
    this.entries.clear();
    this.plannerHistory = [];
    this.fixedSlots.clear();
    this.driftViolationCount = 0;
    this.lastDocHandle = undefined;
    this.lastRequestId = undefined;
    this.currentRequestId = undefined;
    this.answeredClarifications = [];
    this.pendingClarifications.clear();
    this.currentTurn = 0;
  }
}
