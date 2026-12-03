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

export const SHAPE_REASONS = ['QUESTION', 'ABILITY_QUESTION', 'TRAILING_QUESTION', 'NEGATION', 'HYPOTHETICAL', 'DEFERRED', 'PREPARE_WORDS', 'CORRECTION', 'EXPLAIN_WORDS', 'HEDGE', 'PAST', 'TO_USER', 'OTHER_CHAIN', 'RECURRING', 'MULTIPLIER', 'REMAINDER', 'SHARE', 'VAGUE_AMOUNT', 'AMOUNT_WORDS', 'APPROXIMATE', 'BALANCE_AND_AMOUNT', 'EXTRA_WORDS', 'NO_COMMAND'] as const;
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
 * "Can you send…?", "could you pay…?" with a question mark: the user asks whether the app is ready to send it (BUGS #110).
 * Not "would you…?" or "will you…?", which ask for the action, and not without the question mark ("can you send…").
 */
const ABILITY_REQUEST = /^(?:please\s+)?(?:can|could)\s+(?:you|u)\b/;
/** Words that only open a sentence ("ok so, should I…"). */
const FILLER = /^(?:(?:hey|hi|hello|ok|okay|so|well|um|uh|hmm|alright|right|then|and|but|yes|yeah|yep|sure)\b[\s,!]*)+/;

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
  // Not "the remaining $amt_1": the amount to send is written ("pay $contact_1 the remaining $amt_1 usdc").
  String.raw`(?<!\bfor\s)\b(?:the|my)\s+(?:rest|remainder|remaining|leftover)\b(?!\s+\$amt_\d+)(?!\s+of\s+(?:the|this|my|that)\s+(?:day|week|month|year|time)\b)`,
  String.raw`\bwhat(?:ever)?(?:'s|\s+is)?\s+(?:left|remains)\b`,
  String.raw`(?<!\$(?:contact|addr|ens)_\d+\s+to\s)(?<!\b(?:can|could|will|would|she|he|they|she'll|he'll|they'll)\s)\b(?:keep|keeping|leave|leaving|retain|retaining|hold back|holding back)\s+(?:(?:back|me|us|only|just|at least|about)\s+)*(?:\$amt_\d+|some\b|enough\b|(?:a|an|one|two)\s+(?!tip\b|note\b|memo\b|message\b|comment\b|receipt\b|record\b|copy\b|log\b|screenshot\b))`,
  // The kept amount before "back"/"aside": "holding $amt_1 USDC back for fees", "keep $amt_1 aside", "leave $amt_1 in reserve".
  String.raw`(?<!\$(?:contact|addr|ens)_\d+\s+to\s)(?<!\b(?:can|could|will|would|she|he|they|she'll|he'll|they'll)\s)\b(?:hold|holding|keep|keeping|leave|leaving|retain|retaining|set|setting|put|putting|reserve|reserving|save|saving)\s+(?:(?:me|us|only|just|at least|about)\s+)*\$amt_\d+(?:\s+[a-z]+)?\s+(?:back|aside|in reserve)\b`,
  // "set aside $amt_1", "reserve $amt_1 for gas", "save $amt_1 for fees".
  String.raw`(?<!\$(?:contact|addr|ens)_\d+\s+to\s)(?<!\b(?:can|could|will|would|she|he|they|she'll|he'll|they'll)\s)\b(?:set(?:ting)? aside|put(?:ting)? aside|reserve|reserving|save|saving)\s+(?:(?:me|us|only|just|at least|about)\s+)*(?:\$amt_\d+|(?:some|enough)\b(?!\s+(?:time|effort|trouble|hassle)\b))`,
  // A word that takes the amount off what is sent (rubric audit 2026-12-03: 12 of 16 such wordings read as commands):
  // "my usdc minus $amt_1", "excluding $amt_1", "net of $amt_1", "after deducting $amt_1". "Everything above $amt_1" is
  // BALANCE_AND_AMOUNT below; "above" alone is too often a price ("only if the price is above $amt_2").
  // "less than $amt_1" and "over $amt_1" are bounds (APPROXIMATE), not kept amounts.
  String.raw`(?<!\$amt_\d+\s*)\b(?:minus|less|excluding|excl\.?|without|save|bar|barring|short\s+of|net\s+of|after\s+(?:deducting|subtracting|taking\s+out|removing|keeping)|other\s+than|apart\s+from|except\s+for|but\s+not)\s+(?:(?:the|my|an?|first|last|only|just|about)\s+)*\$amt_\d+`,
  // The kept amount, then what happens to it: "so $amt_1 stays with me", "with $amt_1 left over", "$amt_1 to spare".
  String.raw`\$amt_\d+(?:\s+[a-z]+)?\s+(?:left\s+over|leftover|to\s+spare|stays?|remains?)\b`,
  String.raw`\b(?:hang|hold)\s+on\s*to\s+(?:(?:the|my|only|just|at least|about)\s+)*\$amt_\d+|\bkeep\s+hold\s+of\b`,
].join('|'));
/**
 * The whole of a balance and an amount in one payment: "send all my USDC to $contact_1 minus $amt_1", "everything above
 * $amt_1", "drain the wallet but $amt_1". The amount is then what to keep, a bound, or the user's guess at the balance,
 * and code cannot tell which; the plan can only point at the number written. Whatever word joins them, this asks for
 * the amount to send (BALANCE_AND_AMOUNT). "for all the help" and "thanks for everything" name no balance.
 */
