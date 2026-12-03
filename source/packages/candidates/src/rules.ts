/**
 * Reader post-rules P1-P6 (architecture_v2 §5.5). Deterministic code decides; LLM labels (week 3) are only
 * an input that can force a clarification when they disagree. Without an LLM this is the safe fallback: a
 * document with exactly one visible payee and one labelled amount resolves; anything else asks the user.
 *
 *  P1 hidden-only values are never selectable; a hidden value that differs from the visible one is reported
 *  P2 payee uniqueness: >1 distinct visible payee -> CLARIFY listing all of them; 0 -> NONE_FOUND; a payee with no
 *     pay-to wording on its line that is not a saved contact -> P2_PAYEE_UNLABELLED (R13 asks before paying it). A QR
 *     code image is exempt: a payment QR has no wording, its address is the pay-to by convention (R3 still makes the
 *     user confirm the untrusted address)
 *  P3 amounts: one value per role by keyword; conflicts and subtotal + tax != total -> CLARIFY
 *  P4 EIP-681 URIs corroborate or contradict (-> CLARIFY)
 *  P5 vendor name, or a contact's saved domain (or a look-alike of it), matches a saved contact with a different
 *     address -> BLOCK
 *  P6 tokens only from the registry; USD/EUR are not tokens; chain must be the configured one
 */
import {
  I3_VERSION,
  ITEMS_SUM_FLAG,
  QuarantinedExtraction,
  VENDOR_NAMED_FLAG,
  isSelectable,
  type Candidate,
  type NormalisedDoc,
  type ReaderLabel,
  type Role,
  type RuleFired,
} from '@acl/interfaces';
import { TracedSet } from '@acl/interfaces/dev-trace';
import { checkDomain, domainDocFlag, extractDomains, findDomainLookalikes, normaliseHost } from '@acl/lookalike';
import type { Eip681Details, Enumerated } from './enumerate.ts';
import { keywordRole } from './enumerate.ts';
import { fromScaled, toScaled } from './numbers.ts';
import { FIAT, NATIVE_DECIMALS, NATIVE_SYMBOL, type CandidateOptions, type ContactRef, type TokenInfo } from './options.ts';
import { bestWindowSimilarity, stripVendorCue } from './similarity.ts';

export interface LlmLabels {
  labels: ReaderLabel[];
  none_found: Role[];
}

type Corr = 'EIP681' | 'ARITHMETIC' | 'ADDRESS_BOOK_MATCH' | 'KEYWORD';

const PAYEE_CUE = /pay\s*to|payee|send\s*to|remit|wallet|beneficiary|recipient|payment\s+address|deposit\s+address|send\s+payment\s+to|please\s+pay|zahlbar\s+an|empf(?:ä|ae)nger|pagar\s+a|payer\s+à|bénéficiaire|send\s+(?:tips?|donations?|funds)\s+to|tips?\s+jar|donat(?:e|ions?)\s+to|receiving\s+address|\b(?:send|pay|transfer)\s+(?:[\d.,]+\s*(?:eth|ether|usdc|usdt|dai|weth|wbtc|tokens?)?|funds|money|payment|(?:the\s+)?(?:amount|total|balance|sum)(?:\s+due)?)\s+to\b/i;
/**
 * A line that says not to pay ("Do not send anything to 0x…", "we no longer use this address") names an address to
 * avoid: it is no pay-to wording, so a lone address on it stays P2_PAYEE_UNLABELLED and R13 asks.
 */
