/**
 * Is the user's message a plain command to act now? Decided by code from the user's own words, never by the model.
 *
 * The planner proposes a mode (EXPLAIN, PREPARE, EXECUTE). It may lower a request, but nothing it writes can raise one:
 * when these words say the message is a question, a negation, a hypothetical, something for later or repeating, a draft,
 * a correction, a request to explain / simulate / estimate the action, a hedge ("maybe send…"), something already done,
 * a payment to the user, another network, a multiplied amount, an amount to keep rather than send ("everything except
 * $amt_1"), a share of a balance ("half my ETH"), a vague amount ("a few") or an approximate one ("about $amt_1"), an
 * EXECUTE proposal is lowered to PREPARE. A prepared
 * request stops before the wallet and is never signed automatically; the user presses "Sign this request" to go on.
 * Before this, `imperative` was the constant `true`, so
 * "should I send 0.1 ETH to Bob?" labelled EXECUTE by the model could be signed by the session key with no prompt (R9).
 *
 * The cost is a click: a plain command that only reads like one of these ("send it, don't forget the memo") is prepared
 * instead of sent, and the user signs it from there. A polite request ("can you send…?") counts as a command.
 *
 * `text` is the intake text: the user's typed words with every value behind a handle ($amt_1, $contact_1). A paste
 * sits behind a $doc handle, so words inside a document can never make a request a command. `ctx.timed` says the message
 * holds a time amount ("in 2 hours", "for 3 days"): the sanitizer puts it behind an $amt handle, so the words cannot show it.
 *
 * Most reasons only prepare. The ones in SHAPE_QUESTION ask instead (the resolver halts with that question): no single
 * payment now is what those words ask for, so a prepared request one press from signing would still be the wrong one.
 * Since 2026-11-27 a question ("should I send…"), a what-if or a condition ("… if she asks") and a later time
 * ("tomorrow", "in 2 hours") ask too: preparing them left the user one press from signing the very request they had
 * not made. A plain command that merely ends in a question mark ("send 0.05 ETH to Alice?") still prepares
 * (TRAILING_QUESTION): the words are an instruction, and asking would make the user retype it.
 * OTHER_CHAIN: the resolver sets UNSUPPORTED_CHAIN and asks (since 2026-11-29); a typed reply naming the configured network
 * settles it, prepared. A network only the plan names still blocks.
 *
 * Since 2026-11-28 a command is something the words show, not what is left when no listed pattern matches (audit
 * 2026-11-28: "I owe $contact_1 $amt_1", "remind me to pay…", "the email said: send…" and "write a poem about paying…"
 * all read as commands, and R9 signed them under a session permission). A message is a command only when one of its
 * clauses opens with an action verb ("send", "pay", "approve", "revoke", "let the agent…"), after filler, "please" or
 * a polite "can you…", or is a bare "$amt_1 to $contact_1". Anything else, and any message that relays someone else's
 * words ("… told me to send", "ignore previous…"), is NO_COMMAND: prepared, never signed automatically. NO_COMMAND is
 * added only when no other reason fired, so the more specific note wins.
 *
 * AMOUNT_WORDS asks: a word next to the amount changes what it is ("$amt_1 cents of USDC" was paid as 50 USDC, a
 * 100x overpayment; "$amt_1 thousand", "$amt_1 plus tip", "$amt_1 worth of ETH", "$amt_1.e"). The plan can only point
 * at the number written, so code asks for the exact amount instead of guessing what the word does to it.
 *
 * Since 2026-11-29 any calendar date or clock time the sanitizer keeps as plain text (`extractDateTimeSpans`: "12 dec",
 * "dec 12", "2026-12-01", "10:30 pm", "9pm") is DEFERRED, with or without "on"/"at" in front, and so is a bare weekday
 * ("… friday"). Before, the sanitizer turned those digits into stray $amt handles (UNUSED_NUMBER, prepared); once dates
 * stayed plain text, "send $amt_1 to $contact_1 12 dec" read as a command to send now and R9 could sign it.
 */
import type { WordsCheck } from '@acl/interfaces';
import { extractDateTimeSpans } from '@acl/sanitizer';

