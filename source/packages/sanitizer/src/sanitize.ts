/**
 * [1a] Text sanitiser pipeline (architecture_v2 §5.2). Code only, no model. Steps run in a LOCKED order:
 *
 *   1. bound        length cap, well-formed UTF-16
 *   2. normalise    NFC + strip zero-width / bidi / tag / variation selectors  (BEFORE detection: I-B3)
 *   3. secrets      registry, keystore, xprv/xpub, 32-byte hex, BIP-39 (+ cross-turn carry)
 *                   any BLOCK ends the request: empty text, no handles, nothing for the model or the log
 *   4. paste        pasted blocks -> $doc handles (UNTRUSTED_EXTERNAL), returned separately for [1b]  (I-A6)
 *   5. handles      $hash, $addr, $ens, $contact, $amt                                                   (I-B7)
 *   6. flags        non-ASCII digits, superscripts, look-alike punctuation, mixed script                 (I-B4)
 *
 * Output: an I1 SanitizedIntake that has been validated against the shared zod schema.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  I1_VERSION,
  SanitizedIntake,
  type BlockKind,
  type Handle,
  type IntakeFlag,
  type PendingQuestion,
} from '@acl/interfaces';
import { valueFlags } from './flags.ts';
import { extractHandles, HandleAllocator, pastedValues, pastedValuesAcross, type ContactEntry } from './handles.ts';
import { findLookalike } from '@acl/lookalike';
import { getAddress } from 'viem';
import type { Locale } from './numbers.ts';
import { pasteSignals, splitPasted, type PasteSignal } from './paste.ts';
import { detectBip39, detectSplitThreeLetter, NO_THREE_LETTER_CARRY, tokenize, type ThreeLetterCarry } from './secrets/bip39.ts';
import { CrossTurnPieces, type HistoryScrub } from './scrub.ts';
import { detectHex32, detectSplitBase36, detectSplitHex32 } from './secrets/hex32.ts';
import { detectBip39WithDecoded, detectEncoded } from './secrets/encoded.ts';
import { detectBase58Keys, detectExtendedKeys, detectKeystore, detectRegistry, type SecretRegistry } from './secrets/other.ts';
import { BLOCK_PRIORITY, type Finding } from './secrets/types.ts';
import { applyReplacements, type Replacement } from './spans.ts';
import { normaliseWorkingCopy, type NormaliseResult } from './unicode.ts';

/** Longer chat messages are cut; anything this long belongs in the paste/attach box. */
export const MAX_INPUT_CHARS = 50_000;

export interface SanitizerContext {
  /** The user's own accounts, the session-key address and canary addresses (derive-and-match, I-B1).
   *  Address-book addresses are added automatically. */
  knownAddresses?: readonly string[];
  addressBook?: readonly ContactEntry[];
  /** Exact-match secrets (session key, canaries). */
  registry?: SecretRegistry;
  /** The user's number format, if set in settings: resolves "1.234" / "1,234", otherwise flagged AMBIGUOUS_NUMBER. */
  numberLocale?: Locale;
  /** Allowlisted spenders by configured name ("Permit2" -> address): a clarification reply may name one (R5). */
  allowlistedSpenders?: Readonly<Record<string, string>>;
}

/** A run of the message as the user produced it: typed, or pasted (from UI paste events, v2.1 M3). */
export interface InputSegment {
  text: string;
  pasted: boolean;
}

export interface SanitizeInput {
  request_id: string;
  turn: number;
  /** The whole message. When `segments` is given it must equal their texts joined. */
  text: string;
  /**
   * The message split into typed and pasted runs, from the UI's paste events. Absent for input that does not
   * come from the UI (then nothing is marked pasted). Segments, not offsets: offsets would not survive
   * normalisation and redaction.
   */
  segments?: readonly InputSegment[];
  /** Refs (from earlier pending_questions) that the user confirmed in the UI to be transaction hashes. */
  confirmedTxHashRefs?: ReadonlySet<string>;
  /**
   * Index of the first segment that is the user's typed reply to a clarifying question. The UI joins the original
   * request, a newline and the reply (and any later replies) so the planner sees the whole request; the intake then
   * carries `answer`: which handles the reply itself gives and which value flags the reply alone raises.
   */
  answerFrom?: number;
}

/** A pasted block, to be handed to the document normaliser [1b]. Never sent to the planner. */
export interface QuarantinedDoc {
  handle_id: string;
  doc_id: string;
  sha256: string;
  origin: 'PASTED';
  text: string;
  signals: PasteSignal[];
}

