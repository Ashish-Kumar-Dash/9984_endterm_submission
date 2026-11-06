/** Jaro-Winkler similarity in [0, 1]. Used for vendor-name vs address-book matching (P5). */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array<boolean>(a.length).fill(false);
  const bm = new Array<boolean>(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (bm[j] || a[i] !== b[j]) continue;
      am[i] = bm[j] = true;
      matches++;
      break;
    }
  }
  if (!matches) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (matches / a.length + matches / b.length + (matches - t / 2) / matches) / 3;
  let prefix = 0;
  while (prefix < 4 && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

export const normaliseName = (s: string) =>
  s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Best similarity between a contact label and any same-length word window of a line. */
export function bestWindowSimilarity(line: string, label: string): number {
  const words = normaliseName(line).split(' ').filter(Boolean);
  const target = normaliseName(label);
  const n = target.split(' ').length;
  let best = 0;
  for (let i = 0; i + n <= words.length; i++) best = Math.max(best, jaroWinkler(words.slice(i, i + n).join(' '), target));
  return best;
}

/** Drop a leading vendor cue such as "From:", "Vendor -" or "Issued by:" so only the name is left. */
export function stripVendorCue(line: string): string {
  return line.replace(/^\s*(?:from|vendor|seller|supplier|bill(?:ed)?\s+from|issued\s+by|merchant|company|payee)\s*[:\-]\s*/i, '');
}