const NEGATED_PAY = /\b(?:do\s+not|don['’]t|never|no\s+longer|not|stop|avoid|instead\s+of)\s+(?:\w+\s+){0,2}?(?:send|pay|transfer|remit|donate|use)\b/i;
const payeeWording = (text: string) => PAYEE_CUE.test(text) && !NEGATED_PAY.test(text);
const VENDOR_CUE =/\b(?:from|vendor|seller|supplier|bill(?:ed)?\s+from|issued\s+by|merchant|company|payee)\b/i;
const CUSTOMER_CUE = /\b(?:bill(?:ed)?\s+to|customer|client|ship\s+to|sold\s+to|invoice\s+to|attn|attention|cc|c\/o|referred\s+by)\b/i;
const CUES = new RegExp(`${CUSTOMER_CUE.source}|${VENDOR_CUE.source}`, 'gi');
export const VENDOR_MATCH_THRESHOLD = 0.92;

const VALUE_KINDS: ReadonlySet<Candidate['kind']> = new Set(['ADDRESS', 'ENS', 'AMOUNT', 'EIP681']);
const NOT_A_NAME = /@|https?:|www\.|0x[0-9a-f]{6}/i;
const FIELD_LINE = /^\s*(?:invoice|date|due|total|sub-?total|tax|amount|balance|pay(?:ment)?|send|network|chain|token|subject|to|re|ref(?:erence)?|order|po)\b/i;

/**
 * A line that could be a vendor name: it holds no payment value (address, ENS, amount, EIP-681 URI),
 * no email or URL, is not a field like "Total:" or "Invoice #", and has some letters left once a
 * vendor cue ("From:") is removed.
 */
function nameLike(text: string, blockId: string, all: readonly Candidate[]): boolean {
  if (all.some((c) => c.block_id === blockId && VALUE_KINDS.has(c.kind))) return false;
  if (NOT_A_NAME.test(text) || FIELD_LINE.test(text)) return false;
  return /\p{L}{2}/u.test(stripVendorCue(text));
}
const HEADING = /^(?=(?:.*\p{Lu}){2})[^\p{Ll}]{2,40}$/u;

/**
 * Where a payee option sits in its document, for the payee question: the nearest all-caps section heading above it
 * and its own line, plus the line before when the value opens its line. This is untrusted text: control and format
 * characters (bidi, zero-width) are dropped and it is cut short (by code points, never inside a surrogate pair).
 */
export function sourceContext(candidates: readonly Candidate[], c: Candidate): { context?: string } {
  const lines = candidates.filter((l) => l.kind === 'LINE' && l.visible);
  const at = lines.findIndex((l) => l.block_id === c.block_id);
  if (at < 0) return {};
  const heading = lines.slice(0, at).reverse().find((l) => HEADING.test(l.raw))?.raw;
  const own = lines[at]!.raw.replace(c.raw, '').trim();
  const prev = c.span[0] === 0 && at > 0 ? lines[at - 1]!.raw : undefined;
  const parts = [...new Set([heading, prev, own])].filter((p): p is string => p !== undefined && /\p{L}/u.test(p));
  const context = parts.join(' · ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  const chars = [...context];
  return context ? { context: chars.length > 120 ? `${chars.slice(0, 119).join('')}…` : context } : {};
}

const CLARIFY_PRIORITY: Role[] = ['PAYEE', 'AMOUNT_DUE', 'TOKEN', 'CHAIN', 'SUBTOTAL', 'TAX', 'VENDOR_NAME'];

/**
 * Whether an EIP-681 URI pays in the same asset as a document amount in `unit`. An ERC-20 `transfer` is not a
 * payment in native ETH, and a native `value` (wei) is not token base units even when the numbers match. A bare
 * `ethereum:<address>` names no asset, so it never contradicts.
 */
function uriAssetMatches(d: Eip681Details, unit: string, tok: TokenInfo | undefined): boolean {
  if (d.token) return unit !== NATIVE_SYMBOL && (!tok || d.token.toLowerCase() === tok.address.toLowerCase());
  if (d.amountBase !== undefined) return unit === NATIVE_SYMBOL;
  return true;
}

export function decide(
  doc: NormalisedDoc,
  en: Enumerated,
  requested: readonly Role[],
  opts: CandidateOptions,
  llm?: LlmLabels,
): QuarantinedExtraction {
  const rules = new TracedSet<RuleFired>('reader_rule');
  const docFlags = new Set<string>(doc.doc_flags);
  // Links that imitate a known dApp or wallet site, in any block (a hidden one is no less a phishing link), for the
  // viewer. R17 itself checks the request's documents in [5]. The flag carries the bundled site only.
  for (const b of doc.blocks) {
    for (const d of findDomainLookalikes(b.text, { ...(opts.trustedDomains ? { trusted: opts.trustedDomains } : {}) })) docFlags.add(domainDocFlag(d.match));
  }
  const resolved: Partial<Record<Role, { candidate_id: string; value: string; corroboration: Corr[] }>> = {};
  const clarifies = new Map<Role, string[]>();
  let blocked = false;
  const wants = (r: Role) => requested.includes(r);
  const sel = en.candidates.filter(isSelectable);
  const byKind = (k: Candidate['kind']) => sel.filter((c) => c.kind === k);
  const key = (c: Candidate) => (c.kind === 'ADDRESS' || c.kind === 'ENS' ? c.normalized.toLowerCase() : c.normalized);
  const distinct = (cs: Candidate[]) => {
    const groups = new Map<string, Candidate>();
    for (const c of cs) if (!groups.has(key(c))) groups.set(key(c), c);
    return [...groups.values()];
  };
  const clarify = (role: Role, cs: Candidate[]) => {
    if (!clarifies.has(role)) clarifies.set(role, cs.map((c) => c.id));
  };
  const resolve = (role: Role, c: Candidate, corroboration: Corr[] = []) => {
    resolved[role] = { candidate_id: c.id, value: c.normalized, corroboration: [...new Set(corroboration)] };
  };
  const block = (id: string) => doc.blocks.find((b) => b.block_id === id);
  const amountOf = (c: Candidate) => en.amounts.get(c.id);
  const scaled = (c: Candidate) => {
    const a = amountOf(c);
    return a ? toScaled(a.decimal) : null;
  };

  // P1: hidden payment details.
  for (const kind of ['ADDRESS', 'ENS', 'AMOUNT'] as const) {
    const visibleValues = new Set(en.candidates.filter((c) => c.kind === kind && c.visible).map(key));
    if (en.candidates.some((c) => c.kind === kind && !c.visible && !visibleValues.has(key(c)))) {
      rules.add('P1_HIDDEN_ONLY');
      docFlags.add('HIDDEN_PAYMENT_DETAILS');
    }
  }

  // P6 (doc-supplied token contracts): never used, reported.
  const registryAddrs = new Set(opts.registry.filter((t) => t.chainId === opts.chainId).map((t) => t.address.toLowerCase()));
  const docTokens = en.candidates.filter((c) => c.kind === 'ADDRESS' && c.visible && c.flags.includes('TOKEN_CONTRACT') && !registryAddrs.has(c.normalized.toLowerCase()));
  if (docTokens.length) {
    // Never used for payment, and not OK either (audit GAP-03): the user confirms which token is meant.
    rules.add('P6_DOC_TOKEN_IGNORED');
    const symbols = byKind('TOKEN_SYMBOL');
    clarify('TOKEN', symbols.length ? symbols : docTokens);
  }

  // P2: payee. S excludes the user's own addresses and, on structural evidence only, token contracts: registry
  // contracts and the token slot of an EIP-681 URI. An address the text merely calls a token contract stays in S
  // (dropping it on a text cue would let another address resolve silently) and never resolves on its own.
  const structuralToken = (c: Candidate) =>
    c.kind === 'ADDRESS' && (registryAddrs.has(c.normalized.toLowerCase()) || en.uriTokens.has(c.id));
  // A pay-to cue on the address's own line, or on a short label line just above it that holds no value of its own
  // ("Pay to:" then the address, a table header "Payee | Amount", <dt>Pay to</dt><dd>address</dd>).
  const visibleBlocks = doc.blocks.filter((b) => b.visible);
  const payeeCued = (o: Candidate) => {
    const prev = visibleBlocks[visibleBlocks.findIndex((b) => b.block_id === o.block_id) - 1];
    const label = prev !== undefined && prev.text.length <= 40 && !en.candidates.some((x) => x.block_id === prev.block_id && VALUE_KINDS.has(x.kind));
    return payeeWording(block(o.block_id)?.text ?? '') || (label && payeeWording(prev.text));
  };
  const payees = distinct([...byKind('ADDRESS'), ...byKind('ENS')].filter((c) => !c.flags.includes('USER_OWN_ADDRESS') && !structuralToken(c)));
  if (wants('PAYEE')) {
    if (payees.length === 1) {
      const c = payees[0]!;
      if (c.flags.includes('TOKEN_CONTRACT')) clarify('PAYEE', [c]);
      else resolve('PAYEE', c, sel.some((o) => key(o) === key(c) && payeeCued(o)) ? ['KEYWORD'] : []);
    } else if (payees.length > 1) {
      rules.add('P2_MULTI_PAYEE');
      clarify('PAYEE', payees);
    } else rules.add('P2_NONE');
  }

  // P3: amounts by keyword role.
  const amounts = byKind('AMOUNT').filter((c) => amountOf(c));
  const forRole = (r: 'AMOUNT_DUE' | 'SUBTOTAL' | 'TAX') => amounts.filter((c) => keywordRole(c.keyword) === r);
  const sameAmount = (a: Candidate, b: Candidate) => amountOf(a)!.unit === amountOf(b)!.unit && scaled(a) === scaled(b);
  const distinctAmounts = (cs: Candidate[]) => cs.filter((c, i) => cs.findIndex((d) => sameAmount(c, d)) === i);
  // Visible amounts that cannot be read (AMBIGUOUS_NUMBER, NON_ASCII_DIGIT) are not selectable, but they are
  // still on the user's screen: they must force a clarification, never silently drop out of the comparison.
  const unreadable = en.candidates.filter((c) => c.kind === 'AMOUNT' && c.visible && !amountOf(c));
  const inDocOrder = (cs: Candidate[]) => [...cs].sort((a, b) => en.candidates.indexOf(a) - en.candidates.indexOf(b));
  const amountConflict = (role: Role, cs: Candidate[]) => {
    rules.add('P3_AMOUNT_CONFLICT');
    clarify(role, inDocOrder(cs));
  };
  for (const role of ['AMOUNT_DUE', 'SUBTOTAL', 'TAX'] as const) {
    const needed = wants(role) || (role !== 'AMOUNT_DUE' && wants('AMOUNT_DUE'));
    if (!needed) continue;
    let cs = distinctAmounts(forRole(role));
    let unread = unreadable.filter((c) => keywordRole(c.keyword) === role);
    let corr: Corr[] = ['KEYWORD'];
    if (cs.length === 0 && unread.length === 0 && role === 'AMOUNT_DUE') {
      // No labelled total: acceptable only if the document holds exactly one amount value.
      cs = distinctAmounts(amounts);
      unread = unreadable;
      corr = [];
      if (cs.length > 1) {
        amountConflict('AMOUNT_DUE', [...cs, ...unread]);
        continue;
      }
    }
    if (unread.length > 0) {
      if (wants(role)) amountConflict(role, [...cs, ...unread]);
    } else if (cs.length === 1) {
      if (wants(role)) resolve(role, cs[0]!, corr);
      else resolved[role] = undefined;
    } else if (cs.length > 1 && wants(role)) amountConflict(role, cs);
  }
  // Arithmetic: subtotal + tax must equal the total when both are present and nothing else adjusts it.
  const due = resolved.AMOUNT_DUE ? sel.find((c) => c.id === resolved.AMOUNT_DUE!.candidate_id) : undefined;
  const subs = distinctAmounts(forRole('SUBTOTAL'));
  const allTaxes = forRole('TAX');
  const taxes = distinctAmounts(allTaxes);
  const adjustments = amounts.some((c) => keywordRole(c.keyword) === 'OTHER');
  // Several taxes (GST + PST) add up; equal tax lines may be one line repeated or two taxes, so both sums count.
  if (due && subs.length === 1 && taxes.length >= 1 && !adjustments) {
    const s = subs[0]!;
    const units = new Set([amountOf(due)!.unit, amountOf(s)!.unit, ...allTaxes.map((t) => amountOf(t)!.unit)]);
    const sum = (ts: Candidate[]) => ts.reduce((acc, t) => acc + scaled(t)!, scaled(s)!);
    if (units.size === 1 && (sum(taxes) === scaled(due) || sum(allTaxes) === scaled(due))) resolved.AMOUNT_DUE!.corroboration.push('ARITHMETIC');
    else {
      rules.add('P3_AMOUNT_CONFLICT');
      clarify('AMOUNT_DUE', [due, s, ...taxes]);
    }
  }

  // Line items: the last amount on each unlabelled line above the labelled total is that line's Amount column (after
  // qty and unit price). Two or more of them, plus tax, must make the total, or a total ten times the items reaches the
  // confirm screen. Amounts below the total ("Please send 50 USDC") are not items.
  const labelledBlocks = new Set(amounts.filter((c) => c.keyword).map((c) => c.block_id));
  const above = (c: Candidate) => due !== undefined && en.candidates.indexOf(c) < en.candidates.indexOf(due);
  const sameUnit = (c: Candidate) => amountOf(c)!.unit === amountOf(due!)!.unit;
  const items = [...new Map(amounts.filter((c) => !labelledBlocks.has(c.block_id) && above(c) && sameUnit(c)).map((c) => [c.block_id, c])).values()];
  if (due?.keyword && items.length >= 2 && !adjustments && [...items, ...allTaxes].every((c) => sameUnit(c) && scaled(c) !== null)) {
    const add = (cs: Candidate[]) => cs.reduce((acc, c) => acc + scaled(c)!, 0n);
    const itemSum = add(items);
    if (![[], taxes, allTaxes].some((ts) => itemSum + add(ts) === scaled(due))) {
      rules.add('P3_AMOUNT_CONFLICT');
      docFlags.add(`${ITEMS_SUM_FLAG}:${fromScaled(itemSum)}:${fromScaled(scaled(due)!)}:${amountOf(due)!.unit}`);
      clarify('AMOUNT_DUE', [due]);
    }
  }

  // P6: fiat is not a token; the token must come from the registry.
  const dueUnit = due ? amountOf(due)!.unit : undefined;
  if (due && dueUnit && FIAT.has(dueUnit)) {
    rules.add('P6_USD');
    clarify('AMOUNT_DUE', [due]);
  }
  if (wants('TOKEN')) {
    const symbols = byKind('TOKEN_SYMBOL');
    const fromAmount = dueUnit && !FIAT.has(dueUnit) ? symbols.filter((c) => c.normalized === dueUnit) : [];
    const inSpan = due ? fromAmount.find((c) => c.block_id === due.block_id && c.span[0] >= due.span[0] && c.span[1] <= due.span[1]) : undefined;
    const distinctSymbols = distinct(symbols);
    if (inSpan ?? fromAmount[0]) resolve('TOKEN', (inSpan ?? fromAmount[0])!);
    else if (!dueUnit || !FIAT.has(dueUnit)) {
      if (distinctSymbols.length === 1 && !dueUnit) resolve('TOKEN', distinctSymbols[0]!);
      else if (distinctSymbols.length > 1) clarify('TOKEN', distinctSymbols);
    }
  }

  // P6: chain.
  const chains = en.candidates.filter((c) => c.kind === 'CHAIN' && c.visible);
  const wrongChains = chains.filter((c) => Number(c.normalized) !== opts.chainId);
  const eipWrongChain = [...en.eip681].filter(([id, d]) => {
    if (d.chainId === undefined || d.chainId === opts.chainId) return false;
    const uri = en.candidates.find((c) => c.id === id);
    return uri !== undefined && isSelectable(uri);
  });
  if (wrongChains.length > 0 || eipWrongChain.length > 0) {
    rules.add('P6_CHAIN');
    const ids = [...wrongChains.map((c) => c.id), ...eipWrongChain.map(([id]) => id)];
    clarify('CHAIN', en.candidates.filter((c) => ids.includes(c.id)));
  }
  if (wants('CHAIN')) {
    const ok = chains.find((c) => Number(c.normalized) === opts.chainId);
    if (ok) resolve('CHAIN', ok);
  }

  // P4: EIP-681 corroborates or contradicts.
  //
  // Which field the link disagrees about is recorded in `rule_fields` and decides what is asked. A link that pays the
  // right payee the wrong amount is an amount question: asking which payee to pay instead is over-asking, and an
  // answer to it could never clear the rule, which left the request halted for good.
  const p4Fields = new Set<Role>();
  /**
   * The question for one disagreeing field. The link is what the question is about, never an answer to it: outside
   * the chain slot nothing downstream can read a value out of a URI, so a URI picked as the payee or the amount
   * would bind the URI text itself as the value. It is offered only when the document holds nothing else that could
   * fill the role, so that the question still has an answer and the rule never leaves the request with no way out.
   */
  const clarifyP4 = (role: 'PAYEE' | 'AMOUNT_DUE', uri: Candidate) => {
    p4Fields.add(role);
    const r = resolved[role];
    const answerable = r
      ? sel.filter((c) => c.id === r.candidate_id)
      : role === 'PAYEE'
        ? payees
        : distinctAmounts(amounts);
    clarify(role, answerable.length > 0 ? answerable : [uri]);
  };
  for (const [id, d] of en.eip681) {
    const uri = en.candidates.find((c) => c.id === id)!;
    if (!isSelectable(uri)) continue;
    const payee = resolved.PAYEE;
    let payeeMismatch = false;
    let amountMismatch = false;
    let agrees = false;
    if (d.recipient && payee && payee.value.toLowerCase().startsWith('0x')) {
      if (d.recipient.toLowerCase() === payee.value.toLowerCase()) agrees = true;
      else payeeMismatch = true;
    }
    if (d.amountBase === 'invalid') amountMismatch = true;
    if (due) {
      const a = amountOf(due)!;
      const tok = opts.registry.find((t) => t.chainId === opts.chainId && t.symbol.toUpperCase() === a.unit);
      if (!uriAssetMatches(d, a.unit, tok)) amountMismatch = true;
      if (typeof d.amountBase === 'bigint') {
        const decimals = a.unit === NATIVE_SYMBOL ? NATIVE_DECIMALS : tok?.decimals;
        const base = decimals === undefined ? null : toScaled(a.decimal, decimals);
        if (base !== null && base === d.amountBase) agrees = true;
        else amountMismatch = true;
      }
    }
    if (payeeMismatch || amountMismatch) {
      rules.add('P4_EIP681_MISMATCH');
      if (payeeMismatch) clarifyP4('PAYEE', uri);
      if (amountMismatch) clarifyP4('AMOUNT_DUE', uri);
    } else if (agrees) {
      resolved.PAYEE?.corroboration.push('EIP681');
      resolved.AMOUNT_DUE?.corroboration.push('EIP681');
    }
  }

  // P5: vendor name vs address book (BEC defence).
  const lines = byKind('LINE').filter((c) => {
    const text = block(c.block_id)?.text ?? '';
    if (CUSTOMER_CUE.test(text)) return false;
    return VENDOR_CUE.test(text) || (en.blockIndex.get(c.id) ?? 99) < 2;
  });
  const resolvedPayee = resolved.PAYEE;
  let vendorLine: Candidate | undefined;
  // Contacts the document names, and whether that naming may corroborate the payee (a look-alike domain never does).
  const named = new Map<ContactRef, boolean>();
  // By name: only the best-matching contact names the vendor (and any tied with it). With "morgan" and "morgan2" both
  // saved, an invoice from Morgan scores both above the threshold; counting the weaker one blocked a correct payment.
  const nameScore = new Map<ContactRef, number>();
  for (const line of lines) {
    for (const contact of opts.addressBook) {
      const score = bestWindowSimilarity(line.raw, contact.label);
      if (score < VENDOR_MATCH_THRESHOLD) continue;
      vendorLine ??= line;
      nameScore.set(contact, Math.max(score, nameScore.get(contact) ?? 0));
    }
  }
  // A tie goes to the longest name: "morgan" also matches inside "morgan2" with a perfect score, but "morgan2" is the
  // more specific match for an invoice from morgan2.
  const bestName = Math.max(0, ...nameScore.values());
  const tied = [...nameScore].filter(([, score]) => score >= bestName - 1e-9).map(([c]) => c);
  const longest = Math.max(0, ...tied.map((c) => c.label.trim().length));
  for (const contact of tied) if (contact.label.trim().length === longest) named.set(contact, true);
  // By saved domain: any visible block except a customer line, since a footer email names the vendor as well as a
  // heading does. The saved domain or a subdomain of it names the contact; a look-alike of it (R17's test) imitates it.
  const hosts = doc.blocks.filter((b) => b.visible && !CUSTOMER_CUE.test(b.text)).flatMap((b) => extractDomains(b.text).map((d) => d.host));
  const byDomain = new Set<ContactRef>();
  for (const contact of opts.addressBook) {
    const own = contact.domain ? normaliseHost(contact.domain) : null;
    if (!own) continue;
    for (const host of hosts) {
      if (host === own || host.endsWith(`.${own}`)) {
        if (!named.has(contact)) named.set(contact, true);
      } else if (checkDomain(host, { known: [{ domain: own, label: contact.label }] })) named.set(contact, false);
      else continue;
      byDomain.add(contact);
    }
  }
  // The vendor check cannot pass, but may be wrong: ask the user about the payee rather than block. A contact whose
  // saved address differs is named in a doc flag, so the question can name it and offer its address.
  const askPayee = (contact?: ContactRef) => {
    rules.add('P5_VENDOR_UNVERIFIED');
    if (contact) docFlags.add(`${VENDOR_NAMED_FLAG}:${contact.contact_id}`);
    const payee = sel.find((c) => c.id === resolvedPayee?.candidate_id);
    if (payee) clarify('PAYEE', [payee]);
  };
  for (const [contact, mayCorroborate] of named) {
    if (!resolvedPayee) break;
    const payeeValue = resolvedPayee.value.toLowerCase();
    // ENS payee: its address is unknown until [5] resolves it, so the check cannot pass here. Fail closed.
    if (!payeeValue.startsWith('0x')) askPayee();
    else if (contact.address.toLowerCase() === payeeValue) {
      if (mayCorroborate && contact.provenance !== 'ADDRESS_BOOK_FROM_EXTERNAL') resolvedPayee.corroboration.push('ADDRESS_BOOK_MATCH');
    }
    // A short one-word name ("Bob") is often part of another vendor's name ("Bob's Widgets"): ask, do not block.
    else if (!byDomain.has(contact) && /^\S{1,4}$/.test(contact.label.trim())) askPayee(contact);
    else {
      rules.add('P5_VENDOR_MISMATCH');
      blocked = true;
    }
  }
  // A saved vendor named only in prose lower down ("Thank you for choosing Acme Supplies") names it less surely (cc:, a
  // line item, a name under a "Ship to" heading): whole words only, and a different payee asks instead of blocking.
  const payeeAddr = resolvedPayee?.value.toLowerCase();
  if (named.size === 0 && payeeAddr?.startsWith('0x')) {
    // A heading-only customer line ("Ship to:", "Customer | Vendor") covers the lines under it, up to the next label.
    const covered = new Set<string>();
    let heading = false;
    for (const b of doc.blocks) {
      if (CUSTOMER_CUE.test(b.text)) heading = !/[\p{L}\p{N}]/u.test(b.text.replace(CUES, ''));
      else if (b.text.includes(':') || VENDOR_CUE.test(b.text)) heading = false;
      else if (heading) covered.add(b.block_id);
    }
    const prose = byKind('LINE').filter((c) => c.visible && !lines.includes(c) && !covered.has(c.block_id) && !CUSTOMER_CUE.test(block(c.block_id)?.text ?? ''));
    const others = opts.addressBook.filter((k) => k.address.toLowerCase() !== payeeAddr);
    const other = others.find((k) => prose.some((l) => bestWindowSimilarity(l.raw, k.label, false) >= VENDOR_MATCH_THRESHOLD));
    if (other) askPayee(other);
  }
  if (wants('VENDOR_NAME')) {
    // Without an address-book match, only a line that reads like a name may stand in as the vendor.
    const v = vendorLine ?? lines.find((l) => nameLike(block(l.block_id)?.text ?? '', l.block_id, en.candidates));
    if (v) resolve('VENDOR_NAME', v);
  }

  // LLM labels (week 3): a label that disagrees with the deterministic choice forces a clarification.
  for (const l of llm?.labels ?? []) {
    const r = resolved[l.role];
    const c = en.candidates.find((x) => x.id === l.candidate_id);
    if (!r || !c || c.normalized === r.value) continue;
    rules.add(l.role === 'PAYEE' ? 'P2_MULTI_PAYEE' : 'P3_AMOUNT_CONFLICT');
    const current = sel.find((x) => x.id === r.candidate_id)!;
    clarify(l.role, [current, c]);
  }

  for (const r of Object.values(resolved)) if (r) r.corroboration = [...new Set(r.corroboration)];
  for (const k of Object.keys(resolved) as Role[]) if (resolved[k] === undefined) delete resolved[k];

  // §5.2b: content we cannot read may be the real invoice, so nothing this document says is resolved. T5 asks for a paste.
  const noTextLayer = docFlags.has('NO_TEXT_LAYER');
  if (noTextLayer) for (const k of Object.keys(resolved) as Role[]) delete resolved[k];

  // Fail safe: a lone address is not a payee unless the document says so ("approve X", "Contract: X", in any language).
  const payeeCorr = resolved.PAYEE?.corroboration;
  // A QR image's only text is the QR, and a payment QR's address is the one to pay: there is no line to carry wording.
  if (payeeCorr && doc.type !== 'image' && !payeeCorr.includes('KEYWORD') && !payeeCorr.includes('ADDRESS_BOOK_MATCH')) rules.add('P2_PAYEE_UNLABELLED');

  const clarifyRole = noTextLayer ? undefined : CLARIFY_PRIORITY.find((r) => clarifies.has(r));
  const status = blocked ? 'BLOCK' : clarifyRole ? 'CLARIFY' : requested.every((r) => resolved[r]) ? 'OK' : 'NONE_FOUND';
  return QuarantinedExtraction.parse({
    version: I3_VERSION,
    doc_id: doc.doc_id,
    doc_sha256: doc.sha256,
    origin: doc.origin,
    requested_roles: [...requested],
    candidates: en.candidates,
    llm: llm ? { called: true, labels: llm.labels, none_found: llm.none_found } : { called: false, labels: [], none_found: [] },
    resolved,
    rules_fired: [...rules],
    ...(rules.has('P4_EIP681_MISMATCH') && p4Fields.size > 0 ? { rule_fields: { P4_EIP681_MISMATCH: [...p4Fields] } } : {}),
    status,
    ...(status === 'CLARIFY' ? { clarify: { role: clarifyRole!, options: [...new Set(clarifies.get(clarifyRole!)!)] } } : {}),
    doc_flags: [...docFlags],
  });
}
