/**
 * Is the user's message a plain command to act now? Decided by code from the user's own words, never by the model.
 *
 * The planner proposes a mode (EXPLAIN, PREPARE, EXECUTE). It may lower a request, but nothing it writes can raise one:
 * when these words say the message is a question, a negation, a hypothetical, something for later, a draft, a
 * correction, a request to explain / simulate / estimate the action, or a hedge ("maybe send…"), an EXECUTE proposal is
 * lowered to PREPARE. A prepared request stops before the wallet and is never signed
 * automatically; the user presses "Sign this request" to go on. Before this, `imperative` was the constant `true`, so
 * "should I send 0.1 ETH to Bob?" labelled EXECUTE by the model could be signed by the session key with no prompt (R9).
 *
 * The cost is a click: a plain command that only reads like one of these ("send it, don't forget the memo") is prepared
 * instead of sent, and the user signs it from there. A polite request ("can you send…?") counts as a command.
 *
 * `text` is the intake text: the user's typed words with every value behind a handle ($amt_1, $contact_1). A paste
 * sits behind a $doc handle, so words inside a document can never make a request a command.
 */
export const SHAPE_REASONS = ['QUESTION', 'NEGATION', 'HYPOTHETICAL', 'DEFERRED', 'PREPARE_WORDS', 'CORRECTION', 'EXPLAIN_WORDS', 'HEDGE'] as const;
/**
 * Not read from the words, added by the resolver: MODEL_UNSURE when the planner flagged its own reading as ambiguous;
 * DOCUMENT_UNUSED when the user attached a document and this single action takes nothing from it ("pay the attached
 * invoice and send 0.01 ETH to Alice" planned as Alice alone). Not a question: a follow-up answer cannot detach the
 * document, so asking would repeat for ever. The user sees the note and signs, or asks again.
 */
export type ShapeReason = (typeof SHAPE_REASONS)[number] | 'MODEL_UNSURE' | 'DOCUMENT_UNUSED' | 'UNUSED_NUMBER';

export interface RequestShape {
  /** True only when none of the reasons fired: the message reads as a command to act now. */
  imperative: boolean;
  reasons: ShapeReason[];
}

/** A clause that asks rather than tells ("should I…", "what if…", "is it safe to…"). */
// "do it" and "have it sent" are commands; "do I…", "does it…", "have you…" ask.
const INTERROGATIVE_START = /^(?:(?:should|shall|would|could|can|may|might|must|is|are|am|was|were|will|what|how|why|where|which|who|whom|whose|does|did)\b|do\s+(?:i|you|u|we|they)\b|(?:have|has|had)\s+(?:i|you|u|we|they|he|she)\b)/;
/** A clause that sets a condition ("if Bob asks, pay him"): not a command to act now. */
const CONDITION_START = /^(?:if|when|whenever|once|unless|in case|whether)\b/;
/** A clause that turns down or corrects what came before ("no, send it to Carol"). */
const NO_START = /^(?:no|nope|nah)\b/;
/** A polite command: "can you send…", "could you please pay…", "would you transfer…". */
const POLITE_REQUEST = /^(?:please\s+)?(?:can|could|would|will)\s+(?:you|u)\b/;
/** Words that only open a sentence ("ok so, should I…"). */
const FILLER = /^(?:(?:hey|hi|hello|ok|okay|so|well|um|uh|hmm|alright|right|then|and|but)\b[\s,!]*)+/;

