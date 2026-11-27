import { foldForCheck } from '@acl/wallet-access-layer';

const NEW_COMMAND_RE = /^(?:send|pay|transfer|approve|revoke|swap|grant|explain|let\s+the\s+session|cancel|never\s*mind|\/\w+)\b/i;

/** Replies that ask about the open question instead of answering it: they go to help, and the question stays open. */
const ABOUT_PENDING = new Set(['why', 'why are you asking', 'why do you ask', 'why is that', 'what does that mean', 'what do you mean', 'what is this', 'help']);

export const isAboutPending = (text: string): boolean => ABOUT_PENDING.has(foldForCheck(text).trim().replace(/[\s?!.]+$/, '').replace(/\s+/g, ' '));

/**
 * Returns true when a typed message looks like a short answer to an open clarifying question rather than a brand-new
 * request. Prevents `"send 0.01 ETH to Bob"` from being concatenated onto an earlier `"pay Alice"` prompt.
 */
export function shouldContinueClarification(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120 || isAboutPending(trimmed)) return false;
  return !NEW_COMMAND_RE.test(trimmed);
}
