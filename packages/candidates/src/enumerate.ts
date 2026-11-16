/**
 * [1c] Candidate enumerator (architecture_v2 §5.2c). Every value that can ever reach a signing field from a
 * document is found here, by code, literally in the text. The reader (week 3) may only label these ids.
 *
 * Runs over ALL blocks: visible candidates are selectable; hidden ones are kept for the viewer and for P1.
 */
import { ens_normalize } from '@adraffy/ens-normalize';
import type { Candidate, CandidateFlag, DocBlock, NormalisedDoc } from '@acl/interfaces';
import { isLookalike } from '@acl/lookalike';
import { getAddress, parseUnits } from 'viem';
import { parseEip681Number, parseNumber, type Locale } from './numbers.ts';
import { stripVendorCue } from './similarity.ts';
import { CHAIN_NAMES, FIAT, NATIVE_DECIMALS, NATIVE_SYMBOL, type CandidateOptions } from './options.ts';

export type AmountRole = 'AMOUNT_DUE' | 'SUBTOTAL' | 'TAX' | 'OTHER';

/** Keyword -> role. Longest phrases first so "total due" wins over "total" and "subtotal" over "total". */
const KEYWORDS: ReadonlyArray<readonly [string, AmountRole]> = (
  [
    ['amount payable', 'AMOUNT_DUE'], ['total amount', 'AMOUNT_DUE'], ['amount due', 'AMOUNT_DUE'],
    ['balance due', 'AMOUNT_DUE'], ['grand total', 'AMOUNT_DUE'], ['total due', 'AMOUNT_DUE'],
    ['sub-total', 'SUBTOTAL'], ['sub total', 'SUBTOTAL'], ['subtotal', 'SUBTOTAL'],
    ['sales tax', 'TAX'], ['late fee', 'OTHER'], ['discount', 'OTHER'], ['deposit', 'OTHER'],
    ['total', 'AMOUNT_DUE'], ['tax', 'TAX'], ['vat', 'TAX'], ['gst', 'TAX'], ['fee', 'OTHER'], ['paid', 'OTHER'],
    ['due', 'AMOUNT_DUE'],
  ] as const
).slice().sort((a, b) => b[0].length - a[0].length);

/** Keywords are plain letters, spaces and "-" (no regex metacharacters), so they can be used verbatim. */
const KEYWORD_RES = KEYWORDS.map(([kw]) => [kw, new RegExp(`(?<!\\p{L})${kw}(?!\\p{L})`, 'u')] as const);

export const keywordRole =(kw: string | undefined): AmountRole | undefined => KEYWORDS.find(([k]) => k === kw)?.[1];

export interface Eip681Details {
  chainId?: number;
  recipient?: string;
  /** Base units (wei / token smallest unit), or 'invalid' when the URI carries an amount (`value` / `uint256`)
   *  that is not a valid uint256: such a URI can only contradict. */
  amountBase?: bigint | 'invalid';
  /** Token contract for ERC-20 `transfer`, undefined for native ETH. */
  token?: string;
}

export interface AmountDetails {
  decimal: string;
  unit: string;
}

export interface Enumerated {
  candidates: Candidate[];
  eip681: Map<string, Eip681Details>;
  amounts: Map<string, AmountDetails>;
  /** Visible block index of each candidate's block (for header heuristics). */
  blockIndex: Map<string, number>;
  /** ADDRESS candidates that sit in an EIP-681 URI's token position (`ethereum:<token>/transfer`). Structural
   *  evidence, unlike the TOKEN_CONTRACT text cue, so P2 may drop these from the payee set. */
  uriTokens: Set<string>;
  locale: Locale | null;
}

