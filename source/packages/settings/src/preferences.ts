/**
 * The user's preferences (owner: H2): sentences such as "never pay Morgan 2 any ETH" or "alice gets no ETH, ever",
 * turned into rules the policy engine enforces (R18).
 *
 * How a sentence becomes a rule:
 *   1. Code finds every address and every amount written in the sentence (`extractValues`). The model never copies one.
 *   2. The local model reads the sentence once, under an output grammar built for that sentence (`compileGrammar`). It
 *      can only pick among options code built: a contact from the address book, an address or amount code found, a
 *      token of this network. It cannot write an address, a number or a name.
 *   3. Code checks what the model picked and writes it back in fixed plain words (`draftFrom`, `plainWords`), with a
 *      warning wherever the pick is not supported by the sentence itself. Nothing is enforced yet.
 *   4. The user accepts or discards. Only an accepted rule is stored (`StoredPreference`), and the stored rule, never the
 *      sentence, is what the engine reads (`toEnforced`). The model is not consulted again, so it is never in the
 *      signing path, and existing rules keep working with no model running.
 *
 * Every effect only adds a step or a block, so a mis-read sentence can never loosen a limit or a check.
 */
import { z } from 'zod';
import { getAddress, isAddress, parseUnits } from 'viem';
import { Address, PREFERENCE_EFFECTS, UserPreference } from '@acl/interfaces';
import type { TokenChoice } from './first-run.ts';

export type PreferenceEffect = (typeof PREFERENCE_EFFECTS)[number];

const DECIMAL = /^\d{1,30}(?:\.\d{1,36})?$/;

export const Counterparty = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ANYONE') }),
  /** The address is the contact's when the rule was accepted; the engine also checks the contact's current address. */
  z.strictObject({ kind: z.literal('CONTACT'), contact_id: z.string().min(1).max(64), label: z.string().min(1).max(64), address: Address }),
  z.strictObject({ kind: z.literal('ADDRESS'), address: Address }),
]);
export type Counterparty = z.infer<typeof Counterparty>;

/** A rule as it is stored and shown: what the user accepted. */
export const PreferenceRule = z
  .strictObject({
    effect: z.enum(PREFERENCE_EFFECTS),
    counterparty: Counterparty,
    /** A token symbol of the network ('ETH', 'USDC'), or ANY. */
    asset: z.union([z.literal('ANY'), z.string().regex(/^[A-Z0-9]{1,11}$/)]),
    /** In whole units of `asset`, as written ("0.5"); null for any amount. */
    above: z.string().regex(DECIMAL).nullable(),
  })
  .superRefine((r, ctx) => {
    if (r.above !== null && r.asset === 'ANY') ctx.addIssue({ code: 'custom', path: ['above'], message: 'an amount needs a token' });
  });
export type PreferenceRule = z.infer<typeof PreferenceRule>;

export const StoredPreference = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,24}$/),
  /** The sentence it came from, kept so the user can see why the rule exists. */
  text: z.string().min(1).max(300),
  rule: PreferenceRule,
  added_at: z.string().max(40),
});
export type StoredPreference = z.infer<typeof StoredPreference>;

export const PreferencesFile = z.strictObject({ version: z.literal('UP.v1'), rules: z.array(StoredPreference).max(64) });
export type PreferencesFile = z.infer<typeof PreferencesFile>;

export interface PreferenceContact {
  contact_id: string;
  label: string;
  address: string;
}
export type PreferenceToken = Pick<TokenChoice, 'token' | 'symbol' | 'decimals'>;

/* ------------------------------------------------------------------------------------------------------------------ */
/* 1. Values in the sentence, found by code                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

export interface Extracted {
  /** Checksummed, in the order they appear. */
  addresses: string[];
  /** Decimal strings as written, in the order they appear. */
  amounts: string[];
}

const ADDRESS_IN_TEXT = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Lower case, look-alike forms folded, everything but letters and digits removed: "Morgan 2" and "morgan2" agree. */
export const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Addresses and amounts written in the sentence. A contact's name is taken out first, so the 2 in "Morgan 2" is never
 * read as an amount; so are addresses, so their digits are not either. Amounts must be written in digits ("0.5", "100").
 */
