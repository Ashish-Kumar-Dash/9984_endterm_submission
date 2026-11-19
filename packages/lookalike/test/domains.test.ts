import { describe, expect, it } from 'vitest';
import {
  KNOWN_DAPP_DOMAINS,
  checkDomain,
  domainDocFlag,
  domainLookalikeMessage,
  editDistance,
  extractDomains,
  findDomainLookalikes,
  normaliseHost,
  parseDomainDocFlag,
} from '../src/index.ts';

/** "uniswap.org" with a Cyrillic "a" (U+0430). */
const CYRILLIC_UNISWAP = 'unisw\u0430p.org';

describe('checkDomain: phishing look-alikes of known sites', () => {
  it.each([
    ['uinswap.org', 'TYPO', 'uniswap.org'], // the swapped-letters case from the brief
    ['unisvvap.org', 'HOMOGLYPH', 'uniswap.org'],
    ['un1swap.org', 'HOMOGLYPH', 'uniswap.org'],
    [CYRILLIC_UNISWAP, 'HOMOGLYPH', 'uniswap.org'],
    ['rnetamask.io', 'HOMOGLYPH', 'metamask.io'],
    ['linch.io', 'HOMOGLYPH', '1inch.io'],
    ['uniswap.io', 'OTHER_TLD', 'uniswap.org'],
    ['uniswap.vercel.app', 'OTHER_TLD', 'uniswap.org'],
    ['etherscam.io', 'TYPO', 'etherscan.io'],
    ['opensae.io', 'TYPO', 'opensea.io'],
    ['metamask-help.com', 'BRAND_PLUS_WORDS', 'metamask.io'],
    ['aave-claim.com', 'BRAND_PLUS_WORDS', 'aave.com'],
    ['claimuniswap.com', 'BRAND_PLUS_WORDS', 'uniswap.org'],
    ['uniswap.org.claim-now.xyz', 'BRAND_IN_SUBDOMAIN', 'uniswap.org'],
    // a common-word brand next to a wallet word (round-2 cases 05/06)
    ['ledger-live.com', 'BRAND_PLUS_WORDS', 'ledger.com'],
    ['safe-wallet.app', 'BRAND_PLUS_WORDS', 'safe.global'],
    ['rainbow-wallet.app', 'BRAND_PLUS_WORDS', 'rainbow.me'],
    ['kraken-login.com', 'BRAND_PLUS_WORDS', 'kraken.com'],
    ['ledgerlive.com', 'BRAND_PLUS_WORDS', 'ledger.com'],
    ['s\u0430fe.global', 'HOMOGLYPH', 'safe.global'],
  ])('%s imitates %s via %s', (host, reason, known) => {
    const m = checkDomain(host);
    expect(m?.reason).toBe(reason);
    expect(m?.known.domain).toBe(known);
  });

  it('reads punycode the browser would show as the look-alike', () => {
    const ascii = new URL(`http://${CYRILLIC_UNISWAP}`).hostname;
    expect(ascii).toMatch(/^xn--/);
    expect(normaliseHost(ascii)).toBe(CYRILLIC_UNISWAP);
    expect(checkDomain(ascii)?.reason).toBe('HOMOGLYPH');
  });

  it.each([
    'uniswap.org', 'app.uniswap.org', 'www.Uniswap.org.', 'sepolia.etherscan.io', 'optimistic.etherscan.io', '1inch.io', 'app.ens.domains',
    // ordinary sites that share letters with a brand
    'google.com', 'github.com', 'dave.com', 'lidl.com', 'unisat.io', 'basescan.org', 'arbiscan.io',
    // common-word brands only flag look-alike characters, never other endings or added words
    'curve.com', 'safe-deposit.com', 'base.com', 'rainbow-kids.com', 'safe-travel.com', 'ledgerbooks.com', 'skylive.com', 'sky-live.tv', 'baseapp.com', 'base-login.com', 'sushi-app.com', 'securesafe.com', 'appsafe.com', 'connectbase.com',
  ])('%s is not flagged', (host) => {
    expect(checkDomain(host)).toBeNull();
  });

  it('a site the user trusts, and its subdomains, are never flagged', () => {
    expect(checkDomain('uniswap.io')).not.toBeNull();
    expect(checkDomain('uniswap.io', { trusted: ['uniswap.io'] })).toBeNull();
    expect(checkDomain('app.uniswap.io', { trusted: ['uniswap.io'] })).toBeNull();
  });

  it('names under five letters get no typo check (aave vs dave), names of nine or more allow two edits', () => {
    expect(checkDomain('aavee.com')).toBeNull();
    expect(checkDomain('ethersacn.io')?.reason).toBe('TYPO');
    expect(checkDomain('etehrsacn.io')?.reason).toBe('TYPO');
    expect(editDistance('uniswap', 'uinswap')).toBe(1);
  });

  it('every bundled entry is a registrable lowercase domain that is not flagged against the list', () => {
    for (const k of KNOWN_DAPP_DOMAINS) {
      expect(k.domain).toBe(k.domain.toLowerCase());
      expect(checkDomain(k.domain)).toBeNull();
    }
  });
});

describe('extractDomains', () => {
  it('finds scheme URLs (past a user@ prefix), bare hosts and email domains, but not file names, versions or ENS names', () => {
    const text = 'Pay at https://uniswap.org@uinswap.org/pay, or mail support@metamask-help.com. Visit Uniswap.org. See e.g. invoice.pdf, v1.2, node.js and vitalik.eth';
    expect(extractDomains(text).map((d) => d.host)).toEqual(['uinswap.org', 'metamask-help.com', 'uniswap.org']);
  });

  it('spans point at the text', () => {
    const text = 'go to uinswap.org now';
    const [d] = extractDomains(text);
    expect(text.slice(d!.span[0], d!.span[1])).toBe('uinswap.org');
  });

  it('a scheme URL may have any ending, a bare host needs a common one', () => {
    expect(extractDomains('https://uniswap.zip/x').map((d) => d.host)).toEqual(['uniswap.zip']);
    expect(extractDomains('uniswap.zip')).toEqual([]);
  });

  it('findDomainLookalikes returns only the look-alikes', () => {
    const found = findDomainLookalikes('compare uniswap.org with uinswap.org');
    expect(found.map((f) => [f.raw, f.match.reason])).toEqual([['uinswap.org', 'TYPO']]);
  });
});

describe('message and document flag', () => {
  it('the message names the real site and the way forward, never the untrusted host', () => {
    const m = checkDomain('uinswap.org')!;
    const msg = domainLookalikeMessage(m);
    expect(msg).toContain('Uniswap (uniswap.org)');
    expect(msg).toContain('trusted sites');
    expect(msg).not.toContain('uinswap');
    expect(domainLookalikeMessage(m, true)).not.toContain('trusted sites');
  });

  it('the doc flag round-trips and carries only the bundled domain', () => {
    const m = checkDomain('uinswap.org')!;
    const flag = domainDocFlag(m);
    expect(flag).toBe('LOOKALIKE_DOMAIN:uniswap.org:TYPO');
    expect(parseDomainDocFlag(flag)).toEqual({ known: m.known, reason: 'TYPO' });
  });

  it('a forged doc flag naming an unknown site or reason is ignored', () => {
    expect(parseDomainDocFlag('LOOKALIKE_DOMAIN:evil.xyz:TYPO')).toBeNull();
    expect(parseDomainDocFlag('LOOKALIKE_DOMAIN:uniswap.org:SAFE')).toBeNull();
    expect(parseDomainDocFlag('NO_TEXT_LAYER')).toBeNull();
  });
});
