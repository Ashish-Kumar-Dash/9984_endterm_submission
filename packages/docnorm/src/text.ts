import type { Extracted } from './raw.ts';

/** Plain or pasted text: one visible block per non-empty line. */
export function extractText(text: string): Extracted {
  const blocks = text
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => ({ text: line, reasons: [] }));
  return { type: 'text', blocks, flags: [] };
}
