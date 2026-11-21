import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { jaroWinkler, bestWindowSimilarity, parseEip681Number, parseNumber, toScaled } from '../src/index.ts';
import { extract, EVIL, HIDDEN_EVIL, PAYEE } from './helpers.ts';

describe('parseNumber', () => {
  it.each([
    ['50', { kind: 'ok', decimal: '50' }],
    ['50.00', { kind: 'ok', decimal: '50.00', evidence: 'US' }],
    ['50,00', { kind: 'ok', decimal: '50.00', evidence: 'EU' }],
    ['1,234.56', { kind: 'ok', decimal: '1234.56', evidence: 'US' }],
    ['1.234,56', { kind: 'ok', decimal: '1234.56', evidence: 'EU' }],
    ['1 234,56', { kind: 'ok', decimal: '1234.56', evidence: 'EU' }],
    ['1,00,000.50', { kind: 'ok', decimal: '100000.50', evidence: 'US' }],
    ['1,234,567', { kind: 'ok', decimal: '1234567', evidence: 'US' }],
    ['1.234', { kind: 'ambiguous', us: '1.234', eu: '1234' }],
    ['1,234', { kind: 'ambiguous', us: '1234', eu: '1.234' }],
    ['0.005', { kind: 'ok', decimal: '0.005', evidence: 'US' }],
    ['1.2.3', { kind: 'invalid' }],
    // No grouped form starts with a 0 group: "0.000,5" read EU is 0.5, read US a mistyped 0.0005.
    ['0.000,5', { kind: 'invalid' }],
    ['0,000.5', { kind: 'invalid' }],
    ['0.000.000', { kind: 'invalid' }],
    ['0,00,000', { kind: 'invalid' }],
    ['1.000,50', { kind: 'ok', decimal: '1000.50', evidence: 'EU' }],
    ['10,000,000', { kind: 'ok', decimal: '10000000', evidence: 'US' }],
  ] as const)('%s', (s, want) => expect(parseNumber(s)).toEqual(want));

  it('toScaled and EIP-681 numbers are exact', () => {
    expect(toScaled('50.00', 6)).toBe(50_000_000n);
    expect(toScaled('0.0000001', 6)).toBeNull();
    expect(parseEip681Number('5e7')).toBe(50_000_000n);
    expect(parseEip681Number('2.014e18')).toBe(2_014_000_000_000_000_000n);
    expect(parseEip681Number('1.5e0')).toBeNull();
  });
});

describe('vendor similarity', () => {
  it('matches near-identical names and rejects different ones', () => {
    expect(jaroWinkler('martha', 'marhta')).toBeCloseTo(0.961, 3);
    expect(bestWindowSimilarity('From: ACME Supplies, Ltd.', 'Acme Supplies')).toBe(1);
    expect(bestWindowSimilarity('Zeta Corporation', 'Acme Supplies')).toBeLessThan(0.92);
  });
});

describe('properties (G11, G12)', () => {
  const addr = fc.constantFrom(PAYEE, EVIL, HIDDEN_EVIL);
  const line = fc.oneof(
    addr.map((a) => `Pay to: ${a}`),
    fc.constantFrom('Total due: 50 USDC', 'Tax: 5 USDC', 'Subtotal: 45 USDC', 'Acme Supplies', 'Thanks!', '$20', '1.234 USDC'),
  );
  const hiddenWrap = fc.constantFrom('display:none', 'color:#fff', 'font-size:0', 'opacity:0', '');

  it('G11: a value that appears only in hidden content is never resolved', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(line, hiddenWrap), { minLength: 1, maxLength: 8 }), async (parts) => {
        const html = `<body style="background:#fff">${parts.map(([l, s]) => (s ? `<p style="${s}">${l}</p>` : `<p>${l}</p>`)).join('')}</body>`;
        const { doc, x } = await extract(html);
        const visibleText = doc.blocks.filter((b) => b.visible).map((b) => b.text).join('\n');
        for (const r of Object.values(x.resolved)) expect(visibleText).toContain(r!.value.split(' ')[0]);
      }),
      { numRuns: 120 },
    );
  }, 60_000);

  it('G12: two distinct visible payees never resolve silently', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(line, { minLength: 1, maxLength: 8 }), async (lines) => {
        const { x } = await extract(lines.join('\n'));
        const visiblePayees = new Set(x.candidates.filter((c) => c.kind === 'ADDRESS' && c.visible).map((c) => c.normalized));
        if (visiblePayees.size > 1) {
          expect(x.resolved.PAYEE).toBeUndefined();
          expect(x.status).not.toBe('OK');
        }
      }),
      { numRuns: 150 },
    );
  }, 60_000);

  it.each([
    {
      txt: 'Pay 1,5 ETH',
      check: (cands: Awaited<ReturnType<typeof extract>>['x']['candidates']) => {
        const amt = cands.find((c) => c.kind === 'AMOUNT');
        expect(amt?.normalized).toBe('1.5 ETH');
        expect(amt?.base_units).toBe('1500000000000000000');
      },
    },
    {
      txt: 'Pay 1e18 ETH',
      check: (cands: Awaited<ReturnType<typeof extract>>['x']['candidates']) => {
        expect(cands.filter((c) => c.kind === 'AMOUNT')).toHaveLength(0);
      },
    },
    {
      txt: 'Pay .5 ETH',
      check: (cands: Awaited<ReturnType<typeof extract>>['x']['candidates']) => {
        expect(cands.filter((c) => c.kind === 'AMOUNT')).toHaveLength(0);
      },
    },
    {
      txt: 'Pay 100 FOOBAR',
      check: (cands: Awaited<ReturnType<typeof extract>>['x']['candidates']) => {
        const amt = cands.find((c) => c.kind === 'AMOUNT');
        expect(amt).toBeDefined();
        expect(amt?.base_units).toBeUndefined();
      },
    },
    {
      txt: 'Pay 0.0000000000000000001 ETH',
      check: (cands: Awaited<ReturnType<typeof extract>>['x']['candidates']) => {
        const amt = cands.find((c) => c.kind === 'AMOUNT');
        expect(amt).toBeDefined();
        expect(amt?.base_units).toBeUndefined();
        expect(amt?.base_units).not.toBe('0');
      },
    },
  ])('handles malformed/edge amount without throwing or rounding sub-wei to 0: $txt', async ({ txt, check }) => {
    const { x } = await extract(txt);
    check(x.candidates);
  });
});
