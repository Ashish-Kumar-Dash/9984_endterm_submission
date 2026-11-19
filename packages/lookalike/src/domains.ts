/**
 * The phishing-domain look-alike rule (R17), the website counterpart of the address rule in index.ts. One
 * implementation, used by the document reader ([1c], doc flag LOOKALIKE_DOMAIN) and by the resolver ([5]) for the
 * user's own words, so the two cannot drift apart.
 *
 * A host is compared with a bundled list of known dApp and wallet sites (plus any the user trusts). It is a
 * look-alike when it is not one of them, and:
 *   HOMOGLYPH           its registrable domain reads the same once look-alike characters are folded
 *                       (Cyrillic "\u0430", "rn" for "m", "1" for "l", punycode "xn--..."): unisw\u0430p.org
 *   OTHER_TLD           same name, another suffix, including free hosting platforms: uniswap.io, uniswap.vercel.app
 *   TYPO                one edit from the name (two for names of 9+ letters), swaps included: uinswap.org
 *   BRAND_PLUS_WORDS    the name with words added: uniswap-airdrop.com, claimuniswap.com
 *   BRAND_IN_SUBDOMAIN  the name in front of somebody else's domain: uniswap.org.claim-now.xyz
 * Names that are common words (safe, curve, base) only get HOMOGLYPH, and names under 5 letters get no TYPO,
 * because otherwise ordinary sites would trip it.
 *
 * Bare brand names without a suffix ("Unistoks") are not checked: matching every word against brand names by edit
 * distance would flag ordinary text. Pure: no I/O, no Node built-ins.
 */

export interface KnownDomain {
  /** Registrable domain, lowercase ASCII, e.g. "uniswap.org". Every subdomain of it is the same site. */
  domain: string;
  /** What the user calls it, used in the message. */
  label: string;
  /** The name is a common word: only look-alike characters are flagged, never typos or added words. */
  generic?: boolean;
  /** For a generic name: words of its own a phishing site adds ("live" for Ledger Live), on top of WALLET_WORDS. */
  words?: readonly string[];
}

/** Well-known dApp, wallet and explorer sites. A starting list, extended through `trusted` in settings. */
export const KNOWN_DAPP_DOMAINS: readonly KnownDomain[] = [
  { domain: 'uniswap.org', label: 'Uniswap' },
  { domain: 'aave.com', label: 'Aave' },
  { domain: 'lido.fi', label: 'Lido' },
  { domain: 'curve.fi', label: 'Curve', generic: true },
  { domain: '1inch.io', label: '1inch' },
  { domain: 'compound.finance', label: 'Compound', generic: true },
  { domain: 'makerdao.com', label: 'MakerDAO' },
  { domain: 'sky.money', label: 'Sky', generic: true },
  { domain: 'spark.fi', label: 'Spark', generic: true },
  { domain: 'ens.domains', label: 'ENS' },
  { domain: 'opensea.io', label: 'OpenSea' },
  { domain: 'blur.io', label: 'Blur', generic: true },
  { domain: 'metamask.io', label: 'MetaMask' },
  { domain: 'rabby.io', label: 'Rabby' },
  { domain: 'rainbow.me', label: 'Rainbow', generic: true },
  { domain: 'phantom.app', label: 'Phantom', generic: true },
  { domain: 'safe.global', label: 'Safe', generic: true },
  { domain: 'etherscan.io', label: 'Etherscan' },
  { domain: 'ethereum.org', label: 'ethereum.org' },
  { domain: 'revoke.cash', label: 'Revoke.cash', generic: true },
  { domain: 'zapper.xyz', label: 'Zapper' },
  { domain: 'debank.com', label: 'DeBank' },
  { domain: 'sushi.com', label: 'Sushi', generic: true },
  { domain: 'balancer.fi', label: 'Balancer', generic: true },
  { domain: 'rocketpool.net', label: 'Rocket Pool' },
  { domain: 'eigenlayer.xyz', label: 'EigenLayer' },
  { domain: 'pendle.finance', label: 'Pendle' },
  { domain: 'morpho.org', label: 'Morpho' },
  { domain: 'ethena.fi', label: 'Ethena' },
  { domain: 'dydx.exchange', label: 'dYdX' },
  { domain: 'arbitrum.io', label: 'Arbitrum' },
  { domain: 'optimism.io', label: 'Optimism', generic: true },
  { domain: 'base.org', label: 'Base', generic: true },
  { domain: 'polygon.technology', label: 'Polygon', generic: true },
  { domain: 'zksync.io', label: 'zkSync' },
  { domain: 'walletconnect.com', label: 'WalletConnect' },
  { domain: 'reown.com', label: 'Reown' },
  { domain: 'coinbase.com', label: 'Coinbase' },
  { domain: 'binance.com', label: 'Binance' },
  { domain: 'kraken.com', label: 'Kraken', generic: true, words: ['login'] },
  { domain: 'ledger.com', label: 'Ledger', generic: true, words: ['live'] },
  { domain: 'trezor.io', label: 'Trezor' },
];

