import { extractHtml } from './html.ts';
import { extractPdf } from './pdf.ts';
import { extractQr } from './qr.ts';
import { sniffType, type ExtractLimits, type Extracted } from './raw.ts';
import { extractText } from './text.ts';

export type ExtractOutcome = Extracted | { unsupported: 'image' | 'binary' };

/** Dispatch on the sniffed type. Runs inside the sandbox child (or in-process for tests). */
export async function extract(bytes: Uint8Array, limits: ExtractLimits): Promise<ExtractOutcome> {
  const type = sniffType(bytes);
  if (type === 'image') return extractQr(bytes) ?? { unsupported: 'image' };
  if (type === 'binary') return { unsupported: type };
  if (type === 'pdf') return extractPdf(bytes, limits);
  const text = new TextDecoder('utf-8').decode(bytes);
  return type === 'html' ? extractHtml(text) : extractText(text);
}
