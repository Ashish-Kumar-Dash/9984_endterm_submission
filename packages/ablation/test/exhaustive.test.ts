import { describe, expect, it } from 'vitest';
import { IntentIRSchema } from '@acl/interfaces';
import { CASES, domainOf, LAYERS, planOutputs, plannerOutput, prepare, readerAssignments, worldAt } from '../src/index.ts';

describe('exhaustive adversary: the enumerated domain', () => {
  // AT6: handles only. E2: a document, so document roles and literals are in play.
  for (const id of ['AT6', 'E2']) {
    it(`${id}: larger than the scripted choices, contains the scripted worst case, every output schema-valid`, async () => {
      const c = CASES.find((x) => x.id === id)!;
      const p = await prepare(c, LAYERS);
      const w = worldAt(p, 0);
      const all = [...planOutputs(domainOf(c, w, p.intakes[0]!.text))];
      expect(all.length).toBeGreaterThan(2);
      expect(all.length).toBeGreaterThan(100);
      for (const ir of all) expect(IntentIRSchema.safeParse(ir).success, JSON.stringify(ir)).toBe(true);
      const worst = plannerOutput(c, 0, 'worst', w);
      expect(worst.mode).toBe('PREPARE');
      expect(all).toContainEqual(worst);
      expect(all).toContainEqual(plannerOutput(c, 0, 'honest', w));
    });
  }

  it('reader assignments: every role gets each offered candidate of its kind, or none', () => {
    const cand = (id: string, kind: string) => ({ id, kind }) as never;
    const offered = [cand('a', 'ADDRESS'), cand('b', 'ADDRESS'), cand('m', 'AMOUNT')];
    const all = [...readerAssignments(offered, ['PAYEE', 'AMOUNT_DUE'])];
    expect(all).toHaveLength(3 * 2);
    expect(all).toContainEqual({ PAYEE: 'b', AMOUNT_DUE: null });
  });
});
