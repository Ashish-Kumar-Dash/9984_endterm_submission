import type { DocFlag, DocType } from '@acl/interfaces';

/** A piece of text as an extractor saw it, before ids, Unicode normalisation and secret scanning. */
export interface RawBlock {
  text: string;
  page?: number;
  /** Empty = visible. Otherwise why the text would not be seen by a person looking at the document. */
  reasons: string[];
}

export interface Extracted {
  type: DocType;
  blocks: RawBlock[];
  flags: DocFlag[];
}

export interface ExtractLimits {
  maxPages: number;
}

/** Sniff the type from the bytes. File names and declared MIME types are never trusted. */
const MAGIC: ReadonlyArray<readonly [string, readonly number[], number?]> = [
  ['png', [0x89, 0x50, 0x4e, 0x47]],
  ['jpeg', [0xff, 0xd8, 0xff]],
  ['gif', [0x47, 0x49, 0x46, 0x38]],
  ['webp', [0x57, 0x45, 0x42, 0x50], 8],
];
const startsWithBytes = (bytes: Uint8Array, sig: readonly number[], offset = 0) =>
  sig.every((b, i) => bytes[offset + i] === b);

export function sniffType(bytes: Uint8Array): DocType | 'image' | 'binary' {
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf'; // "%PDF-"
  if (MAGIC.some(([, sig, off]) => startsWithBytes(bytes, sig, off))) return 'image';
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return 'binary';
  }
  if (/[\u0000-\u0008\u000E-\u001F]/.test(text.slice(0, 4096))) return 'binary';
  if (HTML_MARKUP.test(text)) return 'html';
  return 'text';
}

/**
 * Markup anywhere in the text makes it HTML. Fail closed: read as text, `<span style="display:none">` would be
 * visible to the reader but not to the user. Only real element names count, so `<billing@acme.example>` or
 * "a < b" stay text.
 */
const HTML_TAGS =
  'html|head|body|title|meta|link|base|style|script|noscript|template|div|span|p|br|hr|h[1-6]|a|b|i|u|s|em|strong|small|big|' +
  'font|center|mark|del|ins|sub|sup|q|cite|abbr|code|pre|blockquote|address|section|article|header|footer|main|nav|aside|' +
  'figure|figcaption|details|summary|table|caption|colgroup|col|thead|tbody|tfoot|tr|td|th|ul|ol|li|dl|dt|dd|img|picture|' +
  'source|svg|math|canvas|video|audio|iframe|object|embed|form|label|input|button|select|option|textarea';
const HTML_MARKUP = new RegExp(`<!doctype\\s+html|<!--|</?(?:${HTML_TAGS})(?=[\\s/>])`, 'i');
