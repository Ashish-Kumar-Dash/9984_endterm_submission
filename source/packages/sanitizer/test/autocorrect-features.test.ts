import { describe, expect, it } from 'vitest';
import { makeSanitizer, run } from './helpers.ts';

const sanitize = (text: string) => run(makeSanitizer(), text);

describe('Autocorrect Feature 1: Address Formatting & Truncation Handling', () => {
  it('detects 40-char hex address without 0x prefix, converts to checksummed address, flags ADDRESS_MISSING_0X', () => {
    // 70997970C51812dc3A010C7d01b50e0d17dc79C8 is Anvil account #1 (ADDR.alice)
    const bare = '70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const r = sanitize(`send 0.05 ETH to ${bare}`);
    expect(r.intake.flags).toContain('ADDRESS_MISSING_0X');
    const addr = r.intake.handles.find((h) => h.kind === 'ADDRESS');
    expect(addr).toBeDefined();
    expect(addr?.value).toBe('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect((addr as any)?.missing_0x_prefix).toBe(true);
  });

  it('detects lowercase bare 40-char hex and checksums it', () => {
    const bareLower = '70997970c51812dc3a010c7d01b50e0d17dc79c8';
    const r = sanitize(`pay 1 ETH to ${bareLower}`);
    expect(r.intake.flags).toContain('ADDRESS_MISSING_0X');
    const addr = r.intake.handles.find((h) => h.kind === 'ADDRESS');
    expect(addr?.value).toBe('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(addr?.eip55).toBe('UNCHECKSUMMED');
  });

  it('rejects bare 40-char hex with invalid checksum', () => {
    // Mixed case with corrupted case pattern
    const badChecksumBare = '70997970c51812DC3A010C7d01b50e0d17dc79c8';
    const r = sanitize(`send 0.05 ETH to ${badChecksumBare}`);
    expect(r.intake.flags).toContain('BAD_CHECKSUM_ADDRESS');
    expect(r.intake.handles.find((h) => h.kind === 'ADDRESS')).toBeUndefined();
    expect(r.intake.text).toContain('[INVALID_ADDRESS]');
  });

  it('detects truncated hex address (36-39 chars), flags TRUNCATED_HEX_ADDRESS and mints no handle', () => {
    // 38 chars with 0x (36 hex chars)
    const truncatedWith0x = '0x70997970C51812dc3A010C7d01b50e0d17dc79';
    const r1 = sanitize(`send 0.05 ETH to ${truncatedWith0x}`);
    expect(r1.intake.flags).toContain('TRUNCATED_HEX_ADDRESS');
    expect(r1.intake.handles.find((h) => h.kind === 'ADDRESS')).toBeUndefined();
    expect(r1.intake.text).toContain('[TRUNCATED_ADDRESS]');

    // 38 hex chars without 0x
    const truncatedBare = '70997970C51812dc3A010C7d01b50e0d17dc79';
    const r2 = sanitize(`send 0.05 ETH to ${truncatedBare}`);
    expect(r2.intake.flags).toContain('TRUNCATED_HEX_ADDRESS');
    expect(r2.intake.handles.find((h) => h.kind === 'ADDRESS')).toBeUndefined();
  });
});

describe('Autocorrect Feature 2: Decimal Comma & Number Formatting', () => {
  it('normalizes double-dot typos like 0..05 to 0.05', () => {
    const r = sanitize('send 0..05 eth to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt).toBeDefined();
    expect(amt?.decimal).toBe('0.05');
    expect(amt?.unit).toBe('ETH');
  });

  it('parses European comma decimal 0,05 as 0.05', () => {
    const r = sanitize('send 0,05 eth to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt).toBeDefined();
    expect(amt?.decimal).toBe('0.05');
  });
});

describe('Autocorrect Feature 3: Magnitude Suffix Expansion', () => {
  it('expands k / K suffix (10^3) on amounts', () => {
    const r = sanitize('send 50k usdc to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).toContain('MAGNITUDE_MULTIPLIER_EXPANDED');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt?.decimal).toBe('50000');
    expect(amt?.unit).toBe('USDC');
    expect((amt as any)?.magnitude_multiplier).toBe('k');
  });

  it('expands m / M suffix (10^6) with decimals', () => {
    const r = sanitize('send 1.5M dai to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).toContain('MAGNITUDE_MULTIPLIER_EXPANDED');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt?.decimal).toBe('1500000');
    expect(amt?.unit).toBe('DAI');
    expect((amt as any)?.magnitude_multiplier).toBe('M');
  });

  it('expands b / B suffix (10^9)', () => {
    const r = sanitize('transfer 2b to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).toContain('MAGNITUDE_MULTIPLIER_EXPANDED');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt?.decimal).toBe('2000000000');
    expect((amt as any)?.magnitude_multiplier).toBe('b');
  });
});

describe('Autocorrect Feature 6: Mixed Currency / Dollar Notation', () => {
  it('detects $ prefix with token unit ($50 eth), flags MIXED_CURRENCY_NOTATION and records mixed_currency', () => {
    const r = sanitize('send $50 eth to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).toContain('MIXED_CURRENCY_NOTATION');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt?.decimal).toBe('50');
    expect(amt?.unit).toBe('USD');
    expect((amt as any)?.mixed_currency).toBe(true);
  });

  it('detects $ suffix with token unit (50$ eth), flags MIXED_CURRENCY_NOTATION', () => {
    const r = sanitize('send 50$ eth to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).toContain('MIXED_CURRENCY_NOTATION');
    const amt = r.intake.handles.find((h) => h.kind === 'AMOUNT');
    expect(amt?.decimal).toBe('50');
    expect(amt?.unit).toBe('USD');
    expect((amt as any)?.mixed_currency).toBe(true);
  });

  it('does not steal $ before a following number or glue $amt handles to digits (0.05 $ 1,5)', () => {
    const r = sanitize('0.05 $ 1,5');
    expect(r.intake.text).toBe('$amt_1 $amt_2');
    expect(r.intake.handles.find((h) => h.id === '$amt_1')).toMatchObject({ decimal: '0.05' });
    expect(r.intake.handles.find((h) => h.id === '$amt_2')).toMatchObject({ decimal: '1.5', unit: 'USD' });
  });

  it('preserves trailing space after $ suffix (send 50$ to ...)', () => {
    const r = sanitize('send 50$ to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.text).toBe('send $amt_1 to $addr_1');
    expect(r.intake.handles.find((h) => h.id === '$amt_1')).toMatchObject({ decimal: '50', unit: 'USD' });
  });

  it('does not glue $amt handles when $ or % immediately precedes digits (0.05$1, 5%1)', () => {
    const rDollar = sanitize('0.05$1');
    expect(rDollar.intake.text).not.toMatch(/\$amt_\d+\d/);
    const rPercent = sanitize('5%1');
    expect(rPercent.intake.text).not.toMatch(/\$amt_\d+\d/);
  });
});

describe('Autocorrect: numbers that are not addresses or multipliers', () => {
  it('a 40-digit amount in wei stays an amount', () => {
    const r = sanitize('send 1000000000000000000000000000000000000000 wei to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).not.toContain('ADDRESS_MISSING_0X');
    expect(r.intake.handles.filter((h) => h.kind === 'ADDRESS')).toHaveLength(1);
    expect(r.intake.handles.find((h) => h.kind === 'AMOUNT')).toMatchObject({ unit: 'WEI' });
  });

  it('a long order number is not a cut-off address', () => {
    const r = sanitize('my order id is 123456789012345678901234567890123456 thanks');
    expect(r.intake.flags).not.toContain('TRUNCATED_HEX_ADDRESS');
  });

  it('a cut-off address with 0x is still caught', () => {
    const r = sanitize('send 1 ETH to 0x123456789012345678901234567890123456');
    expect(r.intake.flags).toContain('TRUNCATED_HEX_ADDRESS');
  });

  it('"5 m" with a space is not 5 million', () => {
    const r = sanitize('send 5 m to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    expect(r.intake.flags).not.toContain('MAGNITUDE_MULTIPLIER_EXPANDED');
    expect(r.intake.handles.find((h) => h.kind === 'AMOUNT')).toMatchObject({ decimal: '5' });
  });
});
