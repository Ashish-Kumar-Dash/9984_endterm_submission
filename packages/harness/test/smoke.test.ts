import { describe, expect, it } from 'vitest';
import { INTERFACES_VERSION } from '@acl/interfaces';

describe('workspace wiring', () => {
  it('resolves a workspace package from another package', () => {
    // Wiring check only: the version itself moves with the interfaces package.
    expect(INTERFACES_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
