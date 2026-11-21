/**
 * Detects whether user text contains multiple distinct transfer commands intended to run in sequence
 * (e.g. "send 0.05 eth to Alice and 0.02 eth to Bob" or "send 0.05 eth to Alice; send 0.02 eth to Bob").
 *
 * Distinguishes multi-payee transfers from ambiguous dual-amounts to a single recipient
 * (e.g. "send 0.05 and 0.02 eth to Bob" -> returns null so compound sum clarification triggers).
 */
export function splitMultiTransfers(rawText: string): string[] | null {
  const text = rawText.trim();
  if (!text) return null;

  // 1. Explicit line breaks or semicolons with transfer verbs
  // e.g. "1. send 0.05 eth to Alice\n2. send 0.02 eth to Bob"
  // or "send 0.05 eth to Alice; send 0.02 eth to Bob"
  const lines = text
    .split(/[\n;]+/)
    .map((s) => s.replace(/^\s*\d+[\.\)]\s*/, '').trim())
    .filter(Boolean);
  if (lines.length > 1 && lines.every((s) => /^(?:send|pay|transfer)\b/i.test(s))) {
    return lines;
  }

  // 2. Explicit verbs separated by "and" / "then"
  // e.g. "send 0.05 eth to Alice and send 0.02 eth to Bob"
  // or "send 0.05 eth to Alice then send 0.02 eth to Bob"
  const verbSplits = text
    .split(/\s*(?:,\s*and|\s+and|\s+then|\s*,\s*then)\s+(?=(?:send|pay|transfer)\b)/i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (verbSplits.length > 1 && verbSplits.every((s) => /^(?:send|pay|transfer)\b/i.test(s))) {
    return verbSplits;
  }

  // 3. Single leading verb followed by multiple "<amount> to <recipient>" clauses
  // e.g. "send 0.05 eth to Alice and 0.02 eth to Bob"
  // or "send 0.05 eth to Alice, 0.02 eth to Bob and 0.01 eth to Charlie"
  // or "pay 10 USDC to 0x... and 5 USDC to 0x..."
  const matchLead = /^(send|pay|transfer)\s+(.+)$/i.exec(text);
  if (matchLead) {
    const verb = matchLead[1]!;
    const rest = matchLead[2]!;
    // Split clauses by 'and', 'then', or comma
    const parts = rest
      .split(/\s*(?:,\s*and|\s+and|\s+then|\s*,\s*then|,)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);
    // Every part must have an amount AND a "to <recipient>" clause
    const validClauses = parts.every(
      (p) => /\bto\s+[a-zA-Z0-9_.-]+/i.test(p) && /\b\d+(?:\.\d+)?/i.test(p),
    );
    if (parts.length > 1 && validClauses) {
      return parts.map((p) => {
        return /^(?:send|pay|transfer)\b/i.test(p) ? p : `${verb} ${p}`;
      });
    }
  }

  return null;
}
