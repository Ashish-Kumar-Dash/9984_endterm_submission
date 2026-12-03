/**
 * BUGS #107: `isDisabledOnChain` read only `disabledDelegations(hash)`. MetaMask's ERC-7715 grants carry a NonceEnforcer
 * caveat, and raising the user's nonce there revokes every grant at once, so the app kept listing (and trying to redeem)
 * a delegation the chain no longer honours. An unreadable chain also answered "not disabled". Uses the real grant from
 * the live Sepolia run (builder fixture).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pad, toHex, type Hex } from 'viem';
import { DELEGATION_FRAMEWORK, decodePermissionContext } from '@acl/builder';
import { isDisabledOnChain, waitUntilDisabled } from '../src/permissions.ts';

const C = DELEGATION_FRAMEWORK.contracts;
const { granted } = JSON.parse(readFileSync(new URL('../../builder/fixtures/metamask-erc7715-grant-sepolia.json', import.meta.url), 'utf8'));
const [d] = decodePermissionContext(granted.context as Hex);
const word = (n: number) => pad(toHex(n), { size: 32 });
const chain = (disabled: number | null, nonce: number | null) => async (to: string): Promise<Hex | null> =>
  to.toLowerCase() === C.DelegationManager.toLowerCase() ? (disabled === null ? null : word(disabled))
  : to.toLowerCase() === C.NonceEnforcer.toLowerCase() ? (nonce === null ? null : word(nonce)) : null;

describe('isDisabledOnChain', () => {
  it('a live grant: not disabled, nonce unchanged', async () => {
    expect(await isDisabledOnChain(d!, chain(0, 0))).toBe(false);
  });
  it('disabled at the DelegationManager', async () => {
    expect(await isDisabledOnChain(d!, chain(1, 0))).toBe(true);
  });
  it('revoked by raising the nonce (MetaMask revoke-all)', async () => {
    expect(await isDisabledOnChain(d!, chain(0, 1))).toBe(true);
  });
  it('an unreadable chain is an error, never "still live"', async () => {
    await expect(isDisabledOnChain(d!, chain(null, 0))).rejects.toThrow();
    await expect(isDisabledOnChain(d!, chain(0, null))).rejects.toThrow();
  });
});

// BUGS #109: on Sepolia the revoke was mined and disabled, but the read right after it came from a provider a block
// behind (or the cross-check failed), so K6 said the revoke had not happened and the permission stayed listed.
describe('waitUntilDisabled', () => {
  const answers = (...seq: Array<number | null>) => {
    let i = 0;
    return async (to: string): Promise<Hex | null> => {
      if (to.toLowerCase() === C.NonceEnforcer.toLowerCase()) return word(0);
      const a = seq[Math.min(i++, seq.length - 1)]!;
      return a === null ? null : word(a);
    };
  };
  it('reads again until the chain shows the revoke', async () => {
    expect(await waitUntilDisabled(d!, answers(null, 0, 1), { tries: 5, waitMs: 1 })).toBe(true);
  });
  it('gives up after its tries when the delegation stays live', async () => {
    expect(await waitUntilDisabled(d!, answers(0), { tries: 3, waitMs: 1 })).toBe(false);
  });
});
