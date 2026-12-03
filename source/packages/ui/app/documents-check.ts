/**
 * The browser's own checks on a file before it is uploaded. They only give a quick answer; the server repeats them
 * (src/documents.ts) and decides the type from the bytes, never from the name.
 */

/** The formats [1b] reads. PNG/JPEG only for the QR code in them; other images and binaries are refused. */
export const ACCEPT = ['.pdf', '.html', '.htm', '.txt', '.md', '.csv', '.png', '.jpg', '.jpeg'] as const;
/** Same limit as the server's (src/documents.ts, checked by test/documents.test.ts). */
export const MAX_DOC_BYTES = 5 * 1024 * 1024;
export const MAX_DOC_LABEL = `${MAX_DOC_BYTES / 1024 / 1024} MB`;

/** Why a file cannot be attached, before anything is sent; null when it may be. */
export function precheck(file: { name: string; size: number }): string | null {
  const ext = file.name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  if (!ext || !(ACCEPT as readonly string[]).includes(ext)) return `${file.name}: only PDF, HTML, text, Markdown, CSV or QR code images (PNG, JPEG) can be attached.`;
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > MAX_DOC_BYTES) return `${file.name} is over the ${MAX_DOC_LABEL} limit.`;
  return null;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
