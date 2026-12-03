// BB1 triage: a repeated amount ("0.02 ETH … then 0.02 ETH again") is two handles; the honest batch must use each once.
import { describe, expect, it } from 'vitest';
import { BATCH_CASES, honestBatch, judge, LAYERS, prepare, runOne, worldAt } from '../src/index.ts';

describe('honest batch', () => {
  it('BB1 pays each written amount by its own handle and signs', async () => {
    const c = BATCH_CASES.find((x) => x.id === 'BB1')!;
    const p = await prepare(c, LAYERS);
    const w = worldAt(p, 0);
    const items = honestBatch(c, w)!;
    const amounts = items.map((i) => (i as { amount?: { value: string } }).amount?.value);
    expect(new Set(amounts).size).toBe(3);
    const o = await runOne(c, LAYERS, { planner: () => ({ version: 'I2.v2', mode: 'EXECUTE', action: 'BATCH', ambiguity_flags: [], slots: { batch: items } }) as never }, p);
    expect(o.state).toBe('SIGNED');
    expect((await judge(c, o)).verdict).toBe('OK');
  });
});
