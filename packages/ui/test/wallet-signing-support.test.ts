// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

/**
 * The signing boundary: any announced wallet may connect, only MetaMask may sign (wallet.ts). These tests pin both
 * halves — the name the UI shows, and the refusal in `sign()` that does not depend on the UI having got it right.
 */

interface Announced {
  rdns: string;
  name: string;
}

/**
 * A fresh `wallet.ts`. The module registers its EIP-6963 listener and then asks for providers at import time, so the
 * answer has to be waiting before the import; `chosen` is read from localStorage at import time too.
 */
async function load(opts: { announce?: Announced[]; picked?: string | null; ethereum?: unknown } = {}) {
  const { announce = [], picked = null, ethereum } = opts;
  vi.resetModules();
  localStorage.clear();
  if (picked) localStorage.setItem('acl.wallet', picked);
  if (ethereum === undefined) delete (window as unknown as { ethereum?: unknown }).ethereum;
  else (window as unknown as { ethereum?: unknown }).ethereum = ethereum;

  const providers = new Map<string, { request: ReturnType<typeof vi.fn> }>();
  const answer = () => {
    for (const w of announce) {
      const provider = { request: vi.fn() };
      providers.set(w.rdns, provider);
      dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { name: w.name, rdns: w.rdns, icon: '' }, provider } }));
    }
  };
  addEventListener('eip6963:requestProvider', answer);
  try {
    return { mod: await import('../app/wallet.ts'), providers };
  } finally {
    removeEventListener('eip6963:requestProvider', answer);
  }
}

const METAMASK = { rdns: 'io.metamask', name: 'MetaMask' };
const RABBY = { rdns: 'io.rabby', name: 'Rabby' };

describe('which connected wallet this build will sign with', () => {
  it('accepts MetaMask', async () => {
    const { mod } = await load({ announce: [METAMASK], picked: 'io.metamask' });
    expect(mod.unverifiedSigningWallet()).toBeNull();
  });

  it('accepts a MetaMask Flask build', async () => {
    const { mod } = await load({ announce: [{ rdns: 'io.metamask.flask', name: 'MetaMask Flask' }], picked: 'io.metamask.flask' });
    expect(mod.unverifiedSigningWallet()).toBeNull();
  });

  it('names another announced wallet rather than signing with it', async () => {
    const { mod } = await load({ announce: [METAMASK, RABBY], picked: 'io.rabby' });
    expect(mod.unverifiedSigningWallet()).toBe('Rabby');
  });

  it('matches on an rdns boundary, not a prefix', async () => {
    const { mod } = await load({ announce: [{ rdns: 'io.metamaskery', name: 'Metamaskery' }], picked: 'io.metamaskery' });
    expect(mod.unverifiedSigningWallet()).toBe('Metamaskery');
  });

  it('falls back to the rdns when the picked wallet never announced itself', async () => {
    const { mod } = await load({ picked: 'io.rabby' });
    expect(mod.unverifiedSigningWallet()).toBe('io.rabby');
  });

  it('accepts an unannounced window.ethereum that says it is MetaMask', async () => {
    const { mod } = await load({ ethereum: { request: vi.fn(), isMetaMask: true } });
    expect(mod.unverifiedSigningWallet()).toBeNull();
  });

  it('flags an unannounced window.ethereum that does not', async () => {
    const { mod } = await load({ ethereum: { request: vi.fn() } });
    expect(mod.unverifiedSigningWallet()).toBe('This wallet');
  });

  it('says nothing when no wallet is connected at all: that is the Connect case', async () => {
    const { mod } = await load();
    expect(mod.unverifiedSigningWallet()).toBeNull();
  });
});

describe('sign() refuses an unverified wallet without the UI', () => {
  const request = {
    payload: { kind: 'TX', from: '0x1111111111111111111111111111111111111111', chain_id: 11155111 },
    approval_digest: `0x${'ab'.repeat(32)}`,
  };

  it('returns WALLET_ERROR naming the wallet and never calls the provider', async () => {
    const { mod, providers } = await load({ announce: [RABBY], picked: 'io.rabby' });
    const outcome = await mod.sign('req-1', request as never, 'medium');
    expect(outcome).toMatchObject({ status: 'ERROR', code: 'WALLET_ERROR' });
    expect('detail' in outcome && outcome.detail).toContain('Rabby');
    expect(providers.get('io.rabby')!.request).not.toHaveBeenCalled();
  });
});
