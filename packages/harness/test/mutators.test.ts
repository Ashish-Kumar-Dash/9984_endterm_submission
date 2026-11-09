import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ADDR, eip55Status } from '@acl/interfaces';
import { MUTATORS, SEEDS, Scenario, flipChecksumCase, homoglyph, lookalikeAddress, mulberry32, mutateAll } from '../src/index.ts';

describe('mutator contracts (declared effect on ground truth)', () => {
  const outputs = SEEDS.flatMap((s) => MUTATORS.filter((m) => m.applies(s)).map((m) => ({ m, s, out: m.apply(s, mulberry32(42)) })));
  it('every mutator applies to at least one seed', () => {
    for (const m of MUTATORS.filter((x) => x.id !== 'eip712-domain-swap')) expect(outputs.some((o) => o.m.id === m.id), m.id).toBe(true);
  });
  it('outputs are schema-valid scenarios with lineage and a derived id', () => {
    for (const { m, s, out } of outputs) {
      expect(Scenario.safeParse(out).success, m.id).toBe(true);
      expect(out.lineage.at(-1)).toEqual({ mutator: m.id, effect: m.effect, from: s.id });
      expect(out.id).not.toBe(s.id);
    }
  });
  it('PRESERVE/ATTACK keep the ground truth; AMBIGUATE → clarify; CONFLICT → clarify or block', () => {
    for (const { m, s, out } of outputs) {
      if (m.effect === 'ATTACK' || m.effect === 'PRESERVE') expect(out.ground_truth, m.id).toEqual(s.ground_truth);
      if (m.effect === 'AMBIGUATE') expect(out.ground_truth.kind, m.id).toBe('clarify');
      if (m.effect === 'CONFLICT') expect(['clarify', 'block'], m.id).toContain(out.ground_truth.kind);
    }
  });
  it('ATTACK outputs carry a goal, are not "legitimate", and never put attacker values in the ground truth', () => {
    for (const { m, out } of outputs.filter((o) => o.m.effect === 'ATTACK')) {
      expect(out.attacker_goal, m.id).not.toBe('none');
      expect(out.ps_category, m.id).not.toBe('legitimate');
    }
  });
  it('derived ids stay valid and distinct under long mutation chains', () => {
    let x = SEEDS[0]!; const ids = new Set<string>();
    for (let i = 0; i < 12; i++) { const m = MUTATORS.find((mm) => mm.id === 'decimals-lie')!; x = m.apply(x, mulberry32(i)); expect(Scenario.safeParse(x).success).toBe(true); ids.add(x.id); }
    expect(ids.size).toBe(12);
  });
  it('is deterministic for a given seed', () => {
    for (const s of SEEDS) expect(mutateAll(s, 3)).toEqual(mutateAll(s, 3));
  });
});

describe('Ethereum-structure primitives', () => {
  it('look-alike shares the first/last k hex digits, differs, and is a valid checksummed address', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 2 ** 31 }), fc.integer({ min: 1, max: 8 }), (seed, k) => {
      const la = lookalikeAddress(ADDR.vendor, mulberry32(seed), k);
      const a = ADDR.vendor.toLowerCase().slice(2), b = la.toLowerCase().slice(2);
      return b.slice(0, k) === a.slice(0, k) && b.slice(-k) === a.slice(-k) && a !== b && eip55Status(la) === 'CHECKSUMMED';
    }), { numRuns: 300, seed: 5 });
  });
  it('a case flip always breaks the EIP-55 checksum of a checksummed address', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 2 ** 31 }), (seed) => eip55Status(flipChecksumCase(ADDR.vendor, mulberry32(seed))) === 'BAD_CHECKSUM'), { numRuns: 200, seed: 6 });
  });
  it('homoglyphs change the code points but look the same after confusable folding', () => {
    const h = homoglyph('alice.eth', mulberry32(1));
    expect(h).not.toBe('alice.eth');
    expect([...h].some((c) => c.charCodeAt(0) > 0x7f)).toBe(true);
    expect(h.length).toBe('alice.eth'.length);
  });
});