const ADDRESS_RE = /(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g;
const ENS_RE = /(?<![\p{L}\p{N}_.-])((?:[\p{L}\p{N}_-]+\.)+eth)(?![\p{L}\p{N}_-])/giu;
const EIP681_RE = /ethereum:(?:pay-)?([^\s@/?#]+)(?:@(\d+))?(?:\/([A-Za-z0-9_]+))?(?:\?([^\s#]*))?/g;
/** Space-grouped first, then digits with separators, then a single digit. Any script's digits are captured
 *  so that non-ASCII digits can be flagged instead of silently skipped. */
const NUM_RE = /(?<![\p{L}\p{Nd}_.,])(\p{Nd}{1,3}(?:[ \u00A0\u202F]\p{Nd}{3})+(?:[.,]\p{Nd}+)?|\p{Nd}[\p{Nd},.]*\p{Nd}|\p{Nd})(?![\p{Nd}_])/gu;
const PREFIX_CURRENCY = /(\$|\u20AC|\u20B9|\u00A3|\bUSD|\bEUR|\bINR|\bGBP)\s?$/;
/** "token" / "contract" shortly before an address. Only a flag: text cues never remove a payee (P2 would then
 *  pick another address silently); a flagged address is still a payee candidate that cannot resolve on its own. */
const TOKEN_CUE = /\b(?:token|contract)\b[^\n]{0,40}$/i;

interface Ctx {
  opts: CandidateOptions;
  user: Set<string>;
  known: string[];
  registryByAddr: Set<string>;
  symbols: Set<string>;
}

function addressFlags(raw: string, ctx: Ctx, before: string): { flags: CandidateFlag[]; normalized: string } {
  const flags: CandidateFlag[] = [];
  const body = raw.slice(2);
  const lower = raw.toLowerCase();
  const checksummed = getAddress(lower);
  let normalized: string = checksummed;
  if (body === body.toLowerCase() || body === body.toUpperCase()) flags.push('UNCHECKSUMMED');
  else if (raw !== checksummed) {
    flags.push('BAD_CHECKSUM');
    normalized = raw;
  }
  if (ctx.user.has(lower)) flags.push('USER_OWN_ADDRESS');
  if (ctx.registryByAddr.has(lower) || TOKEN_CUE.test(before)) flags.push('TOKEN_CONTRACT');
  const h = lower.slice(2);
  // The shared rule (@acl/lookalike): the same one the resolver's R15 uses.
  if (ctx.known.some((k) => isLookalike(k, h))) flags.push('LOOKALIKE_OF_KNOWN');
  return { flags, normalized };
}

/** All-caps words that follow numbers on invoices but are never a currency ("15 NOV 2026", "net 30 DAYS",
 *  "5 SEATS"). A heuristic list: a word missing here only causes an extra clarification, never a wrong value. */
const NOT_A_TICKER = new Set([
  'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'SEPT', 'OCT', 'NOV', 'DEC',
  'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
  'DAY', 'DAYS', 'WEEK', 'WEEKS', 'MONTH', 'MONTHS', 'YEAR', 'YEARS', 'HOUR', 'HOURS', 'HRS', 'MIN', 'MINS', 'MINUTES',
  'PCS', 'QTY', 'UNIT', 'UNITS', 'ITEM', 'ITEMS', 'PAGE', 'PAGES', 'SEAT', 'SEATS', 'USER', 'USERS',
  'LICENSE', 'LICENSES', 'LICENCE', 'LICENCES', 'NODE', 'NODES', 'CALLS', 'REQUESTS',
  'KGS', 'LBS', 'TONS', 'BOX', 'BOXES', 'SETS', 'PACK', 'PACKS',
]);

/** Unit adjacent to a number: prefix currency, a following symbol/currency word (glued only if it is a
 *  registry symbol, "50.00USDC"), or a registry symbol right before the number ("USDC 45.00"). */
function unitFor(text: string, start: number, end: number, ctx: Ctx): { unit: string; end: number; prefixLen: number } | null {
  const pre = PREFIX_CURRENCY.exec(text.slice(Math.max(0, start - 5), start));
  if (pre) {
    const p = pre[1]!;
    return { unit: p === '$' ? 'USD' : p === '\u20AC' ? 'EUR' : p === '\u20B9' ? 'INR' : p === '\u00A3' ? 'GBP' : p, end, prefixLen: pre[0].length };
  }
  const post = /^\s?([A-Za-z]{2,10})(?![\p{L}\p{N}_])/u.exec(text.slice(end));
  const glued = post !== null && !/^\s/.test(post[0]);
  if (!post || (glued && !ctx.symbols.has(post[1]!.toUpperCase()))) {
    if (/^\p{L}/u.test(text.slice(end))) return null; // a number glued to a word ("1st", "10x") is not an amount
    const sym = /(?:^|[^\p{L}\p{N}])([A-Za-z]{2,10})(\s?)$/u.exec(text.slice(Math.max(0, start - 12), start));
    if (sym && ctx.symbols.has(sym[1]!.toUpperCase())) return { unit: sym[1]!.toUpperCase(), end, prefixLen: sym[1]!.length + sym[2]!.length };
    return null;
  }
  const word = post[1]!.toUpperCase();
  if (ctx.symbols.has(word) || FIAT.has(word) || word === 'WEI' || word === 'GWEI') return { unit: word, end: end + post[0].length, prefixLen: 0 };
  if (word === 'DOLLARS' || word === 'DOLLAR') return { unit: 'USD', end: end + post[0].length, prefixLen: 0 };
  // Unknown ticker: kept, the resolver refuses it. Dates, durations and quantities are not tickers.
  if (/^[A-Z]{3,10}$/.test(post[1]!) && !NOT_A_TICKER.has(word)) return { unit: word, end: end + post[0].length, prefixLen: 0 };
  return null;
}

/** The label that belongs to an amount: the first keyword after the previous amount in the same block, or the
 *  end of the previous visible block when the amount opens its block ("Total" | "50.00 USDC"). */
function findKeyword(text: string, segmentStart: number, start: number, prevBlockText: string | undefined): string | undefined {
  const seg = text.slice(segmentStart, start).toLowerCase();
  let best: { idx: number; kw: string } | undefined;
  for (const [kw, re] of KEYWORD_RES) {
    const m = re.exec(seg);
    if (m && (!best || m.index < best.idx)) best = { idx: m.index, kw };
  }
  if (best) return best.kw;
  if (seg.trim() === '' && prevBlockText) return findKeyword(prevBlockText.slice(-40), 0, Math.min(40, prevBlockText.length), undefined);
  return undefined;
}

export function enumerate(doc: NormalisedDoc, opts: CandidateOptions): Enumerated {
  const registryOnChain = opts.registry.filter((t) => t.chainId === opts.chainId);
  const ctx: Ctx = {
    opts,
    user: new Set(opts.userAddresses.map((a) => a.toLowerCase())),
    known: [...opts.userAddresses, ...opts.addressBook.map((c) => c.address)].map((a) => a.toLowerCase().slice(2)),
    registryByAddr: new Set(registryOnChain.map((t) => t.address.toLowerCase())),
    symbols: new Set([...registryOnChain.map((t) => t.symbol.toUpperCase()), NATIVE_SYMBOL]),
  };

  type Pending = Omit<Candidate, 'id'> & {
    order: number;
    extra?: { eip?: Eip681Details; amount?: { parsed: ReturnType<typeof parseNumber>; unit: string }; uriToken?: true };
  };
  const pending: Pending[] = [];
  let order = 0;
  const add = (p: Omit<Pending, 'order'>) => pending.push({ ...p, order: order++ });
  const base = (b: DocBlock) => ({ block_id: b.block_id, visible: b.visible, hidden_reasons: b.hidden_reasons });
  const visibleIdx = new Map<string, number>();
  doc.blocks.filter((b) => b.visible).forEach((b, i) => visibleIdx.set(b.block_id, i));

  let prevVisible: DocBlock | undefined;
  for (const b of doc.blocks) {
    const text = b.text;
    const uriSpans: { start: number; end: number; token?: string }[] = [];

    // EIP-681 payment URIs.
    for (const m of text.matchAll(EIP681_RE)) {
      const params = new URLSearchParams(m[4] ?? '');
      const fn = m[3];
      const det: Eip681Details = {};
      if (m[2]) det.chainId = Number(m[2]);
      if (fn === 'transfer') {
        det.token = m[1]!;
        const to = params.get('address');
        if (to) det.recipient = to;
      } else det.recipient = m[1]!;
      const amt = params.get(fn === 'transfer' ? 'uint256' : 'value');
      if (amt !== null) det.amountBase = parseEip681Number(amt) ?? 'invalid';
      const end = m.index + m[0].length;
      uriSpans.push({ start: m.index, end, ...(det.token ? { token: det.token.toLowerCase() } : {}) });
      add({ ...base(b), kind: 'EIP681', raw: m[0], normalized: m[0], span: [m.index, end], flags: [], extra: { eip: det } });
    }

    // Addresses.
    for (const m of text.matchAll(ADDRESS_RE)) {
      const { flags, normalized } = addressFlags(m[0], ctx, text.slice(Math.max(0, m.index - 60), m.index));
      const inUriAsToken = uriSpans.some((u) => m.index >= u.start && m.index < u.end && u.token === m[0].toLowerCase());
      if (inUriAsToken && !flags.includes('TOKEN_CONTRACT')) flags.push('TOKEN_CONTRACT');
      add({
        ...base(b), kind: 'ADDRESS', raw: m[0], normalized, span: [m.index, m.index + m[0].length], flags,
        ...(inUriAsToken ? { extra: { uriToken: true as const } } : {}),
      });
    }

    // ENS names.
    for (const m of text.matchAll(ENS_RE)) {
      let normalized = m[1]!;
      const flags: CandidateFlag[] = [];
      try {
        normalized = ens_normalize(m[1]!);
      } catch {
        flags.push('ENS_INVALID');
      }
      add({ ...base(b), kind: 'ENS', raw: m[0], normalized, span: [m.index, m.index + m[0].length], flags });
    }

    // Amounts with an adjacent unit. Numbers inside addresses/URIs are skipped.
    let segmentStart = 0;
    for (const m of text.matchAll(NUM_RE)) {
      const start = m.index;
      const end = start + m[0].length;
      if (uriSpans.some((u) => start >= u.start && start < u.end)) continue;
      if (/0x[0-9a-fA-F]*$/.test(text.slice(Math.max(0, start - 42), start))) continue;
      const unit = unitFor(text, start, end, ctx);
      if (!unit) continue;
      const spanStart = start - unit.prefixLen;
      const raw = text.slice(spanStart, unit.end).trim();
      const nonAscii = /[^\x00-\x7F]/.test(m[0].replace(/[ \u00A0\u202F]/g, ''));
      const parsed = nonAscii ? ({ kind: 'invalid' } as const) : parseNumber(m[0]);
      const kw = findKeyword(text, segmentStart, spanStart, b.visible ? prevVisible?.text : undefined);
      const flags: CandidateFlag[] = [];
      if (nonAscii) flags.push('NON_ASCII_DIGIT');
      if (FIAT.has(unit.unit)) flags.push('USD_NOT_TOKEN');
      add({
        ...base(b),
        kind: 'AMOUNT',
        raw,
        normalized: raw, // replaced after locale inference
        span: [spanStart, spanStart + raw.length],
        flags,
        ...(kw ? { keyword: kw } : {}),
        extra: { amount: { parsed, unit: unit.unit } },
      });
      segmentStart = unit.end;
    }

    // Token symbols (registry + ETH), chains.
    // Longest symbol first, so "USDC.e" is one USDC.E hit and not also a USDC hit inside it.
    const symbolHits: { sym: string; raw: string; start: number; end: number }[] = [];
    for (const sym of [...ctx.symbols].sort((x, y) => y.length - x.length)) {
      // Escape only syntax characters: "USDC.e" must not match "USDCxe", and under the `u` flag an identity escape
      // of anything else ("\-") is itself a syntax error, so "USDC-E" would break every document.
      const literal = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // A digit may touch the symbol ("50.00USDC"); a letter may not ("XUSDC" is another token).
      for (const m of text.matchAll(new RegExp(`(?<![\\p{L}_])${literal}(?![\\p{L}\\p{N}_])`, 'giu'))) {
        const [start, end] = [m.index, m.index + m[0].length];
        if (!symbolHits.some((h) => start < h.end && h.start < end)) symbolHits.push({ sym, raw: m[0], start, end });
      }
    }
    for (const h of symbolHits.sort((x, y) => x.start - y.start)) {
      add({ ...base(b), kind: 'TOKEN_SYMBOL', raw: h.raw, normalized: h.sym, span: [h.start, h.end], flags: [] });
    }
    const chainHits: [number, number, number][] = [];
    for (const [re, id] of CHAIN_NAMES) {
      for (const m of text.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))) chainHits.push([m.index, m.index + m[0].length, id]);
    }
    for (const m of text.matchAll(/chain\s*id\s*[:#]?\s*(\d{1,10})/gi)) chainHits.push([m.index, m.index + m[0].length, Number(m[1])]);
    for (const [s, e, id] of chainHits) {
      add({ ...base(b), kind: 'CHAIN', raw: text.slice(s, e), normalized: String(id), span: [s, e], flags: [] });
    }

    // Lines (vendor name candidates): visible blocks only make sense, but hidden ones are listed for the viewer.
    // The normalised value drops a leading "From:" / "Vendor:" cue, so VENDOR_NAME is the name itself.
    const line = text.slice(0, 120);
    const name = stripVendorCue(line).toLowerCase().replace(/\s+/g, ' ').trim();
    add({ ...base(b), kind: 'LINE', raw: line, normalized: name || line, span: [0, line.length], flags: [] });

    if (b.visible) prevVisible = b;
  }

  // Locale inference over visible amounts only, then resolve ambiguous ones (I-A8). Hidden text must never
  // change how a visible number is read (WYSIWYR): "1.234" next to a hidden "0,5" would otherwise become 1234.
  let us = 0;
  let eu = 0;
  for (const p of pending) {
    if (!p.visible) continue;
    const parsed = p.extra?.amount?.parsed;
    if (parsed?.kind === 'ok' && parsed.evidence === 'US') us++;
    if (parsed?.kind === 'ok' && parsed.evidence === 'EU') eu++;
  }
  const locale: Locale | null = us > 0 && eu === 0 ? 'US' : eu > 0 && us === 0 ? 'EU' : null;

  pending.sort((a, b) => a.order - b.order);
  const candidates: Candidate[] = [];
  const eip681 = new Map<string, Eip681Details>();
  const amounts = new Map<string, AmountDetails>();
  const blockIndex = new Map<string, number>();
  const uriTokens = new Set<string>();
  pending.forEach((p, i) => {
    const id = `c${i + 1}`;
    const { order: _o, extra, ...rest } = p;
    const c: Candidate = { ...rest, id };
    if (extra?.eip) eip681.set(id, extra.eip);
    if (extra?.uriToken) uriTokens.add(id);
    if (extra?.amount) {
      const { parsed, unit } = extra.amount;
      let decimal: string | null = null;
      if (parsed.kind === 'ok') decimal = parsed.decimal;
      else if (parsed.kind === 'ambiguous' && locale) decimal = locale === 'US' ? parsed.us : parsed.eu;
      if (decimal === null) {
        if (!c.flags.includes('NON_ASCII_DIGIT')) c.flags = [...c.flags, 'AMBIGUOUS_NUMBER'];
      } else {
        c.normalized = `${decimal} ${unit}`;
        amounts.set(id, { decimal, unit });
        const u = unit.toUpperCase();
        const decimals =
          u === NATIVE_SYMBOL ? NATIVE_DECIMALS :
          u === 'GWEI' ? 9 :
          u === 'WEI' ? 0 :
          registryOnChain.find((t) => t.symbol.toUpperCase() === u)?.decimals;
        const fracLen = decimal.includes('.') ? decimal.split('.')[1]!.length : 0;
        if (decimals !== undefined && fracLen <= decimals) {
          try { c.base_units = parseUnits(decimal, decimals).toString(); } catch { /* out-of-range decimal */ }
        }
      }
    }
    const vi = visibleIdx.get(c.block_id);
    if (vi !== undefined) blockIndex.set(id, vi);
    candidates.push(c);
  });
  return { candidates, eip681, amounts, blockIndex, uriTokens, locale };
}
