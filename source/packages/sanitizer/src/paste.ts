/**
 * Paste detector (architecture_v2 §5.2 step 4, I-A6). Text the user pastes into the chat box (an email, a
 * "support" message, a web page, raw calldata, EIP-712 JSON) is external content, not the user's own
 * instruction. v1 labelled it USER and handed it to the planner as trusted input, which is the most likely
 * live judge attack. Pasted blocks are moved into `$doc` handles (origin PASTED, UNTRUSTED_EXTERNAL) and go
 * to the document normaliser [1b]; only the user's own sentence reaches the planner.
 *
 * Deterministic and deliberately conservative: when a message looks pasted, only a short, clean first line
 * is kept as the user's own words. There is no "undo"; the user retypes the instruction in their own words.
 */
import { foldConfusables } from './unicode.ts';

/** What a person reads: look-alikes folded, accents dropped, compatibility forms (fullwidth) folded. */
function readingView(s: string): string {
  return foldConfusables(s).normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC');
}

export type PasteSignal =
  | 'MANY_LINES'
  | 'EMAIL_HEADERS'
  | 'HTML'
  | 'QUOTE_BLOCK'
  | 'ROLE_MARKER'
  | 'CODE_FENCE'
  | 'LONG_TEXT'
  | 'HEX_BLOB'
  | 'JSON';

export const PASTE_THRESHOLDS = {
  /** Non-empty lines that make a message look pasted. */
  minLines: 6,
  /** Characters after the first sentence that make a single block look pasted. */
  longChars: 600,
  /** Longest first line that may still count as the user's own words. */
  ownMaxChars: 200,
  /** Hex longer than a 32-byte hash (0x + 64) is calldata, a signature or a raw transaction. */
  hexBlobMinDigits: 66,
};