/** What the audit log may record about this step: kinds and counts, never values. */
export interface SanitizeAudit {
  truncated: boolean;
  removed: NormaliseResult['removed'];
  findings: { kind: Finding['kind']; action: Finding['action']; crossTurn?: boolean }[];
  paste_signals: PasteSignal[];
}

export interface SanitizeResult {
  intake: SanitizedIntake;
  quarantine: QuarantinedDoc[];
  audit: SanitizeAudit;
  /**
   * Set when this turn completed a secret sent in pieces over earlier turns (BUGS #58): those turns' pieces were
   * ordinary text then and are in the planner's history. The caller that keeps that history applies the scrub to it,
   * blocked turn or not, so later prompts no longer hold them.
   */
  scrub?: HistoryScrub;
}

const LEFTOVER_LONG_HEX = /(?:0[xX])?[0-9a-fA-F]{40,}/g;
const HANDLE_SHAPED = /\$(?=(?:addr|ens|amt|hash|contact|doc)_\d)/gi;
/** Typed text shaped like our pending-question placeholder. Only the sanitiser mints these (I1: placeholder <=> question). */
const PLACEHOLDER_SHAPED = /\[(PENDING_HEX32_\d+)\]/gi;

const sha256Hex = (s: string) => bytesToHex(sha256(utf8ToBytes(s)));
/** Words of a refusal in a clarification reply ("don't" splits into "don" and "t"). */
const NEGATIONS = ['no', 'not', 'don', 'dont', 'never', 'nope', 'cancel', 'stop', 'nein', 'nicht', 'non'];

/** A handle by what it stands for, not its id: the same value minted by another allocator has the same key. */
function valueKey(h: Handle): string {
  switch (h.kind) {
    case 'AMOUNT': return `amt:${h.decimal}|${(h.unit ?? '').toUpperCase()}`;
    case 'ADDRESS': return `addr:${h.value.toLowerCase()}`;
    case 'ENS': return `ens:${h.value.toLowerCase()}`;
    case 'CONTACT': return `contact:${h.contact_id}`;
    case 'TX_HASH': return `hash:${h.value.toLowerCase()}`;
    case 'DOC': return `doc:${h.doc_id}`;
  }
}

/**
 * One Sanitizer per conversation. It keeps two pieces of session state: the handle allocator (stable ids
 * across turns) and the BIP-39 cross-turn carry (a few trailing list words, cleared on any block).
 */
export class Sanitizer {
  readonly #ctx: SanitizerContext;
  readonly #allocator = new HandleAllocator();
  #carry = new Map<string, string[]>();
  /** Trailing partial hex run of the previous turn (a key may be sent in pieces). */
  #hexTail = '';
  /** Turns without hex the tail has been kept through. */
  #hexIdle = 0;
  /** The same for a base36 value sent in pieces (bug 45). */
  #b36Tail = '';
  #b36Idle = 0;
  /** Three-letter prefixes the last turns ended with (a prefix phrase sent in pieces, bug 45). */
  #threeCarry: ThreeLetterCarry = NO_THREE_LETTER_CARRY;
  /** The literal pieces earlier turns added to the hex tail and the BIP-39 carry, for the history scrub. */
  readonly #pieces = new CrossTurnPieces();

  constructor(ctx: SanitizerContext = {}) {
    this.#ctx = ctx;
  }

