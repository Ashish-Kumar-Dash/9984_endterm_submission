import { isAboutPending as aboutPending, isCodeQuestion } from '@acl/help';
import { foldForCheck } from '@acl/wallet-access-layer';

/**
 * Words that can open a new request ahead of its verb: a label ("dry run:", "test -"), a hedge ("maybe"), a request to
 * simulate or estimate it, or politeness. Without them, "dry run: send 0.00001 eth to kk" typed after an open question
 * on "maybe send 0.001 ETH to kk" was joined to it as an answer, and the joined request had two amounts (BUGS #41).
 * Not "actually" or "no": "actually 5", "no, Bob" answer the question.
 */
const LEAD_IN = String.raw`(?:(?:ok(?:ay)?|so|hey|please|pls|just|now|maybe|perhaps|probably|possibly|i\s+guess|i\s+think\s+i(?:'ll|\s+will|\s+should|\s+might)?|can\s+you|could\s+you|would\s+you|dry[\s-]?run|test(?:ing)?|example|sample|demo|simulate|simulation|estimate|preview)\b[\s,:\-–]*)*`;
const NEW_COMMAND_RE = new RegExp(String.raw`^${LEAD_IN}(?:send(?:ing)?|pay(?:ing)?|transfer(?:ring)?|approve|revoke|swap|grant|remind|explain|let\s+the\s+session|cancel|never\s*mind|\/\w+)\b`, 'i');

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