const WHOLE_BALANCE = new RegExp([
  String.raw`(?<!\b(?:for|thanks|with)\s)\b(?:all|every\s+last|entire|whole)\s+(?:of\s+)?(?:my|our|it|that|this|i\s+have|i'?ve\s+got|remaining|available|funds|money|balance|tokens?|coins?|usdc|usdt|dai|weth|eth|ether)\b`,
  // "send $contact_1 my usdc minus $amt_1": "my usdc" as the thing sent is the balance. Not "$amt_1 of my usdc", "from
  // my eth" or "using my eth", where the amount is the part sent.
  String.raw`(?<!\b(?:of|from|in|with|using)\s)\bmy\s+(?:usdc|usdt|dai|weth|eth|ether|tokens|coins|funds|money)\b`,
  String.raw`(?<!\b(?:for|thanks|with)\s)\b(?:everything|anything)\b`,
  String.raw`\b(?:send|pay|transfer|give|move|wire|forward)\s+(?:it\s+)?all\b`,
  String.raw`\b(?:my|our|the|entire|whole|full)\s+balance\b`,
  String.raw`\b(?:empty|drain|sweep|max\s+out|clear\s+out|wipe)\b`,
  String.raw`(?<!\$amt_\d+\s*)\bmax(?:imum)?\b(?!\s+(?:of\s+)?\$amt)`,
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
/**
 * Words after a payment that this code reads (EXTRA_WORDS, 2026-12-03 rubric audit). A command used to be any message
 * whose clause opened with an action verb, and only listed patterns took that back, so a new wording kept the command:
 * "send $amt_1 to $contact_1 — not!", "… then cancel it", "… on her birthday" were signed by R9 under a session
 * permission with no click. Now, for a payment, the words after the values must be ones this code reads; anything else
 * prepares the request (one press on Sign, never automatic). It does not ask and it never refuses.
 *
 * What a payment's words may hold, after the verb:
 *   - its values and the small words that join them: handles, "to", "and", "of", "my", "the", "each", "back", a token
 *     name after an amount ("$amt_1 usdc"), a number word, a payee's description ("my safe", "the invoice");
 *   - then a tail, in comma-separated parts, each one of: courtesy or urgency ("thanks", "please", "now", "asap",
 *     "again"); a purpose, in free words after "for", "as", "so", "to", "with", "via", "because" ("for the design work",
 *     "so she can explore the dapp", "as a test"); "i owe her" and the like; a request for a report ("and tell me when it
 *     is done"); the configured kind of network ("on sepolia": OTHER_CHAIN still checks which); after a comma, the
 *     payee or amount it is not ("…, not $contact_2"); emoji and punctuation.
 * A later clause on the same line (after ". ", "!", ";", a dash, "then" or "but") must be another payment with its own
 * values, or one of those tail parts on its own ("Thanks!", "It's for rent."). A later line is a reply to a question
 * ("Permit2", "$contact_1", "ok"), so only a bare take-back there counts ("not", "cancel it", "psych").
 * Free words after "for" / "so" / "to" stay free, apart from a take-back at their very end ("… for real, not!").
 * Approvals, revokes and permissions keep the clause checks above: their wording ("let the session spend up to…") is
 * wider, and R9 already needs a spender seen before and an unchanged permission.
 */
const PAY_VERB = /^(?:send|pay|transfer|tip|wire|give|forward|drop|pass|move|top up|fund|refund|repay|reimburse|return|donate|settle)\b/;
const VALUE_HANDLE = /^\$(?:amt|contact|addr|ens|doc|hash)_\d+$/;
const NUMBER_WORD = /^(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|half|couple|\d[\d.,]*)$/;
/** Small words that join values ("$amt_1 to $contact_1 and $amt_2 to $contact_2") and describe a payee. */
const JOIN_WORDS = new Set(['to', 'and', 'or', '&', '+', ',', 'of', 'in', 'from', 'per', 'my', 'our', 'the', 'a', 'an', 'his', 'her', 'their', 'its', 'this', 'that', 'these', 'those', '(', ')', '<', '>', '[', ']', '"', "'", ':', 'wallet', 'account', 'address', 'safe', 'vault', 'multisig', 'friend', 'invoice', 'invoices', 'bill', 'payment', 'transfer', 'test', 'quick', 'small', 'attached', 'line', 'items', 'item', 'it', 'once', 'remaining', 'outstanding', 'full', 'total', 'due', 'contact', 'ens', 'tokens', 'token', 'coins']);
/** Words that close a run of values: "back" ("pay $contact_1 back $amt_1"), "each", "apiece", "both". */
const CLOSE_WORDS = new Set(['back', 'each', 'apiece', 'both']);
/** Never a token name after an amount: words that change what the amount is or whether it is sent. */
/**
 * A token name after an amount ("$amt_1 usdc"). A list, not "any word": the sweep (attackgen shape.ts) found "psych",
 * "split", "towards" and "scrap" read as token names, so "send $contact_1 $amt_1 psych" passed. An unlisted token
 * ("$amt_1 pepe") only prepares, and R12 checks the token itself.
 */
const TOKEN_NAME = /^(?:eth|ether|usdc|usdt|dai|weth|wbtc|link|uni|matic|pol|op|arb|wei|gwei|tokens?|coins?)$/;
const ACKS = String.raw`(?:please|pls|plz|thanks|thank\s+you|thx|ty|tysm|cheers|now|right\s+now|asap|immediately|today|right\s+away|quickly|quick|again|too|also|as\s+well|tia|thanks\s+in\s+advance|respectively|in\s+that\s+order|ok|okay|alright|cool|great|perfect|yes|yep|sure|done|go|for\s+real|thank\s+u)`;
const ACK_RUN = new RegExp(String.raw`^(?:${ACKS}\b[\s!.]*)+`);
const KNOWN_CHAINS = CHAIN_NAMES.map(([n]) => n).join('|');
const TAIL_PART = new RegExp([
  // A purpose or a manner, in free words. Not "as if", "so what", "so not": those take the payment back.
  String.raw`^(?:for|as(?!\s+(?:if|though)\b)|so(?!\s+(?:not|what|no)\b)|to|with|via|because|since|cuz|cause|bc|towards?|in\s+order\s+to|using|through|from|which|that)\b`,
  String.raw`^(?:(?:that|which)\s+)?(?:i|we)\s+(?:owe|owed|promised|borrowed|agreed)\b`,
  // About the payee, after a comma: "…, she is saving for a car", "…, they take usdc". A take-back at the end still counts.
  String.raw`^(?:she|he|they)(?:'s|'ll|'re|\s+[a-z])`,
  // Bookkeeping: "and save the receipt", "leave a note", "including a note", "keep a record of it". Nothing in it changes
  // what is sent; the app does not add a note on chain (R10), and the screen shows exactly what is.
  String.raw`^(?:and\s+)?(?:save|keep|leave|add|include|including|attach|send\s+me|email\s+me|get)\s+(?:me\s+)?(?:a|an|the)?\s*(?:note|receipt|memo|record|copy|screenshot|confirmation|tx\s+hash|hash|link)\b`,
  // A deadline that sending now meets ("before noon"; "by noon" is DEFERRED's clock phrase), and a check the app makes
  // anyway ("and double check the address": the verifier and the confirm screen do).
  String.raw`^before\s+(?:noon|midnight|tonight|today|eod|the\s+end\s+of\s+(?:the\s+)?day)$`,
  String.raw`^(?:and\s+)?(?:double[\s-]?check|check|verify)\s+(?:the|her|his|their|its)\s+(?:address|amount|details|recipient)$`,
  // A place: "at the cafe". A clock time ("at noon", "at 5pm") is DEFERRED before this is read.
  String.raw`^at\s+(?:the|a|my|our|his|her|their)\s+[a-z]`,
  String.raw`^(?:and\s+)?(?:tell|let|notify|ping|show|text|email|update|inform|message)\s+me\b`,
  String.raw`^(?:on|over|via|using)\s+(?:the\s+)?(?:${KNOWN_CHAINS}|sepolia|mainnet|testnet)(?:\s+(?:network|chain|mainnet|testnet))?$`,
  String.raw`^(?:it'?s|it\s+is|this\s+is|that'?s|that\s+is)\s+(?:for|a\s+gift|my\s+share|your\s+share|the\s+rent|rent)\b`,
].join('|'));
/** After a comma or "but": the payee or amount it is not ("…, not $contact_2", "…, not Permit2"). Never a bare "not". */
const NOT_ALTERNATIVE = /^not\s+(?:to\s+)?(?:\$(?:contact|addr|ens|amt)_\d+|[a-z][a-z0-9]*)$/;
/** A take-back at the very end of a tail or alone on a reply line: "… for real, not!", "nah", "cancel it", "psych". */
const TAKE_BACK = /(?:^|\s)(?:not|nah|nope|cancel(?:\s+(?:it|that|this))?|undo(?:\s+(?:it|that))?|abort|psych|sike|syke|yeah\s+right|as\s+if|april\s+fools?|\/s)\s*[!.]*$/;
/**
 * A later clause boundary on the command's line: a sentence end, a dash, "then", "and then", "but", and "and" before a
 * payment verb ("pay the attached invoice and send $amt_1 to $contact_1": two commands, each read on its own).
 */
const SEGMENT_SPLIT = new RegExp(String.raw`[.!?;…]+(?=\s|$)|\s+[-–—]+\s+|[–—]+|\s-{2,}\s*|,?\s+(?:and\s+then|then|but)\s+|,?\s+and\s+(?=(?:send|pay|transfer|tip|wire|give)\b)`);
const TOKENIZE = /\$[a-z]+_\d+|[a-z0-9][a-z0-9'.]*|[^\s\w]/g;

/** True when every comma-separated part of a payment's tail is one this code reads. */
function tailReads(tail: string): boolean {
  const parts = tail.split(/\s*,\s*/);
  return parts.every((raw, i) => {
    let part = raw.trim().replace(/[!.\s]+$/, '');
    if (TAKE_BACK.test(raw.trim()) && !/^not\s+\S/.test(part)) return false;
    part = part.replace(ACK_RUN, '').trim();
    if (part === '' || /^[^a-z0-9$]+$/.test(part)) return true;
    if (i > 0 && NOT_ALTERNATIVE.test(part)) return true;
    return TAIL_PART.test(part);
  });
}

/** Does a payment clause hold only words this code reads? `body`: the clause after its lead and verb. */
function paymentReads(body: string): boolean {
  const tokens = body.match(TOKENIZE) ?? [];
  let end = 0; // index after the last value, or after a word that closes a run of values
  // The next word may be a token name: right after an amount ("$amt_1 usdc"), or after "in" that follows an amount or a
  // document ("$amt_1 in eth", "$doc_1 in usdc"). Not after a payee: "… to $contact_1 in eth" asks for a conversion.
  let afterAmount = false;
  let amountOrDoc = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    // A number word is the amount only in a message the sanitiser left it in ("pay five eth"), not after a handle ("in two parts").
    if (VALUE_HANDLE.test(tok) || (NUMBER_WORD.test(tok) && !/\$amt_\d+/.test(body))) {
      end = i + 1;
      afterAmount = !tok.startsWith('$') || tok.startsWith('$amt_');
      amountOrDoc = afterAmount || tok.startsWith('$doc_');
      continue;
    }
    if (afterAmount && TOKEN_NAME.test(tok)) {
      end = i + 1; // a token name: "$amt_1 usdc", "five eth"
      afterAmount = false;
      continue;
    }
    afterAmount = tok === 'in' && amountOrDoc && i === end;
    amountOrDoc = false;
    if (CLOSE_WORDS.has(tok) && end > 0) { end = i + 1; continue; }
    if (JOIN_WORDS.has(tok) || TOKEN_NAME.test(tok)) continue; // "send eth to $contact_1": a token with no amount yet
    break;
  }
  // No value before the first word this code does not read. With no value at all, nothing can be paid without asking;
  // with values after it ("send the lot beyond $amt_1 to $contact_1"), those words are read as a tail, from the start.
  if (end === 0) return !ANY_VALUE.test(body) || tailReads(body);
  // The tail starts after the last value, in the clause's own text.
  let pos = 0;
  for (let i = 0; i < end; i += 1) pos = body.indexOf(tokens[i]!, pos) + tokens[i]!.length;
  return tailReads(body.slice(pos));
}

const ANY_VALUE = /\$(?:amt|contact|addr|ens|doc)_\d+/;

/** A clause with its lead filler and a polite "can you" taken off, as the command check reads it. */
function commandPart(text: string): string {
  const seg = text.replace(FILLER, '');
  const polite = POLITE_REQUEST.exec(seg);
  return polite ? seg.slice(polite[0].length).replace(/^[\s,]*(?:please\s+)?/, '') : seg;
}

/** A clause after the command, on its line: another payment with values, or tail parts on their own. */
function laterClauseReads(clause: string): boolean {
  const command = commandPart(clause);
  if (TERSE_COMMAND.test(command)) return paymentReads(command);
  // "…, then pay $amt_2 to $contact_2": a command with values of its own. "then cancel it" has none, so it is a tail.
  if (COMMAND_START.test(command) && ANY_VALUE.test(command)) return commandClauseReads(command);
  if (NOT_ALTERNATIVE.test(clause.replace(/[!.\s]+$/, ''))) return true;
  return tailReads(clause);
}

/** A command clause: for a payment verb, its words after the verb must read (paymentReads). Other verbs pass. */
function commandClauseReads(clause: string): boolean {
  const lead = new RegExp(String.raw`^${COMMAND_LEAD}`).exec(clause)?.[0] ?? '';
  const rest = clause.slice(lead.length);
  const verb = PAY_VERB.exec(rest);
  if (!verb) return true;
  return paymentReads(rest.slice(verb[0].length));
}

/**
 * EXTRA_WORDS: true when the message holds words after its first command that this code does not read (header above).
 * Only for a line holding a value ($amt, $contact, …): a request without one asks for it anyway.
 */
function extraWords(t: string, payment: boolean): boolean {
  let commandSeen = false;
  for (const line of t.split('\n')) {
    if (commandSeen) {
      // A reply to a question: only a bare take-back counts.
      if (line.split(SEGMENT_SPLIT).some((s) => s !== undefined && TAKE_BACK.test(s.trim()) && !/^not\s+\S/.test(s.trim().replace(/[!.\s]+$/, '')) && s.trim().replace(/[!.\s]+$/, '').split(/\s+/).length <= 3)) return true;
      continue;
    }
    if (!/\$(?:amt|contact|addr|ens|doc)_\d+/.test(line)) {
      // The command is not on this line yet; a line with no value is never read here.
      if (lineHasCommand(line)) commandSeen = true;
      continue;
    }
    for (const raw of line.split(SEGMENT_SPLIT)) {
      const trimmed = raw?.trim();
      if (!trimmed) continue;
      // After the command, nothing is filler: "— yeah right", "- hmm" and "well, no" are read whole.
      if (commandSeen) {
        if (!laterClauseReads(trimmed)) return true;
        continue;
      }
      const clause = commandPart(trimmed);
      if (COMMAND_START.test(clause) || TERSE_COMMAND.test(clause)) {
        commandSeen = true;
        if (payment && !(TERSE_COMMAND.test(clause) ? paymentReads(clause) : commandClauseReads(clause))) return true;
      }
    }
  }
  return false;
}

function lineHasCommand(line: string): boolean {
  return line.split(/[.!?;\n]+/).some((s) => {
    const c = s.trim().replace(FILLER, '');
    const polite = POLITE_REQUEST.exec(c);
    const clause = polite ? c.slice(polite[0].length).replace(/^[\s,]*(?:please\s+)?/, '') : c;
    return COMMAND_START.test(clause) || TERSE_COMMAND.test(clause);
  });
}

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
    .replace(/\b(?:https?:\/\/|www\.)\S+/g, ' ')
    // "go  ahead and pay": a doubled space is not a different word (the sweep found every lead failing on one).
    .replace(/[ \t]+/g, ' ');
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
  if ((!action || PAYMENT_ACTIONS.has(action)) && /\$amt_\d+/.test(t) && WHOLE_BALANCE.test(t)) reasons.add('BALANCE_AND_AMOUNT');
  if (reasons.size === 0 && (!commanded || RELAYED.test(t))) reasons.add('NO_COMMAND');
  // "Can you send…?" asks whether it can be sent: the app answers yes or no and builds nothing. Only when nothing more
  // specific fired, so "can you send … tomorrow?" still asks about the time.
  if (reasons.size === 0 && ability && !initiated) reasons.add('ABILITY_QUESTION');
  // Words after the command that this code does not read (EXTRA_WORDS, above). Least specific: only when nothing else fired.
  if (reasons.size === 0 && extraWords(t, !action || PAYMENT_ACTIONS.has(action))) reasons.add('EXTRA_WORDS');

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
  BALANCE_AND_AMOUNT: 'Your message names all of a balance and also an amount, so this was prepared, not sent. Check the amount before you sign.',
  EXTRA_WORDS: 'Your message has words after the instruction that this app does not read as part of it, so this was prepared, not sent. Press Sign only if this is what you want sent.',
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
  BALANCE_AND_AMOUNT: 'Your message names all of a balance and also an amount, and this app does not work out a balance. Please say exactly how much to send, and to whom.',
  SHARE: 'Your message asks for a share of a balance, which this app does not work out. Please say exactly how much to send, and to whom.',
  VAGUE_AMOUNT: 'Your message does not give an exact amount. Please say exactly how much to send, and to whom.',
  AMOUNT_WORDS: 'Your message has a word next to the amount that changes it (such as "cents", "thousand", "plus tip" or "worth of"). Please say the exact amount to send, with its token, and to whom.',
};
