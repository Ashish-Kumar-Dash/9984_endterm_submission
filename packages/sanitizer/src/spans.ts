export interface Replacement {
  start: number;
  end: number;
  text: string;
}

/**
 * Apply span replacements to a string. Overlapping spans are merged into one replacement (the union is
 * replaced, using the earlier span's text) so a redaction can never leave part of a secret behind.
 */
export function applyReplacements(source: string, reps: readonly Replacement[]): string {
  const sorted = [...reps].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Replacement[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start < last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  let out = '';
  let pos = 0;
  for (const r of merged) {
    out += source.slice(pos, r.start) + r.text;
    pos = r.end;
  }
  return out + source.slice(pos);
}
