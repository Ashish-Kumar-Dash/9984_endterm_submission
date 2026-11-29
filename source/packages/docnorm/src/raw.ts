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

/**
 * Markup anywhere in the text makes it HTML. Fail closed: read as text, `<tt style="display:none">` would be
 * visible to the reader but not to the user. Any element-shaped tag counts (no allowlist: browsers style unknown
 * and custom elements too); `<billing@acme.example>` or "a < b" stay text.
 */
const HTML_MARKUP = /<!doctype\s+html|<!--|<\/?[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?=[\s/>])/i;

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