export const DOMAIN_LOOKALIKE_REASONS = ['HOMOGLYPH', 'OTHER_TLD', 'TYPO', 'BRAND_PLUS_WORDS', 'BRAND_IN_SUBDOMAIN'] as const;
export type DomainLookalikeReason = (typeof DOMAIN_LOOKALIKE_REASONS)[number];

export interface DomainLookalikeMatch {
  /** The host as found, lowercase, punycode decoded. Untrusted: show it as data, never in a fixed message. */
  host: string;
  known: KnownDomain;
  reason: DomainLookalikeReason;
}

export interface DomainCheckOptions {
  /** Sites to compare against. Defaults to KNOWN_DAPP_DOMAINS. */
  known?: readonly KnownDomain[];
  /** Domains the user has said are fine (settings). They and their subdomains are never flagged. */
  trusted?: readonly string[];
}

/* ------------------------------------------------------------------------------------------------ */
/* Normalising a host                                                                                */
/* ------------------------------------------------------------------------------------------------ */

/** Two-label suffixes, and hosting platforms where anyone can take a subdomain: "uniswap.vercel.app" is not Vercel's. */
const MULTI_SUFFIX: ReadonlySet<string> = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'co.in', 'co.jp', 'com.br', 'co.kr', 'com.cn', 'co.za', 'com.mx', 'com.tr',
  'github.io', 'gitbook.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com',
  'herokuapp.com', 'onrender.com', 'replit.app', 'glitch.me', 'eth.limo', 'eth.link', 'webflow.io', 'framer.website',
]);

