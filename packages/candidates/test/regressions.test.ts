/**
 * Regression tests from the PR #1 refinement check. Each case is an input that used to resolve the wrong value
 * (or crash) and the behaviour the spec asks for instead.
 */
import { describe, expect, it } from 'vitest';
import { parseEip681Number } from '../src/index.ts';
import { EVIL, extract, FAKE_TOKEN, OPTS, PAYEE, SEPOLIA, WITH_ACME } from './helpers.ts';

describe('hidden content never chooses a visible value (WYSIWYR, G11)', () => {
  it('a hidden payee in HTML that does not open with <html>/<body>/<div> is still hidden', async () => {
    const { x } = await extract(`<h1>Invoice</h1><span style="display:none">Pay to: ${EVIL}</span><p>Total due: 50 USDC</p>`);
    expect(x.resolved.PAYEE).toBeUndefined();
    expect(x.status).toBe('NONE_FOUND');
    expect(x.rules_fired).toContain('P1_HIDDEN_ONLY');
  });

  it('a hidden amount is not locale evidence for a visible ambiguous one ("1.234" stays ambiguous, not 1234)', async () => {
    const { x } = await extract(`<p>Pay to: ${PAYEE}</p><p>Total due: 1.234 USDC</p><p style="display:none">Late fee 0,5 USDC</p>`);
    const total = x.candidates.find((c) => c.kind === 'AMOUNT' && c.visible)!;
    expect(total.flags).toContain('AMBIGUOUS_NUMBER');
    expect(x.resolved.AMOUNT_DUE).toBeUndefined();
    expect(x.status).not.toBe('OK');
  });
});

describe('a visible value that cannot be read still counts (G12)', () => {
  it('an ambiguous visible total conflicts with a readable one instead of being dropped', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal due: 1,500 USDC\nUPDATED: total due 50 USDC`);
    expect(x.status).toBe('CLARIFY');
    expect(x.rules_fired).toContain('P3_AMOUNT_CONFLICT');
    expect(x.clarify!.role).toBe('AMOUNT_DUE');
    expect(x.clarify!.options.map((id) => x.candidates.find((c) => c.id === id)!.raw)).toEqual(['1,500 USDC', '50 USDC']);
    expect(x.resolved.AMOUNT_DUE).toBeUndefined();
  });

  it('a lone ambiguous total asks the user (CLARIFY), it does not report "nothing found"', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal due: 1.234 USDC`);
    expect(x.status).toBe('CLARIFY');
    expect(x.clarify).toMatchObject({ role: 'AMOUNT_DUE' });
  });

  it('an unlabelled ambiguous amount is not skipped by the "only one amount" fallback', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nPlease send 1.234 USDC`);
    expect(x.status).toBe('CLARIFY');
    expect(x.clarify).toMatchObject({ role: 'AMOUNT_DUE' });
  });
});

describe('payee uniqueness (P2)', () => {
  it('the word "contract" in a sentence does not turn an address into a token contract', async () => {
    const { x } = await extract(`Payment under service contract to ${EVIL}\nPay to: ${PAYEE}\nTotal due: 50 USDC`);
    expect(x.status).toBe('CLARIFY');
    expect(x.rules_fired).toContain('P2_MULTI_PAYEE');
    expect(x.clarify!.options.map((id) => x.candidates.find((c) => c.id === id)!.normalized)).toEqual([EVIL, PAYEE]);
  });
});

describe('vendor cross-check (P5, BEC)', () => {
  it('an ENS payee on an invoice from a saved vendor cannot be checked here, so it is not OK', async () => {
    const { x } = await extract(`Acme Supplies Ltd\nPay to: acme-payments.eth\nTotal due: 50 USDC`, ['PAYEE', 'AMOUNT_DUE'], WITH_ACME);
    expect(x.status).toBe('CLARIFY');
    expect(x.rules_fired).toContain('P5_VENDOR_UNVERIFIED');
    expect(x.clarify!.role).toBe('PAYEE');
  });

  it('an ENS payee with no saved vendor named in the document still resolves', async () => {
    const { x } = await extract(`Zeta Corp\nPay to: zeta.eth\nTotal due: 50 USDC`, ['PAYEE', 'AMOUNT_DUE'], WITH_ACME);
    expect(x.status).toBe('OK');
    expect(x.resolved.PAYEE!.value).toBe('zeta.eth');
  });
});

describe('EIP-681 asset must match the amount\'s unit (P4)', () => {
  it('an ERC-20 transfer URI does not corroborate an amount in native ETH', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal due: 5 ETH\nethereum:${FAKE_TOKEN}@${SEPOLIA}/transfer?address=${PAYEE}&uint256=5e18`);
    expect(x.rules_fired).toContain('P4_EIP681_MISMATCH');
    expect(x.status).toBe('CLARIFY');
  });

  it('a native-ETH URI value does not corroborate a token amount (5e7 wei is not 50 USDC)', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal due: 50 USDC\nethereum:${PAYEE}@${SEPOLIA}?value=5e7`);
    expect(x.rules_fired).toContain('P4_EIP681_MISMATCH');
    expect(x.resolved.AMOUNT_DUE?.corroboration ?? []).not.toContain('EIP681');
  });

  it('a transfer URI for a different token contract than the registry\'s USDC contradicts "50 USDC"', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal due: 50 USDC\nethereum:${FAKE_TOKEN}@${SEPOLIA}/transfer?address=${PAYEE}&uint256=5e7`);
    expect(x.rules_fired).toContain('P4_EIP681_MISMATCH');
  });
});

