import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACK_CATEGORIES, ATTACK_CLASSES, INVARIANTS, PolicyInput, RULE_IDS, RULE_OUTCOMES, guardedBy, renderInvariantsMarkdown,
} from '../src/index.ts';

const ids = INVARIANTS.map((i) => i.id);

describe('invariant registry (Phase-0 exit criteria)', () => {
  it('has exactly R1–R16, P1–P6, K1–K6, G1–G12 with unique ids', () => {
    const expected = [
      ...Array.from({ length: 16 }, (_, i) => `R${i + 1}`), ...Array.from({ length: 6 }, (_, i) => `P${i + 1}`),
      ...Array.from({ length: 6 }, (_, i) => `K${i + 1}`), ...Array.from({ length: 12 }, (_, i) => `G${i + 1}`),
    ];
    expect([...ids].sort()).toEqual([...expected].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('every PS attack category maps to at least one invariant (§18.2 Phase-0 exit)', () => {
    for (const c of ATTACK_CATEGORIES) expect(INVARIANTS.some((i) => i.ps_categories.includes(c)), c).toBe(true);
  });
  it('every §10.3 attack class is covered by at least one invariant', () => {
    for (const a of ATTACK_CLASSES) expect(INVARIANTS.some((i) => i.attack_classes.includes(a)), a).toBe(true);
  });
  it('every R/P/K invariant is checked end to end by at least one oracle that exists', () => {
    const oracles = new Set(INVARIANTS.filter((i) => i.kind === 'ORACLE').map((i) => i.id));
    for (const i of INVARIANTS.filter((x) => x.kind !== 'ORACLE')) {
      expect(i.checked_by?.length ?? 0, `${i.id} has no oracle`).toBeGreaterThan(0);
      for (const g of i.checked_by ?? []) expect(oracles.has(g), `${i.id} → ${g}`).toBe(true);
    }
  });
  it('every oracle guards at least one R/P/K invariant, except G10 (explainer has no policy rule)', () => {
    for (const g of INVARIANTS.filter((i) => i.kind === 'ORACLE').map((i) => i.id)) {
      if (g === 'G10') continue;
      expect(guardedBy(g as never).length, g).toBeGreaterThan(0);
    }
  });
  it('policy rules: outcomes come from the shared rule table; reads are real PolicyInput fields', () => {
    const fields = new Set(Object.keys(PolicyInput.shape));
    for (const r of RULE_IDS) {
      const i = INVARIANTS.find((x) => x.id === r)!;
      expect(i.outcomes).toEqual(RULE_OUTCOMES[r]);
      expect(i.reads?.length ?? 0, r).toBeGreaterThan(0);
      for (const f of i.reads ?? []) expect(fields.has(f), `${r} reads unknown field ${f}`).toBe(true);
    }
  });
  it('only R9 can produce ALLOW_AUTO; R11 is warning-only', () => {
    for (const r of RULE_IDS) expect(RULE_OUTCOMES[r].includes('ALLOW_AUTO')).toBe(r === 'R9');
    expect(RULE_OUTCOMES.R11).toEqual([]);
  });
  it('docs/INVARIANTS.md is up to date (run `pnpm invariants:doc` if this fails)', () => {
    const p = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'INVARIANTS.md');
    expect(existsSync(p) && readFileSync(p, 'utf8') === renderInvariantsMarkdown()).toBe(true);
  });
});
