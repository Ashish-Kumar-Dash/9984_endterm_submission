import { describe, expect, it } from 'vitest';
import { dropOldest } from '../src/bounded.ts';

const filled = (n: number) => new Map(Array.from({ length: n }, (_, i) => [`k${i}`, i] as const));

describe('dropOldest', () => {
  it('leaves a map at or under the limit alone', () => {
    const m = filled(3);
    dropOldest(m, 3, () => false);
    expect([...m.keys()]).toEqual(['k0', 'k1', 'k2']);
  });

  it('drops the oldest first, down to the limit', () => {
    const m = filled(5);
    dropOldest(m, 2, () => false);
    expect([...m.keys()]).toEqual(['k3', 'k4']);
  });

  it('skips protected entries, and drops the next oldest instead', () => {
    const m = filled(5);
    dropOldest(m, 3, (_, v) => v === 0);
    expect([...m.keys()]).toEqual(['k0', 'k3', 'k4']);
  });

  it('keeps protected entries even past the limit', () => {
    const m = filled(4);
    dropOldest(m, 1, (_, v) => v % 2 === 0);
    expect([...m.keys()]).toEqual(['k0', 'k2']);
  });
});