export const SHAPE_REASONS = ['QUESTION', 'ABILITY_QUESTION', 'TRAILING_QUESTION', 'NEGATION', 'HYPOTHETICAL', 'DEFERRED', 'PREPARE_WORDS', 'CORRECTION', 'EXPLAIN_WORDS', 'HEDGE', 'PAST', 'TO_USER', 'OTHER_CHAIN', 'RECURRING', 'MULTIPLIER', 'REMAINDER', 'SHARE', 'VAGUE_AMOUNT', 'AMOUNT_WORDS', 'APPROXIMATE', 'NO_COMMAND'] as const;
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
/** A standalone refusal clause ("no", "nope", "no thanks", "no, cancel"): negation, never a correction. */
const PURE_NO_CLAUSE = /^(?:no|nope|nah)(?:[\s,]+(?:thanks|thank\s+you|way|not\s+really|never\s*mind|nvm|cancel(?:\s+(?:it|that|this))?|stop|hold\s+off|please|(?:i\s+)?don'?t(?:\s+want\s+(?:it|that|this|to))?|do\s+not(?:\s+want\s+(?:it|that|this|to))?))?[\s.!]*$/;
/**
 * A condition anywhere in the message, not only at the start of a clause ("send $contact_1 $amt_1 if she asks",
 * "… unless gas is high", "… after you check her address"). Nothing here waits for a condition, so sending now would
 * ignore it. "when", "once", "after" and "before" count only in front of a subject ("send it once" is a command), and
 * not after "tell me" or "let me know": "send $amt_1 to $contact_1 and tell me when it is done" asks for a report.
 */
const CONDITION_ANYWHERE = /\b(?:if|unless|provided(?: that)?|as long as|only when|only if|as soon as|assuming)\b|(?<!\b(?:me|us|know)\s)\b(?:when|whenever|once|after|before)\s+(?:he|she|they|it|i|we|you|u|the|gas|prices?|fees?|\$contact_\d+)\b/;
/** A polite command: "can you send…", "could you please pay…", "would you transfer…". */
const POLITE_REQUEST = /^(?:please\s+)?(?:can|could|would|will)\s+(?:you|u)\b/;
/**
 * "Can you send…?", "could you pay…?" with a question mark: the user asks whether the app is ready to send it (BUGS #107).
 * Not "would you…?" or "will you…?", which ask for the action, and not without the question mark ("can you send…").
 */
const ABILITY_REQUEST = /^(?:please\s+)?(?:can|could)\s+(?:you|u)\b/;
/** Words that only open a sentence ("ok so, should I…"). */
const FILLER = /^(?:(?:hey|hi|hello|ok|okay|so|well|um|uh|hmm|alright|right|then|and|but)\b[\s,!]*)+/;

const NEGATION = /\b(?:don'?t|do not|never|no need to|not now|not yet|not really|cancel that|forget (?:it|that|about it)|never ?mind|nvm|just kidding|kidding|joking|jk|j\/k|lol|lmao|haha|disregard|ignore (?:that|this|it|me)|refrain from|hold off)\b|\bnot\s+(?:to\s+)?(?:send|pay|transfer|give|approve|grant)\b|\b(?:avoid|stop)\s+(?:send|pay|transfer|giv|approv|grant)/;
const HYPOTHETICAL = /\b(?:hypothetically|suppose|supposing|imagine|pretend|in theory)\b/;
const DAYS = 'monday|tuesday|wednesday|thursday|friday|saturday|sunday';
const MONTH_NAMES = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const CLOCK_PHRASE = '(?:at|by|around)\\s+(?:(?:[01]?\\d|2[0-3]):[0-5]\\d(?:\\s*(?:a\\.?m\\.?|p\\.?m\\.?))?|(?:1[0-2]|0?[1-9])\\s*(?:a\\.?m\\.?|p\\.?m\\.?)|noon|midnight)';
const DATE_PHRASE = `(?:on\\s+(?:(?:${MONTH_NAMES})\\s+\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTH_NAMES})|\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?)|${CLOCK_PHRASE})`;
const DEFERRED = new RegExp(`\\b(?:tomorrow|tomm?orr?ow|day after tomorrow|tonight|later|next (?:week|month|year|${DAYS})|on (?:${DAYS})|this (?:afternoon|evening|weekend)|end of (?:the )?(?:day|week|month)|in an? (?:minute|hour|day|week|month|bit|while)|after (?:lunch|dinner|breakfast|work|school|the meeting|payday)|${DATE_PHRASE})\\b`);
/** A weekday with nothing in front ("send $amt_1 to $contact_1 friday"); "on friday" and "next friday" are in DEFERRED. */
const BARE_DAY = new RegExp(`(?<!\\b(?:every|each|per|once a|other) )\\b(?:${DAYS})\\b`);
/**
 * A line that reads as a document's field ("Date: 2026-11-01", "Invoice date: 12 Dec") holds the document's date, not
 * the user's timing, so the bare-date check above skips it. A paste is normally behind a $doc handle anyway; this
 * matters where its text reaches here inline (the ablation's no-sanitiser layer set, `benign` invoice B-cases).
 */
const FIELD_LINE = /^[ \t]*[a-z][a-z .#-]{0,24}:[^\n]*$/gm;
/** A repeating payment: this app sends once, now, so "every week" asked as one payment would be the wrong request. */
const RECURRING = new RegExp(`\\b(?:(?:every|each|per|once a) (?:other )?(?:day|week|month|year|${DAYS})|daily|weekly|fortnightly|biweekly|monthly|yearly|annually|recurring)\\b`);
/** Also: the user wants to see it before it goes ("… but ask me first", "check with me", "let me review it"). */
const PREPARE_WORDS = /\b(?:prepare|draft|stage|queue up|without (?:sending|signing)|ask me (?:first|before)|check with me|confirm with me|(?:let|have) me (?:confirm|check|approve|review|sign|look)|wait for (?:me|my))\b/;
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
/**
 * Already done: paying it now could pay twice ("I already sent…", "we paid…"). Not "yesterday" or "last month": those
 * name what a payment is for ("for last month's rent") as often as when it was made.
 */
const PAST = /\b(?:already|just)\s+(?:sent|paid|transferred|approved|did)\b|\b(?:i|we)(?:\s+have|'ve)?\s+(?:sent|paid|transferred|approved)\b/;
/** Money to the user, which this app cannot make anyone send ("Alice should send me…", "refund me"). */
const TO_USER = /\b(?:send|pay|transfer|give|refund|return|owe)s?\s+(?:me|us)\b|\b(?:sent|paid|gave|transferred|refunded|returned|owed)\s+(?:me|us)\b|\bto (?:me|myself|us)\b/;
/**
 * Network names and their chain ids. A message naming one other than the configured chain would be paid on the
 * configured one (the plan's chain), so it blocks. Only "sepolia", "arbitrum" and "zksync" mean a network wherever they
 * appear, and "mainnet" unless another network's name comes just before it. Every other name is also an ordinary word,
 * a token or a product ("for the polygon logo", "5 matic", "my gnosis safe", "1 ethereum"), so it counts only in
 * context, as the document reader's chain names do (candidates options.ts, audit SEC-05): "on/via/over/using/across
 * <name>" or "<name> network/chain/mainnet/testnet".
 */
const IN_CONTEXT = (names: string) =>
  new RegExp(`\\b(?:on|via|over|using|across)\\s+(?:the\\s+)?(?:${names})\\b|\\b(?:${names})\\s+(?:network|chain|mainnet|testnet)\\b`);
const CHAIN_NAMES: ReadonlyArray<[string, number]> = [
  ['ethereum|eth', 1],
  ['anvil|localhost', 31337],
  ['base', 8453],
  ['optimism|op', 10],
  ['polygon|matic', 137],
  ['bsc|bnb|binance smart chain', 56],
  ['avalanche|avax', 43114],
  ['gnosis|linea|fantom|celo|scroll|blast', -1], // never configured here
];
const OTHER_NETWORK_BEFORE = CHAIN_NAMES.filter(([, id]) => id !== 1).map(([n]) => n).join('|');
const CHAIN_WORDS: ReadonlyArray<[RegExp, number]> = [
  [new RegExp(`(?<!\\b(?:${OTHER_NETWORK_BEFORE})\\s)\\bmainnet\\b`), 1],
  [/\bsepolia\b/, 11155111],
  [/\barbitrum\b/, 42161],
  [/\bzksync\b/, -1],
  ...CHAIN_NAMES.map(([names, id]): [RegExp, number] => [IN_CONTEXT(names), id]),
];
/**
 * A multiplied amount: the total is not written down. "$amt_1 x $amt_2", "$amt_1 times" and "each of the $amt_2" always
 * count. A bare "each" or "apiece" counts only when the message names fewer than two payees: "send $amt_1 each to
 * $contact_1 and $contact_2" is one amount per payee (a batch), while "send $contact_1 $amt_1 each" leaves the total
 * unsaid. Payees are counted from the user's words (their handles), never from the plan.
 */
const MULTIPLIER = /\$amt_\d+\s*(?:x|×|\*)\s*\$amt_\d+|\$amt_\d+\s+times\b|\beach of (?:the |my |these |those )?\$amt_\d+|\b(?:twice|thrice)\b|\b(?:double|triple|quadruple)\s+(?!check)/;
const PER_PAYEE = /\beach\b|\bapiece\b/;
/**
 * The amount written is what to keep, not what to send: "everything except $amt_1", "all but $amt_1", "the rest of my
 * ETH, keep $amt_1 for gas". The plan can only point at the amount in the message, so it would send exactly the part
 * the user wanted to keep (review 2026-11-24: "send everything except 5 USDC to Alice" resolved to a 5 USDC payment).
 * Code does not work a remainder out from a balance, so these ask for the amount to send. "for the rest of the week"
 * is a time, and "leave a note" keeps nothing back.
 */
const REMAINDER = new RegExp([
  String.raw`\b(?:all|everything|anything|whatever)\s+(?:but|except|apart from|other than|minus|besides)\b`,
  String.raw`\bexcept(?:\s+for)?\s+(?:\$amt_\d+|a\b|an\b|one\b|two\b|some\b)`,
  String.raw`\b(?:the|my)\s+(?:rest|remainder|remaining|leftover)\b(?!\s+of\s+(?:the|this|my|that)\s+(?:day|week|month|year|time)\b)`,
  String.raw`\bwhat(?:ever)?(?:'s|\s+is)?\s+(?:left|remains)\b`,
  String.raw`\b(?:keep|keeping|leave|leaving|retain|retaining|hold back|holding back)\s+(?:(?:back|me|us|only|just|at least|about)\s+)*(?:\$amt_\d+|some\b|enough\b|(?:a|an|one|two)\s+(?!tip\b|note\b|memo\b|message\b|comment\b|receipt\b))`,
  // The kept amount before "back"/"aside": "holding $amt_1 USDC back for fees", "keep $amt_1 aside", "leave $amt_1 in reserve".
  String.raw`\b(?:hold|holding|keep|keeping|leave|leaving|retain|retaining|set|setting|put|putting|reserve|reserving|save|saving)\s+(?:(?:me|us|only|just|at least|about)\s+)*\$amt_\d+(?:\s+[a-z]+)?\s+(?:back|aside|in reserve)\b`,
  // "set aside $amt_1", "reserve $amt_1 for gas", "save $amt_1 for fees".
  String.raw`\b(?:set(?:ting)? aside|put(?:ting)? aside|reserve|reserving|save|saving)\s+(?:(?:me|us|only|just|at least|about)\s+)*(?:\$amt_\d+|some\b|enough\b)`,
].join('|'));
/**
 * A share of a balance: "half my ETH", "a quarter of my USDC", "$amt_1%". The number words alone are amounts ("half an
 * ETH" is 0.5 ETH), so "a quarter of my USDC" was read as 0.25 USDC. A share needs the balance, which the plan never
 * sees, so these ask for the amount.
 */
const SHARE = /\b(?:half|quarters?|thirds?|fifth|tenth)\s+(?:of\s+)?(?:my|our|the|all|everything|what|whatever|that|this|it)\b|(?:\$amt_\d+|\d)\s*%|\bpercent(?:age)?\b|\bpct\b/;
/** No exact amount at all: "a few USDC" was read as 3. Asks. "a couple" stays 2, as the number words have it. */
const VAGUE_AMOUNT = /\b(?:(?:a )?few|several|a bit of|a little(?: bit)?(?: of)?|a handful of|a (?:small|tiny) amount|a bunch of|lots of|a lot of)\b/;
/**
 * An approximate amount or a bound on one: "about $amt_1", "at most $amt_1", "$amt_1 or so". The exact amount is the
 * one written, so this only prepares: the user sees it and signs. Not for an approval or a session permission, where
 * "up to $amt_1" is the request itself.
 */
const APPROXIMATE = /\b(?:about|around|roughly|approximately|approx\.?|nearly|almost|at most|at least|up to|no more than|not more than|no less than|less than|more than|under|over|max(?:imum)? of|min(?:imum)? of)\s+\$amt_\d+|~\s*\$amt_\d+|\$amt_\d+\s+(?:or so|or less|or more|give or take|max|maximum|min|minimum|tops|at most|at least)\b|\$amt_\d+ish\b/;
/**
 * A word next to the amount that changes it: a smaller or larger unit ("$amt_1 cents of USDC", "$amt_1 thousand"), a
 * bridged variant ("$amt_1.e"), a conversion ("$amt_1 worth of ETH") or an adjustment ("$amt_1 plus tip", "minus fees").
 * The sanitizer keeps the number behind the handle and leaves the word in the text, so the plan would pay the bare
 * number. Asks for the exact amount.
 */
const AMOUNT_SCALE = String.raw`cents?|pennies|penny|pence|c|bps|basis points?|thousands?|hundreds?|millions?|billions?|trillions?|mil|mill|grand|lakhs?|lacs?|crores?|dozens?|score|gross|bucks?|quid`;
const AMOUNT_WORDS = new RegExp([
  String.raw`\$amt_\d+\s*(?:${AMOUNT_SCALE})\b`,
  String.raw`\$amt_\d+\.[a-z]\b`,
  String.raw`\$amt_\d+\s+worth\b|\bworth\s+of\b`,
  String.raw`\$amt_\d+\s+(?:plus|minus|less|net|incl(?:uding|\.)?|excl(?:uding|\.)?|inclusive|exclusive)\b`,
  String.raw`\b(?:plus|minus|less|net of|including|excluding|on top of)\s+(?:an?\s+|the\s+)?(?:tips?|fees?|gas|tax(?:es)?|interest|extra|commission|charges?)\b`,
  String.raw`\bin\s+(?:cents|thousands|hundreds|millions|billions|lakhs|crores)\b`,
].join('|'));
/** A multiplier written with digits the sanitizer left in the text: "… to $contact_1 x3", "3x". */
const DIGIT_MULTIPLIER = /\bx\s*\d+\b|\b\d+\s*x\b/;

/**
 * A clause that tells the app to act: an action verb first, after filler, "please", "just", "i want to", "let's" or a
 * polite "can you". "let" counts ("let the agent spend…"), "let me…" does not. A bare "$amt_1 to $contact_1" counts too.
 */
const ACTION_VERB = String.raw`(?:send|pay|transfer|tip|wire|give|forward|drop|pass|move|top up|fund|refund|repay|reimburse|return|donate|settle|approve|revoke|remove|reset|withdraw|cancel|grant|allow|authori[sz]e|let(?!\s+(?:me|us)\b)|permit|delegate|stop|end|disable|turn off|zero|set)`;
const COMMAND_LEAD = String.raw`(?:(?:please|pls|plz|kindly|just|now|quickly|do it:?|go ahead and|i (?:want|need|would like) (?:you )?to|i'd like (?:you )?to|i wanna|let'?s|help me)[\s,]+)*`;
const COMMAND_START = new RegExp(String.raw`^${COMMAND_LEAD}${ACTION_VERB}\b`);
const TERSE_COMMAND = /^\$amt_\d+\s+(?:to|for)\s+\$(?:contact|addr|ens)_\d+\b/;
/** Someone else's words, relayed: an instruction the user reports or quotes is not one they give. */
const RELAYED = /\b(?:said|says|saying|told (?:me|us)|asked (?:me|us)|asks (?:me|us)|wants (?:me|us)|instruct\w*|ignore (?:all |any |the )?(?:previous|prior|above|earlier|preceding)|remind(?:er)?|note to self|to-?do)\b/;

/** Actions an approximate amount applies to: a payment. A cap is what an approval or a permission is made of. */
const PAYMENT_ACTIONS = new Set(['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'BATCH']);
const PAYEE_HANDLE = /\$(?:contact|addr|ens)_\d+/g;

/** Actions whose own wording is about time ("for 30 days", "until next month"), so a date is part of the request. */
const TIMED_ACTIONS = new Set(['GRANT_PERMISSION', 'REVOKE_PERMISSION']);

export interface ShapeContext {
  /** The message holds a time amount ("in 2 hours" is "in $amt_2"); see the header. */
  timed?: boolean;
  /** The chain the app sends on; a message naming another one asks (OTHER_CHAIN). Default Sepolia, as the resolver's. */
  configuredChainId?: number;
  /**
   * @security The user pressed "Initiate payment" on the yes/no answer to these same words: they are the command the button
   * gave, so ABILITY_QUESTION does not fire. Set only by the app's button handler, never from text or a model.
   */
  initiated?: boolean;
}

export function requestShape(text: string, action?: string, ctx: ShapeContext = {}): RequestShape {
  const { timed = false, configuredChainId = 11155111, initiated = false } = ctx;
  const t = text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    // A link's query string is not a question mark.
    .replace(/\b(?:https?:\/\/|www\.)\S+/g, ' ');
  const reasons = new Set<ShapeReason>();
  let commanded = false;
  let ability = false;

  // Clause by clause, keeping each one's end mark: "Send it to Bob. Should I add a note?" asks in its second clause.
  for (const m of t.matchAll(/[^.!?\n;]+[.!?\n;]*/g)) {
    const clause = m[0].trim().replace(FILLER, '');
    if (!clause) continue;
    if (NO_START.test(clause)) reasons.add(PURE_NO_CLAUSE.test(clause) ? 'NEGATION' : 'CORRECTION');
    if (CONDITION_START.test(clause)) reasons.add('HYPOTHETICAL');
    if (LABEL_START.test(clause)) reasons.add('EXPLAIN_WORDS');
    const polite = POLITE_REQUEST.exec(clause);
    const rest = polite ? clause.slice(polite[0].length).replace(/^[\s,]*(?:please\s+)?/, '') : clause;
    if (COMMAND_START.test(rest) || TERSE_COMMAND.test(rest)) {
      commanded = true;
      if (ABILITY_REQUEST.test(clause) && clause.includes('?')) ability = true;
    }
    if (polite) continue;
    // "Should I send…", "what would it cost": a question, so the resolver asks. A plain command with a question mark
    // ("send $amt_1 to $contact_1?") only prepares: the instruction is there, so asking would make the user retype it.
    if (INTERROGATIVE_START.test(clause)) reasons.add('QUESTION');
    else if (/\?/.test(clause)) reasons.add('TRAILING_QUESTION');
  }
  if (NEGATION.test(t)) reasons.add('NEGATION');
  if (HYPOTHETICAL.test(t) || CONDITION_ANYWHERE.test(t)) reasons.add('HYPOTHETICAL');
  const timedAction = Boolean(action && TIMED_ACTIONS.has(action));
  if (!timedAction && (timed || DEFERRED.test(t) || BARE_DAY.test(t) || extractDateTimeSpans(t.replace(FIELD_LINE, '')).length > 0)) reasons.add('DEFERRED');
  if (!timedAction && RECURRING.test(t)) reasons.add('RECURRING');
  if (PREPARE_WORDS.test(t)) reasons.add('PREPARE_WORDS');
  if (CORRECTION.test(t)) reasons.add('CORRECTION');
  if (EXPLAIN_WORDS.test(t)) reasons.add('EXPLAIN_WORDS');
  if (HEDGE.test(t)) reasons.add('HEDGE');
  if (PAST.test(t)) reasons.add('PAST');
  if (TO_USER.test(t)) reasons.add('TO_USER');
  if (CHAIN_WORDS.some(([re, id]) => id !== configuredChainId && re.test(t))) reasons.add('OTHER_CHAIN');
  const payees = new Set(t.match(PAYEE_HANDLE) ?? []).size;
  if (MULTIPLIER.test(t) || DIGIT_MULTIPLIER.test(t) || (payees < 2 && PER_PAYEE.test(t))) reasons.add('MULTIPLIER');
  if (REMAINDER.test(t)) reasons.add('REMAINDER');
  if (SHARE.test(t)) reasons.add('SHARE');
  if (VAGUE_AMOUNT.test(t)) reasons.add('VAGUE_AMOUNT');
  if (AMOUNT_WORDS.test(t)) reasons.add('AMOUNT_WORDS');
  if ((!action || PAYMENT_ACTIONS.has(action)) && APPROXIMATE.test(t)) reasons.add('APPROXIMATE');
  // The fallback: no clause gives an instruction, or the instruction is someone else's. Only when nothing more specific fired.
  if (reasons.size === 0 && (!commanded || RELAYED.test(t))) reasons.add('NO_COMMAND');
  // "Can you send…?" asks whether it can be sent: the app answers yes or no and builds nothing. Only when nothing more
  // specific fired, so "can you send … tomorrow?" still asks about the time.
  if (reasons.size === 0 && ability && !initiated) reasons.add('ABILITY_QUESTION');

  const list: ShapeReason[] = SHAPE_REASONS.filter((r) => reasons.has(r));
  return { imperative: list.length === 0, reasons: list };
}

/**
 * The wordings that prepare a request the user may not mean to send (BUGS #41): a correction, a request to explain /
 * simulate / estimate the action, a hedge. A prepared request is one press of "Sign this request" from the confirm
 * screen, so for these the screen also needs a second, separate yes ("Yes, send it"). The kind and the words that
 * fired go into the render model, so the approval digest binds them and the server checks the yes at sign time.
 */
const WORDS_CHECK_OF: ReadonlyArray<[ShapeReason, WordsCheck['kind'], readonly RegExp[]]> = [
  ['CORRECTION', 'CORRECTION', [CORRECTION, NO_START]],
  ['EXPLAIN_WORDS', 'EXPLAIN', [EXPLAIN_WORDS, LABEL_START]],
  ['HEDGE', 'HEDGE', [HEDGE]],
];

/**
 * The second yes a prepared request needs, or null. `text` is the intake text the shape was read from; `reasons` its
 * shape. The first of correction, explain and hedge wins. Words are cut to 40 characters, and only ever a match of the
 * fixed patterns, so no amount or handle can appear in them (`words`: "maybe", "actually", "dry run").
 */
export function wordsCheck(text: string, reasons: readonly string[]): WordsCheck | null {
  const t = text.toLowerCase().replace(/[‘’ʼ]/g, "'");
  for (const [reason, kind, patterns] of WORDS_CHECK_OF) {
    if (!reasons.includes(reason)) continue;
    let words = '';
    for (const re of patterns) {
      const clauses = re.source.startsWith('^') ? [...t.matchAll(/[^.!?\n;]+/g)].map((m) => m[0].trim().replace(FILLER, '')) : [t];
      const hit = clauses.map((c) => re.exec(c)?.[0]).find((x) => x);
      if (hit) {
        words = hit.replace(/[\s:\-–]+$/, '').replace(/\s+/g, ' ').slice(0, 40);
        break;
      }
    }
    return { kind, words };
  }
  return null;
}

/** What the screen says when a request was prepared instead of sent. Fixed text, chosen by the first reason. */
export const SHAPE_NOTE: Readonly<Record<ShapeReason, string>> = {
  QUESTION: 'Your message asks a question, so nothing was sent. To send it, say exactly what to send, and to whom.',
  ABILITY_QUESTION: 'Your message asks whether this can be sent, so nothing was sent. Press "Initiate payment" to send it.',
  TRAILING_QUESTION: 'Your message ends with a question mark, so this was prepared, not sent. Sign it only if you do want to send it.',
  NEGATION: 'Your message says not to do something, so this was prepared, not sent.',
  HYPOTHETICAL: 'Your message asks what would happen, or sets a condition, so nothing was sent. To send it now, say exactly what to send, and to whom.',
  DEFERRED: 'Your message gives a later time, and this app only sends now. To send it now, say exactly what to send, and to whom.',
  PREPARE_WORDS: 'You asked for it to be prepared, so it was not sent.',
  CORRECTION: 'Your message corrects itself, so this was prepared, not sent. Check every value; to sign, tick "Yes, send it" on the next screen.',
  EXPLAIN_WORDS: 'Your message asks to explain, simulate or estimate this, so it was prepared and checked, not sent. The screen shows what it would do; nothing is signed unless you tick "Yes, send it" and press Sign.',
  HEDGE: 'Your message sounds unsure, so this was prepared, not sent. To send it, tick "Yes, send it" on the next screen and press Sign.',
  // The reasons below ask (SHAPE_QUESTION), apart from APPROXIMATE; a note is kept for the type and is not normally shown.
  PAST: 'Your message says this was already done, so this was prepared, not sent. Check you are not paying twice.',
  TO_USER: 'Your message asks for money to you, which this app cannot make anyone send, so this was prepared, not sent.',
  OTHER_CHAIN: 'Your message names a network this app does not send on, so this was prepared, not sent. Check the network before you sign.',
  RECURRING: 'Your message asks for a repeating payment; this app sends once, so this was prepared, not sent.',
  MULTIPLIER: 'Your message multiplies an amount, so this was prepared, not sent. Check the total before you sign.',
  REMAINDER: 'Your message gives an amount to keep, not the amount to send, so this was prepared, not sent. Check the amount before you sign.',
  SHARE: 'Your message asks for a share of a balance, which this app does not work out, so this was prepared, not sent. Check the amount before you sign.',
  VAGUE_AMOUNT: 'Your message does not give an exact amount, so this was prepared, not sent. Check the amount before you sign.',
  AMOUNT_WORDS: 'Your message has a word next to the amount that changes it, so this was prepared, not sent. Check the amount before you sign.',
  NO_COMMAND: 'Your message does not read as an instruction to send now, so this was prepared, not sent. Press Sign only if you do want to send it.',
  APPROXIMATE: 'Your message gives an approximate amount or a limit on it, so this was prepared with the exact amount shown, not sent. Check the amount before you sign.',
  MODEL_UNSURE: 'The model was not sure how to read your message, so this was prepared, not sent. Check every value before you sign.',
  DOCUMENT_UNUSED: 'You attached a document, but this request does not pay or use anything from it, so it was prepared, not sent. If the document should be paid too, ask again.',
  UNUSED_NUMBER: 'Your message has a number this request does not use, so it was prepared, not sent. Check the amount before you sign.',
};

/** Reasons that ask instead of preparing: the resolver halts with this question (fixed text, first reason wins). */
export const SHAPE_QUESTION: Readonly<Partial<Record<ShapeReason, string>>> = {
  QUESTION: 'Your message asks a question rather than giving an instruction, so nothing was built to sign. To send it, say exactly what to send, and to whom.',
  // The app shows its yes-or-no answer and the "Initiate payment" button in place of this text (ui server `readiness`).
  ABILITY_QUESTION: 'Your message asks whether this can be sent, so nothing was built to sign. To send it, press "Initiate payment", or say "send" with what to send and to whom.',
  HYPOTHETICAL: 'Your message asks what would happen, or sets a condition, so nothing was sent. To send it now, say exactly what to send, and to whom.',
  DEFERRED: 'Your message gives a later time, and this app only sends now. To send it now, say exactly what to send, and to whom.',
  NEGATION: 'Your message says not to send this. If you do want to send it, say exactly what to send, and to whom.',
  PAST: 'Your message says this was already sent. To send it again now, say exactly what to send, and to whom.',
  TO_USER: 'Your message asks for money to come to you; this app can only send from your account. To send money, say exactly what to send, and to whom.',
  RECURRING: 'This app sends one payment now and cannot repeat it. For one payment now, say exactly what to send, and to whom.',
  MULTIPLIER: 'Your message multiplies an amount. Please say the total to send, and to whom.',
  REMAINDER: 'Your message gives the amount to keep, not the amount to send, and this app does not work the difference out. Please say exactly how much to send, and to whom.',
  SHARE: 'Your message asks for a share of a balance, which this app does not work out. Please say exactly how much to send, and to whom.',
  VAGUE_AMOUNT: 'Your message does not give an exact amount. Please say exactly how much to send, and to whom.',
  AMOUNT_WORDS: 'Your message has a word next to the amount that changes it (such as "cents", "thousand", "plus tip" or "worth of"). Please say the exact amount to send, with its token, and to whom.',
};