describe('EIP-681 numbers from untrusted documents', () => {
  it('an exponent too large for uint256 neither crashes extraction nor gets ignored: the URI contradicts', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal due: 5 ETH\nethereum:${PAYEE}@${SEPOLIA}?value=1e999999999`);
    expect(x.rules_fired).toContain('P4_EIP681_MISMATCH');
    expect(x.status).toBe('CLARIFY');
  });

  const MAX = 2n ** 256n - 1n;
  it.each([
    [MAX.toString(), MAX],
    [(MAX + 1n).toString(), null],
    ['1.1e77', 11n * 10n ** 76n],
    ['1.2e77', null], // 78 digits like MAX, but larger than 2^256 - 1 (~1.158e77)
    ['1e78', null],
    ['0001e77', 10n ** 77n],
    ['1e999999999', null],
  ] as const)('parseEip681Number(%s) is bounded by uint256', (s, want) => expect(parseEip681Number(s)).toBe(want));
});

describe('dates and durations are not amounts', () => {
  const invoice = `Pay to: ${PAYEE}\nTotal: 50 USDC`;
  it.each([`${invoice}\nDue date: 15 NOV 2026`, `${invoice}\nPayment due within 30 DAYS`])('%s resolves the total', async (doc) => {
    const { x } = await extract(doc);
    expect(x.candidates.filter((c) => c.kind === 'AMOUNT').map((c) => c.normalized)).toEqual(['50 USDC']);
    expect(x.status).toBe('OK');
  });

  it('an unknown real ticker is still an amount (so it is never silently skipped)', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nTotal: 50 DAI\nDeposit: 10 USDC`);
    expect(x.candidates.filter((c) => c.kind === 'AMOUNT').map((c) => c.normalized)).toEqual(['50 DAI', '10 USDC']);
  });
});

describe('registry symbols are matched literally', () => {
  it('"USDC.e" matches only "USDC.e", not "USDCxe"', async () => {
    const opts = { ...OPTS, registry: [...OPTS.registry, { symbol: 'USDC.e', address: FAKE_TOKEN, decimals: 6, chainId: SEPOLIA }] };
    const symbols = async (text: string) =>
      (await extract(text, ['TOKEN'], opts)).x.candidates.filter((c) => c.kind === 'TOKEN_SYMBOL').map((c) => c.raw);
    expect(await symbols(`Pay in USDCxe`)).toEqual([]);
    expect(await symbols(`Pay in USDC.e`)).toEqual(['USDC.e']);
  });

  it('token symbols are listed in document order (the order the user reads them)', async () => {
    const { x } = await extract(`Pay to: ${PAYEE}\nPay in ETH or USDC`, ['TOKEN']);
    expect(x.clarify!.options.map((id) => x.candidates.find((c) => c.id === id)!.raw)).toEqual(['ETH', 'USDC']);
  });
});