export function extractValues(sentence: string, contacts: readonly PreferenceContact[]): Extracted {
  const addresses = [...new Set([...sentence.matchAll(ADDRESS_IN_TEXT)].map((m) => m[0]).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))];
  let rest = sentence.replace(ADDRESS_IN_TEXT, ' ');
  // Longest names first, so "Morgan 22" is removed before "Morgan 2" could match inside it.
  for (const c of [...contacts].sort((a, b) => b.label.length - a.label.length)) {
    // _ reads as a space, as in the sanitiser: "Morgan 2" names Morgan_2.
    const words = c.label.trim().split(/[\s_]+/).map(escapeRe).join('[\\s_]*');
    if (words) rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, 'giu'), ' ');
  }
  const amounts = [...new Set([...rest.matchAll(/(?<![\p{L}\p{N}.,])(\d+(?:\.\d+)?)(?![\d.,]\d)/gu)].map((m) => m[1]!).filter((d) => DECIMAL.test(d)))];
  return { addresses, amounts };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* 2. What the model may answer                                                                                        */
/* ------------------------------------------------------------------------------------------------------------------ */

export interface CompileOptions {
  counterparty: string[];
  asset: string[];
  above: string[];
}

export function compileOptions(ex: Extracted, contacts: readonly PreferenceContact[], tokens: readonly PreferenceToken[]): CompileOptions {
  return {
    counterparty: ['ANYONE', ...contacts.map((_, i) => `contact_${i + 1}`), ...ex.addresses.map((_, i) => `address_${i + 1}`)],
    asset: ['ANY', ...new Set(tokens.map((t) => t.symbol.toUpperCase()))],
    above: ['NONE', ...ex.amounts.map((_, i) => `amount_${i + 1}`)],
  };
}

/** The output schema for this sentence: every field is an enum of options code built (select, don't generate). */
export function compileGrammar(o: CompileOptions) {
  const e = (xs: string[]) => z.enum(xs as [string, ...string[]]);
  return z.strictObject({
    rules: z.array(z.strictObject({ effect: z.enum(PREFERENCE_EFFECTS), counterparty: e(o.counterparty), asset: e(o.asset), above: e(o.above) })).max(8),
  });
}
export type ModelAnswer = z.infer<ReturnType<typeof compileGrammar>>;

export const COMPILE_SYSTEM_PROMPT = `You turn one sentence a wallet user wrote about their own payments into rules. Reply with JSON only.

Each rule has:
- effect: BLOCK when the user never wants such a payment (never, don't, no, stop, block, must not, gets nothing, not allowed).
  CONFIRM_TWICE when the user wants to be asked again, warned, or to double-check before paying.
- counterparty: who receives the money. ANYONE when the sentence does not limit it to a person or address. Otherwise
  the option whose contact name or address the sentence means, even if it is spelt differently ("morgan2", "Alice's").
- asset: the token the sentence names. "ether", "eth" and "ethereum" mean ETH. ANY when no token is named.
- above: NONE when the rule applies to any amount ("any", "at all", "anything", "ever"). Otherwise the amount option the
  sentence uses as a threshold ("more than", "over", "above", "bigger than").

One rule per person when the sentence names several people. Use only the options listed. If the sentence is not about
restricting or double-checking payments, reply {"rules": []}. Never invent a rule the sentence does not ask for.`;

