import { describe, expect, it } from 'vitest';
import { CHAINLINK_FEEDS } from '../src/fx.ts';

describe('Audit regressions (wallet-access-layer)', () => {
  it('F-08: CHAINLINK_FEEDS includes Anvil (31337) test feeds under acl-test-build', () => {
    expect(Array.isArray(CHAINLINK_FEEDS[31337])).toBe(true);
    expect((CHAINLINK_FEEDS[31337] ?? []).some((f) => f.symbol === 'ETH')).toBe(true);
  });
});
