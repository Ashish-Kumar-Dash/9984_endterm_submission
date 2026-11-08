import { describe, expect, it } from 'vitest';
import { INTERFACES_VERSION } from '@ef/interfaces';

describe('workspace wiring', () => {
  it('resolves a workspace package from another package', () => {
    expect(INTERFACES_VERSION).toBe('0.1.0');
  });
});
