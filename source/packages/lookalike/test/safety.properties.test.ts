// Property tests for look-alike checks the Stryker run showed no test depends on (docs/testing.md): removing one left
// every test green. Each property states what the check guarantees, for every generated input.
//   domains.ts  punycode decodes as the URL standard does, and a malformed label is left as written; a non-host is null
//               and never throws; a known or trusted site (or a subdomain of one) is never flagged
//   index.ts    of several near look-alikes, the address sharing the most characters is named
import { domainToASCII } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KNOWN_DAPP_DOMAINS, checkDomain, extractDomains, normaliseHost } from '../src/domains.ts';
import { findLookalike, findNearLookalike } from '../src/index.ts';

const RUNS = { numRuns: 80 };
const letters = (chars: string, min: number, max: number) => fc.array(fc.constantFrom(...chars), { minLength: min, maxLength: max }).map((c) => c.join(''));
const ascii = letters('abcdefghijklmnopqrstuvwxyz0123456789', 1, 10);
/** Lower-case letters that IDNA leaves as they are (no mapping, no normalisation change). */
const unicode = letters('\u0430\u0431\u0432\u0433\u0434\u0435\u0436\u0437\u0438\u043A\u043B\u043C\u043D\u043E\u043F\u0440\u0441\u0442\u0443\u0444\u0445\u0446\u0447\u0448\u044D\u044E\u044F\u03B1\u03B2\u03B3\u03B4\u03B5\u03B6\u03B7\u03B8\u03B9\u03BA\u03BB\u03BC\u03BD\u03BE\u03BF\u03C0\u03C1\u03C4\u03C5\u03C6\u03C7\u03C8\u03C9éèüöñçåøęłž', 1, 6);

describe('normaliseHost', () => {
  it('decodes punycode labels to what the URL standard encoded', () => {
    fc.assert(fc.property(ascii, unicode, ascii, fc.constantFrom('com', 'org', 'xyz'), (pre, uni, post, tld) => {
      const label = `${pre}${uni}${post}`;
      const encoded = domainToASCII(`${label}.${tld}`);
      fc.pre(encoded.startsWith('xn--'));
      expect(normaliseHost(encoded)).toBe(`${label}.${tld}`);
    }), { numRuns: 150 });
  });

  it('leaves a malformed punycode label as written', () => {
    fc.assert(fc.property(ascii, fc.constantFrom('!', '_', '~', '*', 'é'), ascii, (a, bad, b) => {
      const label = `xn--${a}${bad}${b}`;
      expect(normaliseHost(`${label}.com`)).toBe(`${label}.com`);
    }), RUNS);
  });

  it('is null for anything that is not a dotted host name: no dot, a leading dot or an empty label', () => {
    fc.assert(fc.property(ascii, ascii, fc.constantFrom<'none' | 'lead' | 'double'>('none', 'lead', 'double'), (a, b, how) => {
      const raw = how === 'none' ? a : how === 'lead' ? `.${a}.${b}` : `${a}..${b}`;
      expect(normaliseHost(raw)).toBeNull();
      expect(checkDomain(raw)).toBeNull();
    }), RUNS);
  });

  it('extractDomains never fails on text naming "www.<tld>", which normalises to no host', () => {
    fc.assert(fc.property(fc.constantFrom('com', 'org', 'io', 'xyz', 'finance'), fc.array(ascii, { maxLength: 3 }), (tld, words) => {
      expect(() => extractDomains(`${words.join(' ')} see www.${tld} and ${words.join('.')}`)).not.toThrow();
    }), RUNS);
  });
});

