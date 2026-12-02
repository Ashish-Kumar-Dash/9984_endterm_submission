// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';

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

describe('sign() allows standard TX and TYPED_DATA on non-MetaMask EIP-6963 wallets with a warning, while gating ERC-7715 (F-02)', () => {
  const signerAccount = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
  const FROM = signerAccount.address;
  const TO = '0x2222222222222222222222222222222222222222';
  const TX_HASH = `0x${'12'.repeat(32)}`;

  it('allows TX signing on Rabby while unverifiedSigningWallet() still reports Rabby for the UI warning', async () => {
    const { mod, providers } = await load({ announce: [RABBY], picked: 'io.rabby' });
    expect(mod.unverifiedSigningWallet()).toBe('Rabby');

    providers.get('io.rabby')!.request.mockImplementation(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'eth_accounts') return [FROM];
      if (method === 'eth_sendTransaction') return TX_HASH;
      throw new Error(`unexpected ${method}`);
    });

    const outcome = await mod.sign('req-tx', {
      payload: { kind: 'TX', from: FROM, chain_id: 11155111, calls: [{ to: TO, value: '1000', data: '0x' }] },
      approval_digest: `0x${'ab'.repeat(32)}`,
    } as never, 'medium');

    expect(outcome).toEqual({ status: 'SUBMITTED', kind: 'TX', tx_hash: TX_HASH });
  });

  it('allows TYPED_DATA signing on Rabby (used for EIP-712 delegation fallback)', async () => {
    const { mod, providers } = await load({ announce: [RABBY], picked: 'io.rabby' });
    const typedData = {
      domain: { name: 'DelegationManager', version: '1', chainId: 11155111, verifyingContract: TO },
      types: { Mail: [{ name: 'contents', type: 'string' }] },
      primaryType: 'Mail',
      message: { contents: 'hello' },
    };
    const sig = await signerAccount.signTypedData(typedData as never);

    providers.get('io.rabby')!.request.mockImplementation(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'eth_accounts') return [FROM];
      if (method === 'eth_signTypedData_v4') return sig;
      throw new Error(`unexpected ${method}`);
    });

    const outcome = await mod.sign('req-td', {
      payload: { kind: 'TYPED_DATA', from: FROM, chain_id: 11155111, typed_data: typedData },
      approval_digest: `0x${'ab'.repeat(32)}`,
    } as never, 'medium');

    expect(outcome).toEqual({ status: 'SIGNED', kind: 'TYPED_DATA', signature: sig });
  });

  it('gates PERMISSION_REQUEST (ERC-7715) on non-MetaMask wallets and returns UNSUPPORTED_KIND when wallet_requestExecutionPermissions is unsupported', async () => {
    const { mod: rabbyMod, providers: rabbyProviders } = await load({ announce: [RABBY], picked: 'io.rabby' });
    const permReq = {
      payload: { kind: 'PERMISSION_REQUEST', from: FROM, chain_id: 11155111, request: { chainId: '0xaa36a7' } },
      approval_digest: `0x${'ab'.repeat(32)}`,
    };
    const r1 = await rabbyMod.sign('req-p1', permReq as never, 'medium');
    expect(r1).toMatchObject({ status: 'ERROR', code: 'UNSUPPORTED_KIND' });
    expect(rabbyProviders.get('io.rabby')!.request).not.toHaveBeenCalled();

    const { mod: mmMod, providers: mmProviders } = await load({ announce: [METAMASK], picked: 'io.metamask' });
    mmProviders.get('io.metamask')!.request.mockImplementation(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'eth_accounts') return [FROM];
      if (method === 'wallet_requestExecutionPermissions') throw Object.assign(new Error('Method not supported'), { code: -32601 });
      throw new Error(`unexpected ${method}`);
    });
    const r2 = await mmMod.sign('req-p2', permReq as never, 'medium');
    expect(r2).toMatchObject({ status: 'ERROR', code: 'UNSUPPORTED_KIND' });
  });
});

describe('sign() says why a MetaMask batch did not land', () => {
  const FROM = '0x1111111111111111111111111111111111111111';
  const request = {
    payload: { kind: 'BATCH', from: FROM, chain_id: 11155111, calls: [{ to: '0x2222222222222222222222222222222222222222', value: '1000', data: '0x' }] },
    approval_digest: `0x${'ab'.repeat(32)}`,
  };

  it('names the EIP-5792 status when MetaMask gives up on the batch, instead of a bare WALLET_ERROR', async () => {
    const { mod, providers } = await load({ announce: [METAMASK], picked: 'io.metamask' });
    const answers: Record<string, unknown> = {
      eth_chainId: '0xaa36a7',
      eth_accounts: [FROM],
      wallet_getCapabilities: { '0xaa36a7': { atomic: { status: 'supported' } } },
      wallet_sendCalls: { id: '0xbatch01' },
      wallet_getCallsStatus: { status: 400, receipts: [] },
    };
    providers.get('io.metamask')!.request.mockImplementation(async ({ method }: { method: string }) => {
      if (method in answers) return answers[method];
      throw new Error(`unexpected ${method}`);
    });
    const outcome = await mod.sign('req-2', request as never, 'medium');
    expect(outcome).toMatchObject({ status: 'ERROR', code: 'WALLET_ERROR' });
    expect('detail' in outcome && outcome.detail).toMatch(/status 400 \(not included on chain/);
  });
});
