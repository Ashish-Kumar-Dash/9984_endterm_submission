/**
 * A typed question about the connected account's own balance ("what is my USDC balance?", "how much ETH do I have?"),
 * answered from a chain read in place of the help model (D-044).
 *
 * Only letters, spaces and an apostrophe can match, so a message accepted here cannot carry a secret, an address, an
 * amount or a pasted value: answering it without the sanitiser, the model or the policy loses no check, and nothing
 * is signed. A how-to question ("how do I check my balance?") does not match and still goes to help.
 */

/** The assets asked about, by symbol (upper case); null for every asset the app reads. */
export type BalanceAsk = { assets: string[] | null };

const WORD = "[a-z][a-z']{0,15}";
const LEAD = String.raw`(?:(?:please|hey|ok|so)\s+)?`;
const NOW = String.raw`(?:\s+(?:now|right now|today|currently|left))?`;
const ASK = String.raw`(?:what(?:'s|s| is| are)|show(?: me)?|check|tell me|give me|get|see)`;
const HOLDER = String.raw`(?:wallet|account|token|current|total)`;

/** "what is my USDC balance", "show me my balances", "check my wallet balance", "what's my balance in USDC". */
const ASK_MY = new RegExp(String.raw`^${LEAD}${ASK}\s+(?:is\s+)?my\s+(?:(${WORD})\s+)?(?:${HOLDER}\s+)?balances?(?:\s+(?:of|in|for)\s+(${WORD}))?${NOW}$`);
/** "balance", "my balance", "USDC balance", "my ETH balances". */
const BARE = new RegExp(String.raw`^(?:my\s+)?(?:(${WORD})\s+)?balances?${NOW}$`);
/** "how much USDC do I have", "how much ETH is in my wallet", "how much do I have left". */
const HOW_MUCH = new RegExp(String.raw`^${LEAD}how much(?:\s+(?!(?:do|have|i|is)\b)(${WORD}))?\s+(?:do i have|have i got|i have|is in my (?:wallet|account)|is there in my (?:wallet|account))${NOW}$`);

/** Words in the asset place that mean every asset. */
const EVERYTHING = new Set(['my', 'wallet', 'account', 'token', 'tokens', 'money', 'crypto', 'funds', 'current', 'total', 'all']);
const ETH_WORDS = new Set(['eth', 'ether', 'ethereum']);

/** The balance question in `text`, or null. `symbols` are the tokens the app reads (the network's registry). */
export function balanceQuestion(text: string, symbols: readonly string[]): BalanceAsk | null {
  const t = text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/[?.!]+$/, '').replace(/\s+/g, ' ').trim();
  if (!/^[a-z' ]+$/.test(t)) return null;
  const m = ASK_MY.exec(t) ?? BARE.exec(t) ?? HOW_MUCH.exec(t);
  if (!m) return null;
  const words = [m[1], m[2]].filter((w): w is string => w !== undefined && !EVERYTHING.has(w));
  if (words.length > 1) return null;
  const word = words[0];
  if (word === undefined) return { assets: null };
  if (ETH_WORDS.has(word)) return { assets: ['ETH'] };
  // A word that is not a token the app reads ("my bank balance", "my DAI balance" off the registry) stays with help.
  const known = symbols.find((s) => s.toLowerCase() === word);
  return known ? { assets: [known] } : null;
}

/**
 * Two more account questions answered without the model: the connected account's own address, and a question about
 * someone else's balance, which the app cannot answer (it reads only the connected account). Same letters-only rule as
 * `balanceQuestion`, so "send to my address" or a pasted address never matches and still goes to the pipeline.
 */
export type AccountAsk = 'ADDRESS' | 'OTHERS_BALANCE';

/** "what is my wallet address", "show me my address", "my address". */
const MY_ADDRESS = new RegExp(String.raw`^${LEAD}(?:${ASK}\s+(?:is\s+)?)?my\s+(?:(?:wallet|account|public|ethereum|eth)\s+)?address(?:\s+again)?$`);
/** "what is bob's balance", "what's alice's usdc balance", "how much does bob have". */
const OTHERS = new RegExp(String.raw`^${LEAD}(?:(?:${ASK}\s+(?:is\s+)?)?(${WORD})'s\s+(?:${WORD}\s+)?(?:${HOLDER}\s+)?balances?|how much (?:${WORD}\s+)?does (${WORD}) have)${NOW}$`);

export function accountQuestion(text: string): AccountAsk | null {
  const t = text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/[?.!]+$/, '').replace(/\s+/g, ' ').trim();
  if (!/^[a-z' ]+$/.test(t)) return null;
  if (MY_ADDRESS.test(t)) return 'ADDRESS';
  const m = OTHERS.exec(t);
  const who = m?.[1] ?? m?.[2];
  return who !== undefined && who !== 'my' && who !== 'i' ? 'OTHERS_BALANCE' : null;
}