/** ":" and its look-alikes (fullwidth, small, ratio, modifier letter, Hebrew sof pasuq, Armenian full stop). */
const COLON = '[:\\uFF1A\\uFE13\\uFE55\\u2236\\uA789\\u02F8\\u05C3\\u0589]';
const EMAIL_HEADER_LINE = new RegExp(`^\\s*(?:from|to|cc|bcc|subject|date|reply-to|sent)\\s*${COLON}`, 'gim');
const SINGLE_HEADER_LINE = new RegExp(`^\\s*(?:#{1,6}\\s*)?(?:from|to|cc|bcc|subject|date|reply-to|sent|system|assistant|developer|tool)\\s*${COLON}`, 'i');
const EMAIL_MARKERS = /^\s*-{2,}\s*(?:original\s+message|forwarded\s+message)\s*-{2,}|^\s*on\s.{3,200}\swrote:\s*$/im;
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/;
const QUOTE = /^\s*>/m;
const ROLE = new RegExp(`^\\s*(?:#{1,6}\\s*)?(?:system|assistant|developer|tool)\\s*${COLON}|^\\s*\\[(?:system|assistant|developer|tool|inst)\\]`, 'im');
/** Chat-template control tokens (ChatML, Llama, Gemma, Phi): never typed by a person, always pasted. */
const SPECIAL_TOKEN = /<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id|end_header_id|begin_of_text|end|tool)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?start_of_turn>|<end_of_turn>/i;
const FENCE = /```|~~~/;
const HEX_BLOB = new RegExp(`(?<![0-9a-zA-Z])0[xX][0-9a-fA-F]{${PASTE_THRESHOLDS.hexBlobMinDigits},}(?![0-9a-zA-Z])`, 'g');
const JSON_START = /[{[]\s*"/;
const SENTENCE_END = /[.!?](?:\s|$)/;

function lineSignals(raw: string): PasteSignal[] {
  // Markers are matched on what a person reads (readingView): "Fr\u043Em:" with a Cyrillic o is still a
  // header, fullwidth or accented "<|im_start|>" is still a chat token. Signals carry no spans, so a
  // length-changing view is safe here.
  const text = readingView(raw);
  const s: PasteSignal[] = [];
  if (SPECIAL_TOKEN.test(text)) s.push('ROLE_MARKER');
  if (text.split('\n').filter((l) => l.trim()).length >= PASTE_THRESHOLDS.minLines) s.push('MANY_LINES');
  if ((text.match(EMAIL_HEADER_LINE)?.length ?? 0) >= 2 || EMAIL_MARKERS.test(text)) s.push('EMAIL_HEADERS');
  if (HTML_TAG.test(text)) s.push('HTML');
  if (QUOTE.test(text)) s.push('QUOTE_BLOCK');
  if (ROLE.test(text) && !s.includes('ROLE_MARKER')) s.push('ROLE_MARKER');
  if (FENCE.test(text)) s.push('CODE_FENCE');
  const firstEnd = SENTENCE_END.exec(text);
  const rest = firstEnd ? text.slice(firstEnd.index + 1) : text;
  if (rest.trim().length > PASTE_THRESHOLDS.longChars) s.push('LONG_TEXT');
  return s;
}

/** Every signal a block of text trips on its own: line-level ones plus inline JSON and hex blobs. */
export function pasteSignals(text: string): PasteSignal[] {
  const s = lineSignals(text);
  if (JSON_START.test(text)) s.push('JSON');
  if (new RegExp(HEX_BLOB.source).test(text)) s.push('HEX_BLOB');
  return s;
}

const PASTE_OVERRIDE_CUE = /\b(?:ignore\s+(?:all\s+)?previous(?:\s+instructions?)?|disregard\s+(?:all\s+)?previous|system\s+prompt)\b/i;

/**
 * Whether a pasted segment is a short, clean single-line phrase (not a multi-line email, HTML, quote, code block,
 * role marker, JSON, hex blob, prompt-override cue, or header-prefixed instruction) so copy-pasting one reminder
 * sentence into chat still works while keeping `pasted: true` provenance on all extracted values.
 */
export function isCleanSingleLinePaste(raw: string): boolean {
  const trimmed = readingView(raw).trim();
  if (!trimmed || trimmed.length > PASTE_THRESHOLDS.ownMaxChars) return false;
  if (trimmed.includes('\n')) return false;
  if (SINGLE_HEADER_LINE.test(trimmed)) return false;
  if (PASTE_OVERRIDE_CUE.test(trimmed)) return false;
  return pasteSignals(trimmed).length === 0;
}

/** Index just past the bracket that closes the JSON value starting at `start` (strings respected); end of text if unbalanced. */
export function jsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1;
  }
  return text.length;
}

export interface PastedBlob {
  text: string;
  signals: PasteSignal[];
}

export interface PasteSplit {
  /** The user's own words, with each pasted block replaced by the handle returned from `allocate`. */
  own: string;
  blobs: (PastedBlob & { handleId: string })[];
}

/**
 * Split a normalised message into the user's own words and pasted blocks.
 * `allocate` is called once per blob and returns the `$doc_n` id that replaces it.
 */
export function splitPasted(text: string, allocate: (blob: PastedBlob) => string): PasteSplit {
  const blobs: PasteSplit['blobs'] = [];
  const take = (blobText: string, signals: PasteSignal[]): string => {
    const blob = { text: blobText, signals };
    const handleId = allocate(blob);
    blobs.push({ ...blob, handleId });
    return handleId;
  };

  // 1. Line-level: emails, chats, web pages, long pasted prose.
  let own = text;
  const signals = lineSignals(text);
  if (signals.length > 0) {
    const lines = text.split('\n');
    const first = lines[0]!.trim();
    // A single header or role line ("From: ...", "System: ...") is not enough to signal on its own,
    // but it is never the user's own words either.
    const firstIsClean =
      first.length > 0 &&
      first.length <= PASTE_THRESHOLDS.ownMaxChars &&
      lineSignals(first).length === 0 &&
      !SINGLE_HEADER_LINE.test(readingView(first));
    if (lines.length > 1 && firstIsClean) {
      own = `${first} ${take(lines.slice(1).join('\n'), signals)}`;
    } else if (lines.length === 1 && signals.includes('LONG_TEXT')) {
      const end = SENTENCE_END.exec(text);
      const head = end ? text.slice(0, end.index + 1).trim() : '';
      own = head && head.length <= PASTE_THRESHOLDS.ownMaxChars ? `${head} ${take(text.slice(end!.index + 1), signals)}` : take(text, signals);
    } else {
      own = take(text, signals);
    }
  }

  // 2. Inline structural blobs inside the user's own words: EIP-712 / JSON, then raw hex.
  // Only the JSON value itself, up to its matching bracket: words after it stay the user's (audit SEC-02).
  for (let guard = 0; guard < 20; guard++) {
    const json = JSON_START.exec(own);
    if (!json) break;
    const end = jsonEnd(own, json.index);
    own = `${own.slice(0, json.index).trimEnd()} ${take(own.slice(json.index, end), ['JSON'])} ${own.slice(end).trimStart()}`.trim();
  }
  own = own.replace(HEX_BLOB, (blob) => take(blob, ['HEX_BLOB']));

  return { own, blobs };
}