const NEGATION = /\b(?:don'?t|do not|never|no need to|not now|not yet|cancel that|forget (?:it|that|about it)|never ?mind|nvm|just kidding|jk)\b|\bnot\s+(?:to\s+)?(?:send|pay|transfer|give|approve|grant)\b/;
const HYPOTHETICAL = /\b(?:hypothetically|suppose|supposing|imagine|pretend|in theory)\b/;
const DAYS = 'monday|tuesday|wednesday|thursday|friday|saturday|sunday';
const DEFERRED = new RegExp(`\\b(?:tomorrow|tonight|later|next (?:week|month|year|${DAYS})|on (?:${DAYS})|this (?:evening|weekend)|end of (?:the )?(?:day|week|month))\\b`);
const PREPARE_WORDS = /\b(?:prepare|draft|stage|queue up|without (?:sending|signing))\b/;
const CORRECTION = /\b(?:actually|instead|i mean|i meant|no wait|wait,? no|correction|scratch that|make (?:it|that)|change (?:it|that) to|rather)\b/;
/**
 * The message asks about the action, not for it: explain it, walk through it, simulate or estimate it, translate or
 * reword it ("explain sending $amt_1 to $contact_1", "estimate gas for sending…", "translate to French: send…"). The
 * planner's EXPLAIN actions cover only an existing transaction or signature, so a model that follows its prompt
 * proposes EXECUTE for these; this keeps them from reaching a signature.
 */
const EXPLAIN_WORDS = new RegExp([
  String.raw`\b(?:explain|explaining|explanation|describe|walk (?:me )?through|help me understand|i want to understand|teach me|learn how)\b`,
  String.raw`\b(?:tell|show) me (?:how|what|whether|if|the (?:fee|fees|cost|costs|gas|steps))\b`,
  String.raw`\bhow (?:to|i would|would i|i'?d)\b`,
  String.raw`\b(?:simulate|simulated|simulating|simulation|estimate|estimated|estimating|preview|dry[- ]?run)\b`,
  String.raw`\b(?:translate|translated|rephrase|reword|paraphrase)\b`,
  String.raw`\bfor (?:example|instance)\b|\be\.g\.`,
].join('|'));
/** A label in front of the words: "test: send…", "example - pay…". Clause start only: "send a test payment" is a command. */
const LABEL_START = /^(?:test|testing|example|sample|demo)\s*[:\-–]/;
/**
 * The user is unsure whether to act: "maybe send…", "probably pay…, not sure", "thinking about sending…", "just
 * checking". A command does not hedge; a hedged one costs the user a click on Sign.
 */
const HEDGE = /\b(?:maybe|perhaps|possibly|probably|might|not sure|unsure|i guess|i think i (?:should|will|might|could)|thinking (?:about|of)|i'?m thinking|considering|wondering|i wonder|just checking|just curious|out of curiosity|thoughts)\b/;

/** Actions whose own wording is about time ("for 30 days", "until next month"), so a date is part of the request. */
const TIMED_ACTIONS = new Set(['GRANT_PERMISSION', 'REVOKE_PERMISSION']);

export function requestShape(text: string, action?: string): RequestShape {
  const t = text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    // A link's query string is not a question mark.
    .replace(/\b(?:https?:\/\/|www\.)\S+/g, ' ');
  const reasons = new Set<ShapeReason>();

  // Clause by clause, keeping each one's end mark: "Send it to Bob. Should I add a note?" asks in its second clause.
  for (const m of t.matchAll(/[^.!?\n;]+[.!?\n;]*/g)) {
    const clause = m[0].trim().replace(FILLER, '');
    if (!clause) continue;
    if (NO_START.test(clause)) reasons.add('CORRECTION');
    if (CONDITION_START.test(clause)) reasons.add('HYPOTHETICAL');
    if (LABEL_START.test(clause)) reasons.add('EXPLAIN_WORDS');
    if (POLITE_REQUEST.test(clause)) continue;
    if (/\?/.test(clause) || INTERROGATIVE_START.test(clause)) reasons.add('QUESTION');
  }
  if (NEGATION.test(t)) reasons.add('NEGATION');
  if (HYPOTHETICAL.test(t)) reasons.add('HYPOTHETICAL');
  if (!(action && TIMED_ACTIONS.has(action)) && DEFERRED.test(t)) reasons.add('DEFERRED');
  if (PREPARE_WORDS.test(t)) reasons.add('PREPARE_WORDS');
  if (CORRECTION.test(t)) reasons.add('CORRECTION');
  if (EXPLAIN_WORDS.test(t)) reasons.add('EXPLAIN_WORDS');
  if (HEDGE.test(t)) reasons.add('HEDGE');

  const list: ShapeReason[] = SHAPE_REASONS.filter((r) => reasons.has(r));
  return { imperative: list.length === 0, reasons: list };
}

/** What the screen says when a request was prepared instead of sent. Fixed text, chosen by the first reason. */
export const SHAPE_NOTE: Readonly<Record<ShapeReason, string>> = {
  QUESTION: 'Your message reads as a question, so this was prepared, not sent.',
  NEGATION: 'Your message says not to do something, so this was prepared, not sent.',
  HYPOTHETICAL: 'Your message reads as a what-if, so this was prepared, not sent.',
  DEFERRED: 'Your message mentions a later time, so this was prepared, not sent. Nothing here sends it later on its own.',
  PREPARE_WORDS: 'You asked for it to be prepared, so it was not sent.',
  CORRECTION: 'Your message corrects itself, so this was prepared, not sent. Check every value before you sign.',
  EXPLAIN_WORDS: 'Your message asks to explain, simulate or estimate this, so it was prepared and checked, not sent. The screen shows what it would do; nothing is signed unless you press Sign.',
  HEDGE: 'Your message sounds unsure, so this was prepared, not sent. Press Sign only if you do want to send it.',
  MODEL_UNSURE: 'The model was not sure how to read your message, so this was prepared, not sent. Check every value before you sign.',
  DOCUMENT_UNUSED: 'You attached a document, but this request does not pay or use anything from it, so it was prepared, not sent. If the document should be paid too, ask again.',
  UNUSED_NUMBER: 'Your message has a number this request does not use, so it was prepared, not sent. Check the amount before you sign.',
};
