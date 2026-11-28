import { describe, expect, it } from 'vitest';
import { valueFlags, isMixedScript } from '../src/flags.ts';
import { normaliseWorkingCopy, skeleton } from '../src/unicode.ts';

describe('normaliseWorkingCopy', () => {
  it('removes zero-width, bidi, tag and variation-selector characters and counts them', () => {
    const tagged = [...'ignore'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    const r = normaliseWorkingCopy(`aban\u200Bdon\u202E abc\u2066 ${tagged}x\uFE0F\u{E0101}`);
    expect(r.text).toBe('abandon abc x');
    expect(r.removed).toEqual({ zeroWidth: 1, bidi: 2, tag: 6, variationSelectors: 2, overrides: 1 });
  });

  it('turns exotic spaces (incl. the ideographic space) and line separators into plain ones', () => {
    expect(normaliseWorkingCopy('a\u00A0b\u3000c\r\nd\u2028e').text).toBe('a b c\nd\ne');
  });

  it('applies NFC but not NFKC: "10\u00B2" keeps its superscript (it is flagged, not rewritten)', () => {
    expect(normaliseWorkingCopy('e\u0301').text).toBe('é');
    expect(normaliseWorkingCopy('10\u00B2').text).toBe('10\u00B2');
  });

  it('skeleton ignores case, spacing, punctuation and compatibility forms', () => {
    expect(skeleton('0xAB CD-ef')).toBe(skeleton('0xabcdef'));
    expect(skeleton('\uFF21\uFF22\uFF23')).toBe('abc');
  });
});

describe('valueFlags', () => {
  it.each([
    ['send \uFF11\uFF10 USDC', 'NON_ASCII_DIGIT'],
    ['send \u0661\u0660 USDC', 'NON_ASCII_DIGIT'],
    ['send 10\u00B2 wei', 'SUPERSCRIPT_OR_FRACTION'],
    ['send \u00BD ETH', 'SUPERSCRIPT_OR_FRACTION'],
    ['send 1\u20245 ETH', 'LOOKALIKE_PUNCTUATION'],
    ['send 5 to \u0410lice', 'MIXED_SCRIPT'],
  ] as const)('%s -> %s', (text, flag) => {
    expect(valueFlags(text)).toContain(flag);
  });

  it('does not flag ordinary text, Japanese mixed scripts or Hindi', () => {
    expect([...valueFlags('Send 0.05 ETH to Alice for 30 days')]).toEqual([]);
    expect(isMixedScript('東京タワーへ')).toBe(false);
    expect(isMixedScript('नमस्ते')).toBe(false);
  });
});