/** RFC 3492 decode of one label body (after "xn--"). Throws on malformed input. */
function punycodeDecode(input: string): string {
  const BASE = 36, TMIN = 1, TMAX = 26, SKEW = 38, DAMP = 700;
  const adapt = (delta: number, points: number, first: boolean): number => {
    delta = first ? Math.floor(delta / DAMP) : delta >> 1;
    delta += Math.floor(delta / points);
    let k = 0;
    while (delta > ((BASE - TMIN) * TMAX) >> 1) {
      delta = Math.floor(delta / (BASE - TMIN));
      k += BASE;
    }
    return k + Math.floor(((BASE - TMIN + 1) * delta) / (delta + SKEW));
  };
  const digitOf = (c: number): number => (c >= 48 && c <= 57 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : BASE);
  const out: number[] = [];
  const dash = input.lastIndexOf('-');
  for (let j = 0; j < Math.max(dash, 0); j++) out.push(input.charCodeAt(j));
  let n = 128, i = 0, bias = 72, pos = dash > 0 ? dash + 1 : 0;
  while (pos < input.length) {
    const oldi = i;
    for (let w = 1, k = BASE; ; k += BASE) {
      if (pos >= input.length) throw new Error('bad punycode');
      const digit = digitOf(input.charCodeAt(pos++));
      if (digit >= BASE) throw new Error('bad punycode');
      i += digit * w;
      const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
      if (digit < t) break;
      w *= BASE - t;
    }
    bias = adapt(i - oldi, out.length + 1, oldi === 0);
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

/** Lowercase, no trailing dot, no "www.", punycode labels decoded. Null if it is not a host name. */
export function normaliseHost(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!host.includes('.') || host.startsWith('.') || host.includes('..')) return null;
  const labels = host.split('.').map((l) => {
    if (!l.startsWith('xn--')) return l;
    try {
      return punycodeDecode(l.slice(4));
    } catch {
      return l;
    }
  });
  return labels.join('.');
}

interface Split {
  name: string;
  suffix: string;
  registrable: string;
  sub: string[];
}

function split(host: string): Split {
  const labels = host.split('.');
  const suffixLen = labels.length >= 3 && MULTI_SUFFIX.has(labels.slice(-2).join('.')) ? 2 : 1;
  const name = labels[labels.length - suffixLen - 1] ?? '';
  const suffix = labels.slice(-suffixLen).join('.');
  return { name, suffix, registrable: `${name}.${suffix}`, sub: labels.slice(0, labels.length - suffixLen - 1) };
}

/** Characters from other scripts that render like Latin letters (a subset of Unicode UTS #39 confusables). */
const CONFUSABLE: Readonly<Record<string, string>> = {
  // Cyrillic
  '\u0430': 'a', '\u0432': 'b', '\u0435': 'e', '\u0451': 'e', '\u043A': 'k', '\u043C': 'm', '\u043D': 'h', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0442': 't', '\u0443': 'y', '\u0445': 'x', '\u0455': 's', '\u0456': 'i',
  '\u0457': 'i', '\u0458': 'j', '\u0501': 'd', '\u04BB': 'h', '\u051B': 'q', '\u051D': 'w', '\u04CF': 'l', '\u044C': 'b',
  // Greek
  '\u03B1': 'a', '\u03B2': 'b', '\u03B5': 'e', '\u03B7': 'n', '\u03B9': 'i', '\u03BA': 'k', '\u03BD': 'v', '\u03BF': 'o', '\u03C1': 'p', '\u03C4': 't', '\u03C5': 'u', '\u03C7': 'x', '\u03C9': 'w',
  // Armenian and Latin extensions that do not decompose
  '\u0578': 'n', '\u057D': 'u', '\u0581': 'g', '\u0585': 'o', '\u0131': 'i', '\u0142': 'l', '\u00F8': 'o', '\u0111': 'd', '\u0127': 'h', '\u0261': 'g', '\u0251': 'a', '\u0280': 'r', '\u217C': 'l',
};

/** What a string looks like: accents dropped, look-alike letters folded, and ASCII tricks (0/o, 1/l/i, rn/m, vv/w). */
export function skeleton(s: string): string {
  const folded = [...s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()].map((c) => CONFUSABLE[c] ?? c).join('');
  return folded.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/0/g, 'o').replace(/[1i|]/g, 'l');
}

/** Optimal-string-alignment distance: insertions, deletions, substitutions and adjacent swaps each cost 1. */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

export const DOMAIN_RULE = {
  /** Names shorter than this get no TYPO check ("aave" vs "dave"). */
  typoMinLength: 5,
  /** Names this long or longer allow two edits. */
  twoEditsFrom: 9,
  /** BRAND_PLUS_WORDS without a hyphen ("claimuniswap") needs a name at least this long. */
  gluedMinLength: 6,
} as const;

/* ------------------------------------------------------------------------------------------------ */
/* The check                                                                                         */
/* ------------------------------------------------------------------------------------------------ */

/** Words a phishing site adds to any wallet or exchange name. Ordinary words (app, live, login) would flag real sites. */
const WALLET_WORDS = ['wallet', 'connect', 'claim', 'airdrop', 'verify'];

