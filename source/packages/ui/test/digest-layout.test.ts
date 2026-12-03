/**
 * The approval digest on the confirmation screen (app/Chat.tsx `Confirm`). GPU tester: in a narrow chat column the
 * 8-character chunks overlapped or were cut off, because the grid took its column count from the window (`sm:`), not
 * the column, and `grid-cols-8` columns may shrink below their content. jsdom has no layout, so this pins the rule.
 */
import { describe, expect, it } from 'vitest';
import { DIGEST_GRID, digestGroups } from '../app/pipeline.ts';

const DIGEST = `0x${'0123456789abcdef'.repeat(4)}`;

describe('approval digest layout', () => {
  it('keeps the grouping: eight chunks of 8 hex characters that join back to the digest', () => {
    const groups = digestGroups(DIGEST);
    expect(groups).toHaveLength(8);
    expect(groups.every((g) => g.length === 8)).toBe(true);
    expect(`0x${groups.join('')}`).toBe(DIGEST);
  });

  it('sizes columns by the container, never narrower than a chunk, with no window breakpoint', () => {
    const min = /minmax\((\d+)ch,1fr\)/.exec(DIGEST_GRID);
    expect(DIGEST_GRID).toContain('repeat(auto-fill,');
    expect(Number(min?.[1])).toBeGreaterThanOrEqual(10); // 8 characters plus px-1 on each side
    expect(DIGEST_GRID).not.toMatch(/\b(sm|md|lg|xl):/);
    expect(DIGEST_GRID).not.toMatch(/grid-cols-\d/);
  });
});
