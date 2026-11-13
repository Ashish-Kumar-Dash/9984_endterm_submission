/**
 * The confirmation screen is built from these fields (K5, G8 "what you see is what you sign"). A native transfer must
 * say which asset moves, as an ERC-20 transfer does; otherwise G8 fails with "token not shown (payload has eth)".
 */
import { describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { decodeActionFields } from '../src/riskFlags.ts';

describe('decodeActionFields', () => {
  it('a native transfer shows its token, like an ERC-20 transfer', () => {
    const fields = decodeActionFields({ kind: 'TX', chain_id: 11155111, from: ADDR.user, calls: [{ to: ADDR.alice, value: '1000000000000000', data: '0x' }] });
    expect(fields.map((f) => f.key).sort()).toEqual(['action', 'amount', 'chain_id', 'recipient', 'token']);
    expect(fields.find((f) => f.key === 'token')).toEqual({ key: 'token', canonical: 'eth', display: 'ETH' });
  });
});
