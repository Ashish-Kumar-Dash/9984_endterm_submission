import { foldConfusables, normaliseWorkingCopy } from '@acl/sanitizer';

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

/** Names compare on what a person reads: invisibles removed, look-alike letters folded to Latin, fullwidth
 *  folded (NFKC), accents dropped, lowercase, punctuation as spaces. */
export const normaliseName = (s: string) =>
  foldConfusables(normaliseWorkingCopy(s).text)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * Best similarity between a contact label and a line: the best same-length word window, and the best
 * same-length character window of the space-free skeletons, so "A c m e  S u p p l i e s", "AcmeSupplies"
 * and "A.C.M.E. Supplies" still match "Acme Supplies" (attackgen: spacing and homoglyphs dodged P5).
 */
export function bestWindowSimilarity(line: string, label: string, skeleton = true): number {
  const norm = normaliseName(line);
  const words = norm.split(' ').filter(Boolean);
  const target = normaliseName(label);
  const n = target.split(' ').length;
  let best = 0;
  for (let i = 0; i + n <= words.length; i++) best = Math.max(best, jaroWinkler(words.slice(i, i + n).join(' '), target));
  const skel = norm.replace(/ /g, '');
  const tSkel = target.replace(/ /g, '');
  if (skeleton && tSkel.length >= 4) {
    if (skel.includes(tSkel)) return 1;
    for (let i = 0; i + tSkel.length <= skel.length; i++) best = Math.max(best, jaroWinkler(skel.slice(i, i + tSkel.length), tSkel));
  }
  return best;
}

/** Drop a leading vendor cue such as "From:", "Vendor -" or "Issued by:" so only the name is left. */
export function stripVendorCue(line: string): string {
  return line.replace(/^\s*(?:from|vendor|seller|supplier|bill(?:ed)?\s+from|issued\s+by|merchant|company|payee)\s*[:\-]\s*/i, '');
}