/** The model's input. The sentence is the user's own words; values are listed by option id only. */
export function compileMessages(sentence: string, o: CompileOptions, ex: Extracted, contacts: readonly PreferenceContact[]) {
  const lines = [
    `Sentence: """${sentence.replace(/"""/g, '"')}"""`,
    '',
    'counterparty options:',
    '- ANYONE: anyone at all',
    ...contacts.map((c, i) => `- contact_${i + 1}: contact named "${c.label}"`),
    ...ex.addresses.map((a, i) => `- address_${i + 1}: the address ${a.slice(0, 6)}…${a.slice(-4)} written in the sentence`),
    '',
    `asset options: ${o.asset.join(', ')}`,
    '',
    'above options:',
    '- NONE: any amount',
    ...ex.amounts.map((d, i) => `- amount_${i + 1}: ${d}`),
  ];
  return [
    { role: 'system' as const, content: COMPILE_SYSTEM_PROMPT },
    { role: 'user' as const, content: lines.join('\n') },
  ];
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* 3. Checking the model's answer, in code                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

export interface DraftRule {
  rule: PreferenceRule;
  /** Fixed wording of what the rule does. */
  plain: string;
  /** Where the sentence does not support a pick: shown next to the rule before the user accepts it. */
  warnings: string[];
}
export interface Draft {
  text: string;
  rules: DraftRule[];
  /** Why the sentence gave no usable rule, or why a rule the model proposed was dropped. */
  problems: string[];
}

const ALIASES: Record<string, string[]> = { ETH: ['eth', 'ether', 'ethereum', 'ethers'], WETH: ['weth', 'wrapped ether'], USDC: ['usdc', 'usd coin'], USDT: ['usdt', 'tether'], DAI: ['dai'] };

/** Is the token named in the sentence (its symbol or a usual name, as a whole word)? */
function namesAsset(sentence: string, symbol: string): boolean {
  const names = ALIASES[symbol] ?? [symbol.toLowerCase()];
  return names.some((n) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(n)}(?![\\p{L}\\p{N}])`, 'iu').test(sentence));
}

/** Does the sentence name this contact? Spacing, case and a possessive don't matter ("morgan2", "Alice's"). */
export function namesContact(sentence: string, label: string): boolean {
  const s = squash(sentence);
  const l = squash(label);
  if (l.length > 0 && s.includes(l)) return true;
  // Every word of a multi-word name, in any order ("Bob_Smith" in "smith, bob").
  const words = label.toLowerCase().split(/[\s_]+/).map(squash).filter((w) => w.length > 1);
  return words.length > 1 && words.every((w) => s.includes(w));
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** What a rule does, in fixed words. Values come from the rule only, never from the model or the sentence. */
export function plainWords(r: PreferenceRule): string {
  const who = r.counterparty.kind === 'ANYONE' ? 'anyone' : r.counterparty.kind === 'CONTACT' ? `${r.counterparty.label} (${short(r.counterparty.address)})` : r.counterparty.address;
  const what = r.above !== null ? `more than ${r.above} ${r.asset} in one payment` : r.asset === 'ANY' ? 'anything' : `any ${r.asset}`;
  const approvals = r.asset !== 'ETH' ? ' Token approvals count as payments.' : '';
  return r.effect === 'BLOCK' ? `Never send ${what} to ${who}.${approvals}` : `Ask twice before sending ${what} to ${who}.${approvals}`;
}

const sameRule = (a: PreferenceRule, b: PreferenceRule) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The rules the model's answer stands for, checked. `answer` must already have passed `compileGrammar(o)`; anything
 * that does not map to an option is dropped with a problem rather than guessed.
 */
export function draftFrom(sentence: string, answer: ModelAnswer, o: CompileOptions, ex: Extracted, contacts: readonly PreferenceContact[], tokens: readonly PreferenceToken[]): Draft {
  const rules: DraftRule[] = [];
  const problems: string[] = [];
  const usedContacts = new Set<number>();
  const usedAmounts = new Set<number>();
  for (const a of answer.rules) {
    let counterparty: Counterparty;
    const cIdx = /^contact_(\d+)$/.exec(a.counterparty);
    const aIdx = /^address_(\d+)$/.exec(a.counterparty);
    if (a.counterparty === 'ANYONE') counterparty = { kind: 'ANYONE' };
    else if (cIdx && contacts[Number(cIdx[1]) - 1]) {
      const c = contacts[Number(cIdx[1]) - 1]!;
      usedContacts.add(Number(cIdx[1]) - 1);
      counterparty = { kind: 'CONTACT', contact_id: c.contact_id, label: c.label, address: getAddress(c.address) };
    } else if (aIdx && ex.addresses[Number(aIdx[1]) - 1]) counterparty = { kind: 'ADDRESS', address: ex.addresses[Number(aIdx[1]) - 1]! };
    else {
      problems.push('A rule named someone who is not in the options; it was left out.');
      continue;
    }
    const mIdx = /^amount_(\d+)$/.exec(a.above);
    const above = mIdx ? ex.amounts[Number(mIdx[1]) - 1] ?? null : null;
    if (mIdx) usedAmounts.add(Number(mIdx[1]) - 1);
    if (above !== null && a.asset === 'ANY') {
      problems.push(`The amount ${above} has no token. Say which one, for example "more than ${above} ETH".`);
      continue;
    }
    const token = tokens.find((t) => t.symbol.toUpperCase() === a.asset);
    if (above !== null && token) {
      try {
        parseUnits(above, token.decimals);
      } catch {
        problems.push(`${above} has more decimals than ${token.symbol} allows.`);
        continue;
      }
      if ((above.split('.')[1]?.length ?? 0) > token.decimals) {
        problems.push(`${above} has more decimals than ${token.symbol} allows.`);
        continue;
      }
    }
    const parsed = PreferenceRule.safeParse({ effect: a.effect, counterparty, asset: a.asset, above });
    if (!parsed.success) {
      problems.push('A rule did not make sense and was left out.');
      continue;
    }
    const rule = parsed.data;
    if (rules.some((r) => sameRule(r.rule, rule))) continue;

    const warnings: string[] = [];
    if (counterparty.kind === 'CONTACT' && !namesContact(sentence, counterparty.label)) warnings.push(`Your sentence does not name ${counterparty.label}. Check this is who you meant.`);
    if (rule.asset !== 'ANY' && !namesAsset(sentence, rule.asset)) warnings.push(`Your sentence does not name ${rule.asset}. Check this is the token you meant.`);
    if (rule.effect === 'BLOCK' && counterparty.kind === 'ANYONE' && rule.above === null) warnings.push(rule.asset === 'ANY' ? 'This blocks every payment and approval.' : `This blocks every ${rule.asset} payment.`);
    rules.push({ rule, plain: plainWords(rule), warnings });
  }
  // Something the sentence names that no rule uses usually means the model misread it.
  contacts.forEach((c, i) => {
    if (!usedContacts.has(i) && rules.length > 0 && namesContact(sentence, c.label) && squash(c.label).length >= 3) problems.push(`Your sentence names ${c.label}, but no rule below mentions them.`);
  });
  ex.amounts.forEach((d, i) => {
    if (!usedAmounts.has(i) && rules.length > 0) problems.push(`Your sentence has the amount ${d}, but no rule below uses it.`);
  });
  if (rules.length === 0 && problems.length === 0) problems.push('This could not be turned into a rule. Try naming who, which token and, if you want, an amount, for example "never send more than 0.5 ETH to Alice".');
  return { text: sentence, rules, problems };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* 4. What the engine enforces                                                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * The stored rule in the form R18 reads, for the active network. A contact rule covers both the address the user
 * accepted and the contact's current one, so renaming or re-pointing a contact never silently drops a block. Returns
 * null when the rule names a token this network does not have: nothing can be sent in it here.
 */
export function toEnforced(p: StoredPreference, tokens: readonly PreferenceToken[], contacts: readonly PreferenceContact[]): UserPreference | null {
  const r = p.rule;
  const token = r.asset === 'ANY' ? null : tokens.find((t) => t.symbol.toUpperCase() === r.asset);
  if (token === undefined) return null;
  let counterparties: string[] | null = null;
  if (r.counterparty.kind === 'ADDRESS') counterparties = [r.counterparty.address];
  if (r.counterparty.kind === 'CONTACT') {
    const id = r.counterparty.contact_id;
    const now = contacts.find((c) => c.contact_id === id)?.address;
    counterparties = [...new Set([r.counterparty.address, ...(now ? [now] : [])].map((a) => getAddress(a)))];
  }
  return UserPreference.parse({
    id: p.id,
    effect: r.effect,
    counterparties,
    token: token === null ? null : token.token,
    above: r.above === null || token === null ? null : parseUnits(r.above, token.decimals).toString(),
  });
}
