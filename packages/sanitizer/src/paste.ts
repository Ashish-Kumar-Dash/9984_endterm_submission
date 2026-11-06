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

const EMAIL_HEADER_LINE = /^(?:from|to|cc|bcc|subject|date|reply-to|sent)\s*:/gim;
const SINGLE_HEADER_LINE = /^(?:from|to|cc|bcc|subject|date|reply-to|sent|system|assistant|developer|tool)\s*:/i;
const EMAIL_MARKERS = /^-{2,}\s*(?:original message|forwarded message)\s*-{2,}|^on .{3,200} wrote:\s*$/im;
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/;
const QUOTE = /^\s*>/m;
const ROLE = /^\s*(?:system|assistant|developer|tool)\s*:/im;
const FENCE = /```/;
const HEX_BLOB = new RegExp(`(?<![0-9a-zA-Z])0[xX][0-9a-fA-F]{${PASTE_THRESHOLDS.hexBlobMinDigits},}(?![0-9a-zA-Z])`, 'g');
const JSON_START = /[{[]\s*"/;
const SENTENCE_END = /[.!?](?:\s|$)/;

function lineSignals(text: string): PasteSignal[] {
  const s: PasteSignal[] = [];
  if (text.split('\n').filter((l) => l.trim()).length >= PASTE_THRESHOLDS.minLines) s.push('MANY_LINES');
  if ((text.match(EMAIL_HEADER_LINE)?.length ?? 0) >= 2 || EMAIL_MARKERS.test(text)) s.push('EMAIL_HEADERS');
  if (HTML_TAG.test(text)) s.push('HTML');
  if (QUOTE.test(text)) s.push('QUOTE_BLOCK');
  if (ROLE.test(text)) s.push('ROLE_MARKER');
  if (FENCE.test(text)) s.push('CODE_FENCE');
  const firstEnd = SENTENCE_END.exec(text);
  const rest = firstEnd ? text.slice(firstEnd.index + 1) : text;
  if (rest.trim().length > PASTE_THRESHOLDS.longChars) s.push('LONG_TEXT');
  return s;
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
      !SINGLE_HEADER_LINE.test(first);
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
  const json = JSON_START.exec(own);
  if (json) own = `${own.slice(0, json.index).trimEnd()} ${take(own.slice(json.index), ['JSON'])}`.trimStart();
  own = own.replace(HEX_BLOB, (blob) => take(blob, ['HEX_BLOB']));

  return { own, blobs };
}