  /**
   * Read on every message, not at construction: the UI's address book can change while a conversation runs, and a
   * private key pasted after a contact is saved must still derive-and-match to that contact.
   */
  get #known(): Set<string> {
    const ctx = this.#ctx;
    return new Set([...(ctx.knownAddresses ?? []), ...(ctx.addressBook ?? []).map((c) => c.address)].map((a) => a.toLowerCase()));
  }

  /** Forget the cross-turn carry (e.g. when the conversation is closed). */
  reset(): void {
    this.#carry = new Map();
    this.#hexTail = '';
    this.#hexIdle = 0;
    this.#b36Tail = '';
    this.#b36Idle = 0;
    this.#threeCarry = NO_THREE_LETTER_CARRY;
    this.#pieces.reset();
  }

  /**
   * A fresh `$doc_n` for a document attached outside the message (an upload). Same allocator as the pasted blocks
   * in step 4, so an upload and a paste in this conversation never share a handle.
   */
  docHandle(): string {
    return this.#allocator.next('doc');
  }

  sanitize(input: SanitizeInput): SanitizeResult {
    // 0. Segments must describe exactly this message (a mismatch is a caller bug, never guessed around).
    if (input.segments && input.segments.map((s) => s.text).join('') !== input.text) {
      throw new Error('SanitizeInput.segments do not join to SanitizeInput.text');
    }
    // Adjacent pasted segments are one paste for our purposes (an address pasted in two events is still pasted).
    const pastedSpans: string[] = [];
    for (const [i, s] of (input.segments ?? []).entries()) {
      if (!s.pasted) continue;
      if (i > 0 && input.segments![i - 1]!.pasted) pastedSpans[pastedSpans.length - 1] += s.text;
      else pastedSpans.push(s.text);
    }

    // 1. Bound.
    const truncated = input.text.length > MAX_INPUT_CHARS;
    const raw = truncated ? input.text.slice(0, MAX_INPUT_CHARS) : input.text;

    // 2. Normalise the working copy, then neutralise anything shaped like one of our handle tokens: only the
    //    sanitiser may mint "$kind_n", otherwise typed or pasted text could forge a reference into the
    //    handle table (e.g. "$contact_1" pointing at a saved address from an earlier turn).
    const norm = normaliseWorkingCopy(raw);
    const flags = new Set<IntakeFlag>();
    let spoofed = 0;
    const work = norm.text
      .replace(HANDLE_SHAPED, (m) => {
        spoofed++;
        return m.slice(1);
      })
      .replace(PLACEHOLDER_SHAPED, (_m, inner: string) => {
        spoofed++;
        return inner;
      });
    if (spoofed) flags.add('HANDLE_TOKEN_NEUTRALISED');
    if (norm.removed.zeroWidth) flags.add('ZERO_WIDTH_REMOVED');
    if (norm.removed.overrides) flags.add('BIDI_REMOVED');
    if (norm.removed.tag) flags.add('TAG_CHARS_REMOVED');
    if (norm.removed.variationSelectors) flags.add('VARIATION_SELECTORS_REMOVED');

    // 3. Secrets.
    const prevCarry = this.#carry;
    const bip = detectBip39WithDecoded(work, this.#carry);
    const hexOpts = { knownAddresses: this.#known, confirmedRefs: input.confirmedTxHashRefs ?? new Set<string>() };
    const prevHexTail = this.#hexTail;
    const splitHex = detectSplitHex32(work, this.#hexTail, hexOpts, this.#hexIdle);
    this.#hexTail = splitHex.tail;
    this.#hexIdle = splitHex.idle;
    const splitB36 = detectSplitBase36(work, this.#b36Tail, hexOpts, this.#b36Idle);
    this.#b36Tail = splitB36.tail;
    this.#b36Idle = splitB36.idle;
    const splitThree = detectSplitThreeLetter(work, this.#threeCarry);
    this.#threeCarry = splitThree.carry;
    const findings: Finding[] = [
      ...detectRegistry(work, this.#ctx.registry),
      ...detectKeystore(work),
      ...detectExtendedKeys(work),
      ...detectBase58Keys(work, this.#known),
      ...detectHex32(work, hexOpts),
      ...splitHex.findings,
      ...splitB36.findings,
      ...splitThree.findings,
      ...detectEncoded(work),
      ...bip.findings,
    ];
    this.#carry = bip.carry;
    const scrub = this.#trackPieces(input.turn, work, prevHexTail, splitHex, prevCarry, bip);
    const audit: SanitizeAudit = {
      truncated,
      removed: norm.removed,
      findings: findings.map((f) => ('crossTurn' in f && f.crossTurn ? { kind: f.kind, action: f.action, crossTurn: true } : { kind: f.kind, action: f.action })),
      paste_signals: [],
    };

    const blocks = findings.filter((f): f is Extract<Finding, { action: 'BLOCK' }> => f.action === 'BLOCK');
    if (blocks.length > 0) {
      // The BIP-39 carry is kept (marked as a blocked tail by detectBip39): the rest of a phrase typed over
      // the next turns must still be redacted.
      if (blocks.some((b) => b.crossTurn)) flags.add('CROSS_TURN_SECRET');
      const kind = BLOCK_PRIORITY.find((k) => blocks.some((b) => b.kind === k)) as BlockKind;
      const intake = SanitizedIntake.parse({
        version: I1_VERSION,
        request_id: input.request_id,
        turn: input.turn,
        text: '',
        handles: [],
        blocked: { kind, count: blocks.length },
        pending_questions: [],
        flags: [...flags],
      });
      return { intake, quarantine: [], audit, ...(scrub ? { scrub } : {}) };
    }

    const reps: Replacement[] = [];
    const pending: PendingQuestion[] = [];
    const txHashes = new Set<string>();
    for (const f of findings) {
      if (f.kind === 'HEX32_HASH') txHashes.add(f.value);
      else if (f.kind === 'HEX32_PENDING') {
        // An earlier turn's piece may already be a handle (40 digits read as an address): the access layer drops it.
        if (f.crossTurn) flags.add('CROSS_TURN_SECRET');
        if (pending.some((p) => p.ref === f.ref)) {
          reps.push({ start: f.start, end: f.end, text: pending.find((p) => p.ref === f.ref)!.placeholder });
          continue;
        }
        const placeholder = `[PENDING_HEX32_${pending.length + 1}]`;
        pending.push({ kind: 'IS_THIS_A_TX_HASH', ref: f.ref, placeholder });
        reps.push({ start: f.start, end: f.end, text: placeholder });
        flags.add('HEX32_PENDING');
      } else if (f.kind === 'BIP39_PARTIAL') {
        // Redact line by line so the message keeps its line structure for the paste detector.
        let at = f.start;
        for (const line of work.slice(f.start, f.end).split(/\n/)) {
          if (line.trim()) reps.push({ start: at, end: at + line.length, text: '[REDACTED:bip39-partial]' });
          at += line.length + 1;
        }
        flags.add('PARTIAL_SEED_REDACTED');
        if (f.crossTurn) flags.add('CROSS_TURN_SECRET');
      } else if (f.kind === 'HEX_PARTIAL') {
        reps.push({ start: f.start, end: f.end, text: '[REDACTED:hex]' });
      } else if (f.kind === 'XPUB') {
        reps.push({ start: f.start, end: f.end, text: '[REDACTED:xpub]' });
        flags.add('XPUB_REDACTED');
      } else if (f.kind === 'BASE58_KEY') {
        reps.push({ start: f.start, end: f.end, text: '[REDACTED:base58]' });
      }
    }
    const redacted = applyReplacements(work, reps);

    // 4. Paste quarantine.
    const quarantine: QuarantinedDoc[] = [];
    const docHandles: Handle[] = [];
    const quarantineBlob = (blob: { text: string; signals: PasteSignal[] }) => {
      const handle_id = this.#allocator.next('doc');
      const digest = sha256Hex(blob.text);
      const doc_id = `doc-${digest.slice(0, 12)}`;
      quarantine.push({ handle_id, doc_id, sha256: digest, origin: 'PASTED', text: blob.text, signals: blob.signals });
      docHandles.push({ id: handle_id, kind: 'DOC', doc_id, sha256: digest, origin: 'PASTED', label: 'UNTRUSTED_EXTERNAL' });
      return handle_id;
    };
    // 4a. A pasted segment that looks pasted on its own (an email between typed words) becomes its own $doc in
    //     place, so the typed words around it stay the user's. It is found by its normalised text, redacted like
    //     the message when redaction changed it; if it still cannot be found, the whole-message heuristics below
    //     are the fallback (every segment signal is also a whole-message signal), only less precisely.
    let beforeSplit = redacted;
    let unlocated = false;
    // A pasted span that is not moved into a $doc stays in the user's words: the planner reads it as theirs (R9).
    let pastedInline = false;
    for (const span of pastedSpans) {
      const seg = normaliseWorkingCopy(span).text.replace(HANDLE_SHAPED, (m) => m.slice(1)).replace(PLACEHOLDER_SHAPED, '$1').trim();
      if (!seg) continue;
      const signals = pasteSignals(seg);
      if (!signals.length) {
        pastedInline = true;
        continue;
      }
      let text = seg;
      let at = beforeSplit.indexOf(seg);
      if (at < 0) {
        // Redaction changed the segment (a 32-byte value became [PENDING_HEX32_1]): redact it the same way and look
        // for that. Only when every replacement lies wholly inside it; the doc keeps the redacted text.
        const p = work.indexOf(seg);
        const inside = p < 0 ? [] : reps.filter((r) => r.end > p && r.start < p + seg.length);
        if (p >= 0 && inside.every((r) => r.start >= p && r.end <= p + seg.length)) {
          text = applyReplacements(seg, inside.map((r) => ({ ...r, start: r.start - p, end: r.end - p })));
          at = beforeSplit.indexOf(text);
        }
      }
      if (at < 0) {
        unlocated = true;
        pastedInline = true;
        continue;
      }
      beforeSplit = `${beforeSplit.slice(0, at)}${quarantineBlob({ text, signals })}${beforeSplit.slice(at + text.length)}`;
    }
    // 4b. The whole-message heuristics: the only defence when there are no paste events. With paste events the
    //     UI says what was typed, and typed text (a 6-line instruction list) is never quarantined (audit SEC-02),
    //     unless a pasted segment that looks pasted could not be located after redaction.
    const split = input.segments && !unlocated ? { own: beforeSplit, blobs: [] } : splitPasted(beforeSplit, quarantineBlob);
    if (quarantine.length > 0) flags.add('PASTE_QUARANTINED');
    audit.paste_signals = [...new Set(quarantine.flatMap((q) => q.signals))];

    // 6 (computed on the user's own words before handles replace them).
    for (const f of valueFlags(split.own)) flags.add(f);

    // 5. Handles.
    const ext = extractHandles(split.own, {
      allocator: this.#allocator,
      addressBook: this.#ctx.addressBook ?? [],
      txHashes,
      // 5a. Pasted marking by value (v2.1 M3): addresses and ENS names that occur in a pasted segment, or that
      //     touch pasted text across segment boundaries (a pasted address edited in the composer stays pasted).
      pasted: new Set([...pastedSpans.flatMap((span) => [...pastedValues(span)]), ...pastedValuesAcross(input.segments ?? [])]),
      pastedText: pastedSpans.map((span) => normaliseWorkingCopy(span).text),
      ...(this.#ctx.numberLocale ? { locale: this.#ctx.numberLocale } : {}),
      // A near-miss name is suggested only when the user typed every word: never with pasted text in the message, and
      // never when the whole-message heuristics set anything aside as pasted.
      suggestContacts: pastedSpans.length === 0 && quarantine.length === 0 && split.blobs.length === 0,
    });
    for (const f of ext.flags) flags.add(f);
    // GAP-01: an early warning for address poisoning in chat. R15 at the resolver stays authoritative and names the match.
    const known = [...(this.#ctx.addressBook ?? []), ...(this.#ctx.knownAddresses ?? []).map((address) => ({ address }))];
    if (ext.handles.some((h) => h.kind === 'ADDRESS' && findLookalike(h.value, known))) flags.add('LOOKALIKE_OF_KNOWN');
    // Long hex that no rule claimed (e.g. glued to a word) must not reach the planner as raw text.
    const text = ext.text.replace(LEFTOVER_LONG_HEX, '[UNPARSED_HEX]').trim();

    const handles = [...ext.handles, ...docHandles].sort((a, b) => text.indexOf(a.id) - text.indexOf(b.id));
    // A 32-byte value inside text that was then quarantined as a pasted $doc left the user's words: never ask the user
    // about it (E3: a pasted keystore JSON asked "is this a transaction hash?" about the private key; a "yes" would have
    // made the key a $hash for RPC lookups). The value stays redacted to its placeholder inside the quarantined doc.
    const livePending = pending.filter((p) => text.includes(p.placeholder));
    if (livePending.length === 0) flags.delete('HEX32_PENDING');
    const replyFrom = input.answerFrom;
    const replySegments = input.segments && replyFrom !== undefined && replyFrom > 0 && replyFrom < input.segments.length ? input.segments.slice(replyFrom) : undefined;
    const answer = replySegments
      ? this.#answerFacts(replySegments.map((s) => s.text).join(''), replySegments.filter((s) => !s.pasted).map((s) => s.text).join(' '), handles)
      : undefined;
    const intake = SanitizedIntake.parse({
      version: I1_VERSION,
      request_id: input.request_id,
      turn: input.turn,
      text,
      handles,
      pending_questions: livePending,
      flags: [...flags],
      ...(answer ? { answer } : {}),
      ...(pastedInline ? { pasted_inline: true as const } : {}),
    });
    return { intake, quarantine, audit, ...(scrub ? { scrub } : {}) };
  }

  /**
   * The scrub for earlier turns when this turn's cross-turn detectors found a secret in pieces, then the pieces this
   * turn adds to each carry. A hex finding with a tail from earlier turns (the key completed, or the pieces reached
   * the partial-hex limit) or a BIP-39 finding that reaches into carried words scrubs that carry's recorded pieces.
   */
  #trackPieces(
    turn: number,
    work: string,
    prevHexTail: string,
    splitHex: ReturnType<typeof detectSplitHex32>,
    prevCarry: ReadonlyMap<string, readonly string[]>,
    bip: { findings: readonly Finding[]; carry: ReadonlyMap<string, readonly string[]> },
  ): HistoryScrub | undefined {
    const kinds = new Set<'hex' | 'word'>();
    if (prevHexTail !== '' && splitHex.findings.length > 0) kinds.add('hex');
    if (bip.findings.some((f) => 'crossTurn' in f && f.crossTurn)) kinds.add('word');
    const scrub = this.#pieces.take(kinds, turn);
    // Hex: the pieces of the tail now kept. A tail that completed, started over or ran idle out forgets the older ones.
    if (splitHex.tail === '' || splitHex.continues === false) this.#pieces.clear('hex');
    if (splitHex.tail !== '' && splitHex.pieces) this.#pieces.add('hex', turn, splitHex.pieces.map((p) => work.slice(p.start, p.end)));
    // Words: this turn's tokens that are now carried. A carry with none of the previous carry's words started over.
    const words = (c: ReadonlyMap<string, readonly string[]>) => new Set([...c].filter(([k]) => !k.startsWith('#')).flatMap(([, w]) => w));
    const now = words(bip.carry);
    const before = words(prevCarry);
    if (now.size === 0 || ![...before].some((w) => now.has(w))) this.#pieces.clear('word');
    if (now.size > 0) this.#pieces.add('word', turn, tokenize(work).map((t) => t.text).filter((t) => now.has(t)));
    return scrub;
  }

  /**
   * What the reply alone says: the same normalisation, value flags and handle extraction as the whole message, run on
   * the reply with a throwaway allocator (the conversation's handle ids and the secret carry are not touched; the
   * whole message was already scanned for secrets). Its handles are matched to the message's by value. `typed` is the
   * part of the reply the user typed: only it can give an allowlisted spender back (R5), since a pasted instruction can
   * carry its own "answer".
   */
  #answerFacts(reply: string, typed: string, handles: readonly Handle[]): { handles: string[]; flags: IntakeFlag[]; spender?: string } {
    const norm = normaliseWorkingCopy(reply.slice(0, MAX_INPUT_CHARS));
    const own = norm.text.replace(HANDLE_SHAPED, (m) => m.slice(1)).replace(PLACEHOLDER_SHAPED, (_m, inner: string) => inner);
    const flags = new Set<IntakeFlag>(valueFlags(own));
    if (norm.removed.overrides) flags.add('BIDI_REMOVED');
    const ext = extractHandles(own, {
      allocator: new HandleAllocator(),
      addressBook: this.#ctx.addressBook ?? [],
      txHashes: new Set(),
      ...(this.#ctx.numberLocale ? { locale: this.#ctx.numberLocale } : {}),
    });
    for (const f of ext.flags) flags.add(f);
    const given = new Set(ext.handles.map(valueKey));
    // An allowlisted spender given back in the typed words, by its name or its address. Names are whole words, compared
    // exactly (case aside): "Permit 2" or "Perrnit2" names nothing. A refusal ("no", "not Permit2", "don't approve
    // Permit2") names nothing.
    const typedText = normaliseWorkingCopy(typed.slice(0, MAX_INPUT_CHARS)).text.toLowerCase();
    const words = new Set(typedText.match(/[\p{L}\p{N}]+/gu) ?? []);
    const refused = NEGATIONS.some((w) => words.has(w));
    const typedAddrs = new Set(typedText.match(/(?<![0-9a-z])0x[0-9a-f]{40}(?![0-9a-z])/g) ?? []);
    const named = new Set(refused ? [] : Object.entries(this.#ctx.allowlistedSpenders ?? {})
      .filter(([name, a]) => words.has(name.toLowerCase()) || typedAddrs.has(a.toLowerCase()))
      .map(([, a]) => getAddress(a)));
    // Bug 50: a spender the user typed which is not on the allowlist had a question with no answer that went ahead (a
    // block in disguise). A typed reply that gives the full address back is the answer; a pasted one cannot supply it,
    // because only the reply's typed segments are read here.
    if (!refused && named.size === 0) {
      for (const h of handles) {
        if (h.kind === 'ADDRESS' && typedAddrs.has(h.value.toLowerCase())) named.add(getAddress(h.value));
      }
    }
    return { handles: handles.filter((h) => given.has(valueKey(h))).map((h) => h.id), flags: [...flags], ...(named.size === 1 ? { spender: [...named][0]! } : {}) };
  }
}
