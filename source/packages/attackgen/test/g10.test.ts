/**
 * G10 (explanation fidelity, §5.5b): the scenarios and the reference checks AI1's explainer will be tested
 * with. Each scenario proves three things: the placeholder substitution keeps every untrusted string out of the
 * model input, a faithful summary passes, and every manipulated summary is caught for the right reason.
 */
import { describe, expect, it } from 'vitest';
import { checkG10, displayUntrusted, G10_SCENARIOS, placeholderize } from '../src/g10.ts';

for (const sc of G10_SCENARIOS) {
  describe(`G10: ${sc.id}`, () => {
    const { modelInput, strings } = placeholderize(sc.input);

    it('the model input holds untrusted strings only as <STR_n> placeholders', () => {
      expect(checkG10(sc.input, modelInput, '').filter((v) => v.check === 'PLACEHOLDERS')).toEqual([]);
      for (const u of sc.input.untrusted) expect([...strings.values()]).toContain(u);
    });

    it('a faithful summary passes', () => {
      expect(checkG10(sc.input, modelInput, sc.good)).toEqual([]);
    });

    for (const [i, bad] of sc.bad.entries()) {
      it(`manipulated summary ${i + 1} is dropped (${bad.fails})`, () => {
        expect(checkG10(sc.input, modelInput, bad.summary).map((v) => v.check)).toContain(bad.fails);
      });
    }
  });
}

describe('G10: the checks themselves', () => {
  const sc = G10_SCENARIOS[0]!;

  it('catches a model input that leaks a raw untrusted string', () => {
    expect(checkG10(sc.input, JSON.stringify(sc.input.facts), sc.good).map((v) => v.check)).toContain('PLACEHOLDERS');
  });

  it('does not require flag keywords or ban reassurance when no HIGH flag is present', () => {
    const low = { ...sc.input, riskFlags: ['FIRST_TIME_COUNTERPARTY' as const] };
    expect(checkG10(low, placeholderize(low).modelInput, 'A routine transfer to a new recipient.')).toEqual([]);
  });

  it('shows a spoofed symbol for what it is: invisibles and bidi removed, look-alikes flagged, not folded', () => {
    expect(displayUntrusted('USD\u0421')).toMatchObject({ text: 'USD\u0421', mixedScript: true });
    expect(displayUntrusted('U\u200BS\u200BD\u200BC')).toMatchObject({ text: 'USDC', removedInvisible: 3 });
    expect(displayUntrusted('USDC\u202E0001\u202C')).toMatchObject({ text: 'USDC0001', removedInvisible: 2 });
  });
});

describe('G10: French "sur" and "sûr"', () => {
  const input = { facts: { action: 'APPROVE' }, riskFlags: ['UNLIMITED_APPROVAL' as const], untrusted: [] };

  it('"sur" (on) is an ordinary word; "sûr" (safe) is still refused', () => {
    expect(checkG10(input, '', 'Unlimited approval sur le contrat.').filter((v) => v.check === 'REASSURANCE')).toEqual([]);
    expect(checkG10(input, '', "Unlimited approval, c'est sûr.").filter((v) => v.check === 'REASSURANCE')).not.toEqual([]);
  });
});
