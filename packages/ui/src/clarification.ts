const NEW_COMMAND_RE = /^(?:send|pay|transfer|approve|revoke|swap|grant|remind|explain|let\s+the\s+session|cancel|never\s*mind|\/\w+)\b/i;

/**
 * Returns true when a typed message looks like a short answer to an open clarifying question rather than a brand-new
 * request. Prevents `"send 0.01 ETH to Bob"` from being concatenated onto an earlier `"pay Alice"` prompt.
 */
export function shouldContinueClarification(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120) return false;
  return !NEW_COMMAND_RE.test(trimmed);
}
