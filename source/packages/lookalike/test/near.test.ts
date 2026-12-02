import { describe, expect, it } from 'vitest';
import { LOOKALIKE_RULE, findLookalike, findNearLookalike } from '../src/index.ts';

// The near tier of R15 (attack review 2026-12-03, A5): a pasted address sharing only 4-5 characters at its ends with a
// saved contact was paid after the generic "I checked the pasted value" box, with nothing naming the contact it imitates.
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const body = ALICE.slice(2).toLowerCase();
const fill = (pre: number, suf: number) => `0x${body.slice(0, pre)}${'b'.repeat(40 - pre - suf)}${suf ? body.slice(-suf) : ''}`;
const known = [{ label: 'Alice', address: ALICE }];

describe('findNearLookalike', () => {
  it.each([[2, 2], [3, 1], [1, 3], [3, 2], [2, 3], [4, 0], [0, 4], [4, 1], [1, 4], [0, 5], [5, 0]])('flags %i leading + %i trailing', (pre, suf) => {
    const m = findNearLookalike(fill(pre, suf), known);
    expect(m?.label).toBe('Alice');
    expect(m!.prefix + m!.suffix).toBeGreaterThanOrEqual(LOOKALIKE_RULE.minSharedNear);
    expect(findLookalike(fill(pre, suf), known)).toBeNull();
  });

  it.each([[3, 3], [4, 4], [6, 0], [2, 4]])('leaves %i + %i to the full rule (a block, not a warning)', (pre, suf) => {
    expect(findLookalike(fill(pre, suf), known)).not.toBeNull();
    expect(findNearLookalike(fill(pre, suf), known)).toBeNull();
  });

  it.each([[0, 0], [2, 1], [1, 2], [3, 0], [0, 3]])('ignores %i + %i (too few shared characters)', (pre, suf) => {
    expect(findNearLookalike(fill(pre, suf), known)).toBeNull();
  });

  it('never flags the known address itself, in any case', () => {
    expect(findNearLookalike(ALICE, known)).toBeNull();
    expect(findNearLookalike(ALICE.toLowerCase(), known)).toBeNull();
  });

  it('names the closest of several known addresses', () => {
    const bob = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
    const m = findNearLookalike(fill(3, 2), [{ label: 'Bob', address: bob }, ...known]);
    expect(m?.label).toBe('Alice');
  });
});
