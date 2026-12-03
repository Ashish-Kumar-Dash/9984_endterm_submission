/**
 * Client for the document routes (src/documents.ts). The checks here only give a quick answer in the browser; the
 * server repeats them and decides the type from the bytes, never from the name.
 */
import { ApiError } from './api.ts';
import { MAX_DOC_LABEL } from './documents-check.ts';

export { ACCEPT, MAX_DOC_BYTES, formatSize, precheck } from './documents-check.ts';

export interface StoredDoc {
  id: string;
  name: string;
  type: 'pdf' | 'html' | 'text' | 'image';
  size: number;
  added_at: string;
}

/** A refusal from the server, in words. */
export function uploadError(name: string, e: unknown): string {
  const code = e instanceof DocApiError ? e.code : null;
  switch (code) {
    case 'too_large': return `${name} is over the ${MAX_DOC_LABEL} limit.`;
    case 'unsupported_type': return `${name} is not a PDF, HTML, text file or QR code image (checked from its contents, not its name).`;
    case 'contains_secret': return `${name} contains what looks like a secret (a seed phrase or private key), so it was not stored.`;
    case 'no_qr_code': return `${name} is an image without a readable QR code. Only PNG or JPEG QR codes can be read; paste any other details as text.`;
    case 'unreadable': return `${name} could not be read.`;
  }
  return `${name} could not be uploaded. Is the local server running?`;
}

export class DocApiError extends ApiError {
  readonly code: string | null;
  constructor(status: number, code: string | null) {
    super(status);
    this.code = code;
  }
}

const toBase64 = async (file: Blob): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/**
 * Thumbnails of the images uploaded in this tab, by document id: the browser's own copy of the file, never fetched back
 * from the server. Memory only, so after a reload an image chip shows its plain card again.
 */
const previews = new Map<string, string>();
export const previewOf = (id: string): string | undefined => previews.get(id);

export function documentsApi(token: string) {
  const post = async <T>(path: string, body: unknown, timeoutMs = 15_000): Promise<T> => {
    const res = await fetch(`/api/documents/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ef-token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new DocApiError(res.status, err?.error ?? null);
    }
    return (await res.json()) as T;
  };
  return {
    // A large PDF is also parsed once on the server (secret check), so it gets longer than the other calls.
    upload: async (file: File) => {
      const doc = (await post<{ document: StoredDoc }>('upload', { name: file.name, data: await toBase64(file) }, 60_000)).document;
      if (doc.type === 'image' && !previews.has(doc.id)) previews.set(doc.id, URL.createObjectURL(file));
      return doc;
    },
    list: async () => (await post<{ documents: StoredDoc[] }>('list', {})).documents,
    remove: async (id: string) => {
      const r = await post<{ ok: true }>('delete', { id });
      const url = previews.get(id);
      if (url) URL.revokeObjectURL(url);
      previews.delete(id);
      return r;
    },
  };
}

export type DocumentsApi = ReturnType<typeof documentsApi>;
