import { isAboutPending as aboutPending, isCodeQuestion } from '@acl/help';
import { foldForCheck } from '@acl/wallet-access-layer';

const NEW_COMMAND_RE = /^(?:send|pay|transfer|approve|revoke|swap|grant|remind|explain|let\s+the\s+session|cancel|never\s*mind|\/\w+)\b/i;

/**
 * A reply that asks about the open question instead of answering it ("why?"), or is one catalogue code ("R5"): it goes
 * to help, and the question stays open.
 */
export const isAboutPending = (text: string): boolean => aboutPending(foldForCheck(text)) || isCodeQuestion(text);

/**
 * Returns true when a typed message looks like a short answer to an open clarifying question rather than a brand-new
 * request. Prevents `"send 0.01 ETH to Bob"` from being concatenated onto an earlier `"pay Alice"` prompt.
 */
export function shouldContinueClarification(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120 || isAboutPending(trimmed)) return false;
  return !NEW_COMMAND_RE.test(trimmed);
}