describe('checkDomain never flags a known or trusted site', () => {
  const known = fc.constantFrom(...KNOWN_DAPP_DOMAINS.map((k) => k.domain));
  const casing = fc.constantFrom((s: string) => s, (s: string) => s.toUpperCase(), (s: string) => `${s}.`, (s: string) => `www.${s}`);

  it('a known site, any subdomain of it, in any casing or with a trailing dot, is never a look-alike', () => {
    fc.assert(fc.property(known, fc.array(ascii, { maxLength: 2 }), casing, (d, subs, cased) => {
      expect(checkDomain(cased([...subs, d].join('.')))).toBeNull();
    }), RUNS);
  });

  it('a look-alike host the user trusts (or a subdomain of it) is not flagged; untrusted, it is', () => {
    // A non-generic brand on another suffix is always flagged (OTHER_TLD), so it stands in for any look-alike.
    const brand = fc.constantFrom(...KNOWN_DAPP_DOMAINS.filter((k) => !k.generic).map((k) => k.domain));
    fc.assert(fc.property(brand, fc.constantFrom('xyz', 'app', 'claims', 'gift'), fc.option(ascii, { nil: undefined }), (d, tld, sub) => {
      const fake = `${d.slice(0, d.lastIndexOf('.'))}.${tld}`;
      fc.pre(!KNOWN_DAPP_DOMAINS.some((k) => k.domain === fake));
      const host = sub ? `${sub}.${fake}` : fake;
      expect(checkDomain(host)).not.toBeNull();
      expect(checkDomain(host, { trusted: [fake] })).toBeNull();
      // Trusting one subdomain trusts the whole registrable domain: the site and its other subdomains too.
      expect(checkDomain(host, { trusted: [`app.${fake}`] })).toBeNull();
    }), RUNS);
  });
});

describe('checkDomain reports the strongest reason when several known sites match', () => {
  it('OTHER_TLD beats TYPO beats BRAND_PLUS_WORDS, whatever order the sites are listed in', () => {
    fc.assert(fc.property(fc.stringMatching(/^[bcdfghjkmnpqrstvwz]{5,8}$/), fc.boolean(), fc.boolean(), (brand, flip, withTld) => {
      const host = `${brand}-wallet.io`;
      const plus = { domain: `${brand}.com`, label: 'plus' };
      const typo = { domain: `${brand}-wallxt.io`, label: 'typo' };
      const tld = { domain: `${brand}-wallet.org`, label: 'tld' };
      const known = [plus, typo, ...(withTld ? [tld] : [])];
      const got = checkDomain(host, { known: flip ? known.reverse() : known });
      expect(got?.reason).toBe(withTld ? 'OTHER_TLD' : 'TYPO');
      expect(got?.known.label).toBe(withTld ? 'tld' : 'typo');
    }), { numRuns: 60 });
  });
});

describe('findNearLookalike names the closest of several saved addresses', () => {
  const HEX = '0123456789abcdef';
  const other = (c: string) => HEX[(HEX.indexOf(c) + 1 + (c.charCodeAt(0) % 7)) % 16]!;
  /** An address sharing exactly `pre` leading and `suf` trailing characters with `c`, and nothing else at the ends. */
  const sharing = (c: string, pre: number, suf: number, fill: string) => {
    const mid = [...fill].map((x, i) => (i === 0 ? other(c[pre]!) : i === fill.length - 1 ? other(c[39 - suf]!) : x)).join('');
    return `${c.slice(0, pre)}${mid}${suf ? c.slice(40 - suf) : ''}`;
  };
  const split = fc.constantFrom<[number, number]>([2, 2], [3, 1], [1, 3], [4, 0], [0, 4], [3, 2], [2, 3], [4, 1], [1, 4], [5, 0], [0, 5]);

  it('the saved address sharing the most characters wins; a tie goes to the first saved', () => {
    fc.assert(fc.property(
      letters('123456789abcdef', 5, 5), letters(HEX, 35, 35), split, split, letters(HEX, 40, 40), letters(HEX, 40, 40), fc.boolean(),
      (head, tail, [pa, sa], [pb, sb], fa, fb, swap) => {
        const c = head + tail;
        const A = { label: 'A', address: `0x${sharing(c, pa, sa, fa.slice(0, 40 - pa - sa))}` };
        const B = { label: 'B', address: `0x${sharing(c, pb, sb, fb.slice(0, 40 - pb - sb))}` };
        fc.pre(A.address !== B.address);
        const saved = swap ? [B, A] : [A, B];
        expect(findLookalike(`0x${c}`, saved)).toBeNull();
        const want = pa + sa === pb + sb ? saved[0]!.label : pa + sa > pb + sb ? 'A' : 'B';
        expect(findNearLookalike(`0x${c}`, saved)?.label).toBe(want);
      },
    ), { numRuns: 150 });
  });
});
