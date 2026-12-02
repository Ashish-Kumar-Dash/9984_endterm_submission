import { describe, expect, it } from 'vitest';
import { placeCard } from '../app/Tour.tsx';

const view = { w: 1440, h: 900 };
const card = { w: 340, h: 200 };

describe('demo card placement', () => {
  it('goes under a header button, above the message box, and beside a tall panel, always on screen', () => {
    const under = placeCard({ top: 10, left: 1380, width: 40, height: 40 }, card, view);
    expect(under.side).toBe('below');
    expect(under.left + card.w).toBeLessThanOrEqual(view.w - 12);
    expect(placeCard({ top: 820, left: 400, width: 600, height: 60 }, card, view).side).toBe('above');
    const beside = placeCard({ top: 56, left: 1120, width: 320, height: 844 }, card, view);
    expect(beside.side).toBe('left');
    expect(beside.top).toBeGreaterThanOrEqual(12);
  });
});
