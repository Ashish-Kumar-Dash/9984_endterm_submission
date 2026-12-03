/**
 * Document routes for the local API (§5.2b). Owner: H2.
 *
 *   /api/documents/upload  { name, data: base64 }  → stored, encrypted, in the audit log's database
 *   /api/documents/list    {}                      → name, type, size, date added
 *   /api/documents/delete  { id }                  → the entry and its bytes are removed
 *
 * The browser checks the extension and the size first, for a quick answer; neither is trusted here. The body is capped
 * before it is read (`uploadBodyLimit`), the decoded bytes are capped at 5 MB, and the type is sniffed from the bytes
 * (`sniffType`), never taken from the file name: binaries are refused whatever they are called, and an image is kept only
 * when it holds a readable QR code (its text is all [1b] reads from it).
 *
 * An upload is also run once through the full normaliser, so a document holding a secret (a seed phrase, a private
 * key) is refused instead of stored, and an unreadable one is refused instead of failing later. Passing that check
 * does not make the document trusted: every use normalises the stored bytes again as an UPLOAD (documents.ts in
 * @acl/orchestrator).
 */
import { DEFAULT_LIMITS, normaliseDocument, sniffType } from '@acl/docnorm';
import type { Attachment, DocumentStore, StoredDocument } from '@acl/orchestrator';
import type { RedactOptions } from '@acl/sanitizer';
import { z } from 'zod';

/**
 * 5 MB: far more than a text invoice or statement needs, and it keeps the upload body (base64) near 7 MB. Must stay at
 * or under the normaliser's own cap, or a stored document could not be read back.
 */
export const MAX_DOC_BYTES = Math.min(5 * 1024 * 1024, DEFAULT_LIMITS.maxBytes);
/** Most stored documents one request may carry. */
export const MAX_ATTACHMENTS = 3;
export const UPLOAD_PATH = '/api/documents/upload';
/** Base64 of the largest document, plus room for the JSON and the name. */
export const UPLOAD_BODY_LIMIT = Math.ceil(MAX_DOC_BYTES / 3) * 4 + 4096;

/** For `startApiServer`'s `maxBodyBytes`: only the upload route gets more than the 1 MiB default. */
export const uploadBodyLimit = (path: string): number | undefined => (path === UPLOAD_PATH ? UPLOAD_BODY_LIMIT : undefined);

const Upload = z.strictObject({ name: z.string().min(1).max(1000), data: z.base64().max(UPLOAD_BODY_LIMIT) });
const ById = z.strictObject({ id: z.uuid() });

type Reply = { status: number; body: unknown };

/** What the page sees of a stored document: no hash, no bytes. */
const listed = (d: StoredDocument) => ({ id: d.id, name: d.name, type: d.type, size: d.size, added_at: d.added_at });

function parse<T>(schema: z.ZodType<T>, body: string): T | null {
  try {
    const r = schema.safeParse(JSON.parse(body));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export interface DocumentRouteOptions {
  /** For the upload check: the same secret scan [1b] runs on every use. */
  secrets?: () => RedactOptions;
  /** Default true. False parses in this process, for tests only. */
  sandbox?: boolean;
}

/**
 * The document routes. Returns null for any other path, so the server's own handler carries on. `storeOf` is read on
 * every call: the server reopens its audit log (same file, same key) when the transcripts setting changes.
 */
export function documentRoutes(storeOf: () => DocumentStore, opts: DocumentRouteOptions = {}) {
  return async (path: string, body: string): Promise<Reply | null> => {
    const store = storeOf();
    if (path === UPLOAD_PATH) {
      const input = parse(Upload, body);
      if (!input) return { status: 400, body: { error: 'bad_request' } };
      const bytes = new Uint8Array(Buffer.from(input.data, 'base64'));
      if (bytes.length === 0) return { status: 400, body: { error: 'empty' } };
      if (bytes.length > MAX_DOC_BYTES) return { status: 413, body: { error: 'too_large', max_bytes: MAX_DOC_BYTES } };
      const type = sniffType(bytes);
      if (type === 'binary') return { status: 415, body: { error: 'unsupported_type', detected: type } };
      const doc = await normaliseDocument(bytes, { origin: 'UPLOAD', ...(opts.sandbox === false ? { sandbox: false } : {}), ...(opts.secrets ? { secrets: opts.secrets() } : {}) });
      if (doc.blocked) return { status: 422, body: { error: 'contains_secret', kind: doc.blocked.kind } };
      if (type === 'image' && doc.doc_flags.includes('UNSUPPORTED_TYPE')) return { status: 422, body: { error: 'no_qr_code' } };
      if (doc.doc_flags.includes('PARSE_ERROR') || doc.doc_flags.includes('UNSUPPORTED_TYPE')) return { status: 422, body: { error: 'unreadable' } };
      return { status: 200, body: { document: listed(store.add({ name: input.name, type, bytes })) } };
    }
    if (path === '/api/documents/list') return { status: 200, body: { documents: store.list().map(listed) } };
    if (path === '/api/documents/delete') {
      const input = parse(ById, body);
      if (!input) return { status: 400, body: { error: 'bad_request' } };
      return store.delete(input.id) ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'not_found' } };
    }
    return null;
  };
}

/** The stored bytes for the ids a request names, or null if any id is unknown. Duplicates count once. */
export function attachmentsFor(store: DocumentStore, ids: readonly string[]): Attachment[] | null {
  const out: Attachment[] = [];
  for (const id of new Set(ids)) {
    const found = store.get(id);
    if (!found) return null;
    out.push({ sha256: found.doc.sha256, bytes: found.bytes });
  }
  return out;
}