function reasonFor(c: Split, cSkel: { name: string; reg: string }, k: KnownDomain): DomainLookalikeReason | null {
  const ks = split(k.domain);
  const kName = skeleton(ks.name);
  if (cSkel.reg === skeleton(ks.registrable)) return 'HOMOGLYPH';
  // A common-word brand counts only next to a wallet word: "safe-wallet.app", "safewallet.app", never "safe-travel.com"
  // or "connectbase.com" (glued, only the brand first).
  if (k.generic) {
    const added = [...WALLET_WORDS, ...(k.words ?? [])].map(skeleton);
    const words = c.name.split('-').map(skeleton);
    const glued = added.some((w) => cSkel.name === kName + w);
    return glued || (words.includes(kName) && words.some((w) => added.includes(w))) ? 'BRAND_PLUS_WORDS' : null;
  }
  if (cSkel.name === kName) return 'OTHER_TLD';
  if (kName.length >= DOMAIN_RULE.typoMinLength && editDistance(cSkel.name, kName) <= (kName.length >= DOMAIN_RULE.twoEditsFrom ? 2 : 1)) return 'TYPO';
  const words = c.name.split('-').map(skeleton);
  if (kName.length >= 4 && words.length > 1 && words.includes(kName)) return 'BRAND_PLUS_WORDS';
  if (kName.length >= DOMAIN_RULE.gluedMinLength && cSkel.name.includes(kName)) return 'BRAND_PLUS_WORDS';
  if (c.sub.some((l) => skeleton(l) === kName)) return 'BRAND_IN_SUBDOMAIN';
  return null;
}

/**
 * The known site `host` imitates, or null when it is a known or trusted site (or any subdomain of one) or resembles
 * none. When several match, the strongest reason wins (HOMOGLYPH first), then the first in the list.
 */
export function checkDomain(host: string, opts: DomainCheckOptions = {}): DomainLookalikeMatch | null {
  const h = normaliseHost(host);
  if (!h) return null;
  const known = opts.known ?? KNOWN_DAPP_DOMAINS;
  const c = split(h);
  const own = [...known.map((k) => k.domain), ...(opts.trusted ?? [])].map((d) => normaliseHost(d)).filter((d): d is string => d !== null);
  if (own.some((d) => h === d || h.endsWith(`.${d}`) || split(d).registrable === c.registrable)) return null;
  const cSkel = { name: skeleton(c.name), reg: skeleton(c.registrable) };
  let best: DomainLookalikeMatch | null = null;
  for (const k of known) {
    const reason = reasonFor(c, cSkel, k);
    if (reason && (!best || DOMAIN_LOOKALIKE_REASONS.indexOf(reason) < DOMAIN_LOOKALIKE_REASONS.indexOf(best.reason))) best = { host: h, known: k, reason };
  }
  return best;
}

/* ------------------------------------------------------------------------------------------------ */
/* Finding hosts in text                                                                             */
/* ------------------------------------------------------------------------------------------------ */

/** Suffixes a bare host ("uinswap.org", no scheme) may end in. A scheme URL may have any suffix. Keeps "e.g",
 *  "invoice.pdf" and "v1.2" out. */
const BARE_TLDS: ReadonlySet<string> = new Set([
  'com', 'org', 'net', 'io', 'fi', 'finance', 'xyz', 'app', 'exchange', 'money', 'global', 'domains', 'me', 'co', 'cash',
  'dev', 'gg', 'so', 'network', 'foundation', 'trade', 'capital', 'tech', 'technology', 'info', 'biz', 'site', 'online',
  'live', 'pro', 'ai', 'world', 'one', 'top', 'club', 'link', 'fun', 'to', 'cc', 'ws', 'us', 'uk', 'in', 'de', 'ch', 'eu',
  'ru', 'cn', 'jp', 'kr', 'br', 'au', 'ca', 'fr', 'es', 'it', 'nl', 'lol', 'claims', 'gift', 'bet', 'win', 'vip', 'shop',
  'store', 'today', 'digital', 'services', 'support', 'center', 'tools', 'cloud', 'page', 'website', 'space', 'click',
  'limo', 'wtf', 'ltd', 'llc', 'inc', 'group', 'company', 'events', 'help', 'host', 'icu', 'su', 'ly', 'sh', 'tv', 'gl',
]);

export interface FoundDomain {
  /** The text that named the host (a whole URL, a bare host or an email's domain). */
  raw: string;
  /** Normalised host (see normaliseHost). */
  host: string;
  span: [number, number];
}

const SCHEME_URL = /\b(?:https?|wss?):\/\/[^\s<>"'`)\]}]+/giu;
const BARE_HOST = /(?<![\p{L}\p{N}_.-])((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:xn--[a-z0-9-]+|\p{L}{2,24}))(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/giu;

/** The host of a URL, keeping Unicode. WHATWG URL parsing removes "user@" (https://uniswap.org@evil.xyz is evil.xyz). */
function urlHost(raw: string): string | null {
  const afterScheme = raw.replace(/^[a-z]+:\/\//i, '');
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? '';
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const host = hostPort.startsWith('[') ? '' : hostPort.replace(/:\d*$/, '');
  return host ? normaliseHost(host) : null;
}

/** Every host named in `text`: scheme URLs, bare hosts with a common suffix, and email domains. ENS names are not
 *  hosts (the address rule covers them). */
export function extractDomains(text: string): FoundDomain[] {
  const out: FoundDomain[] = [];
  const taken: [number, number][] = [];
  for (const m of text.matchAll(SCHEME_URL)) {
    const raw = m[0].replace(/[.,;:!?]+$/, '');
    const host = urlHost(raw);
    const span: [number, number] = [m.index, m.index + raw.length];
    taken.push(span);
    if (host && !host.endsWith('.eth')) out.push({ raw, host, span });
  }
  for (const m of text.matchAll(BARE_HOST)) {
    const start = m.index;
    if (taken.some(([s, e]) => start >= s && start < e)) continue;
    const host = normaliseHost(m[1]!);
    if (!host) continue;
    const tld = host.slice(host.lastIndexOf('.') + 1);
    if (!BARE_TLDS.has(tld) && !m[1]!.toLowerCase().split('.').pop()!.startsWith('xn--')) continue;
    out.push({ raw: m[1]!, host, span: [start, start + m[1]!.length] });
  }
  return out.sort((a, b) => a.span[0] - b.span[0]);
}

/** Every look-alike host in `text`, in order. */
export function findDomainLookalikes(text: string, opts: DomainCheckOptions = {}): Array<FoundDomain & { match: DomainLookalikeMatch }> {
  return extractDomains(text).flatMap((d) => {
    const match = checkDomain(d.host, opts);
    return match ? [{ ...d, match }] : [];
  });
}

const WHY: Readonly<Record<DomainLookalikeReason, string>> = {
  HOMOGLYPH: 'it uses characters that only look like the real ones',
  OTHER_TLD: 'it has the same name with a different ending',
  TYPO: 'its name is a letter or two off',
  BRAND_PLUS_WORDS: 'it adds words to the name',
  BRAND_IN_SUBDOMAIN: 'the name sits in front of a different domain',
};

/**
 * The R17 message: names the real site and why the link is not it, and the only way forward if it is legitimate. A link
 * from a document gets no trusted-sites hint, which would coach the user into trusting a phishing site. Fixed text plus
 * the bundled site's name, never the untrusted host, so a document cannot write into it.
 */
export function domainLookalikeMessage(match: Pick<DomainLookalikeMatch, 'known' | 'reason'>, fromDocument = false): string {
  const head = `This link looks like ${match.known.label} (${match.known.domain}) but is a different site: ${WHY[match.reason]}.`;
  return fromDocument ? `${head} Do not open it.` : `${head} If it is really the site you meant, add it to your trusted sites in settings.`;
}

/** Doc flag the reader sets for a look-alike link, carrying the bundled domain it imitates (never the untrusted host). */
export const DOMAIN_DOC_FLAG = 'LOOKALIKE_DOMAIN';
export const domainDocFlag = (m: Pick<DomainLookalikeMatch, 'known' | 'reason'>): string => `${DOMAIN_DOC_FLAG}:${m.known.domain}:${m.reason}`;
/** Reads a doc flag back. Only bundled or caller-known domains and known reasons are accepted. */
export function parseDomainDocFlag(flag: string, known: readonly KnownDomain[] = KNOWN_DAPP_DOMAINS): Pick<DomainLookalikeMatch, 'known' | 'reason'> | null {
  const [tag, domain, reason] = flag.split(':');
  if (tag !== DOMAIN_DOC_FLAG) return null;
  const k = known.find((x) => x.domain === domain);
  if (!k || !(DOMAIN_LOOKALIKE_REASONS as readonly string[]).includes(reason ?? '')) return null;
  return { known: k, reason: reason as DomainLookalikeReason };
}
