/**
 * MetaMask in the page. Signing goes through BC2's `MetaMaskAdapter` (the same code the signer package tests), so this
 * file only finds the provider, connects, and turns the adapter's result into what the server accepts.
 */
import type { UnsignedPayload } from '@acl/interfaces';
import { SignerError } from '../../signer/src/adapter.ts';
import { MetaMaskAdapter } from '../../signer/src/metamask.ts';
import type { SignRequest, WalletOutcome } from './api.ts';

export interface Provider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export const provider = (): Provider | null => (window as unknown as { ethereum?: Provider }).ethereum ?? null;

/** Asks MetaMask for the account and moves it to the server's chain. Returns the account, or a message to show. */
export async function connect(chainId: number): Promise<{ address: string } | { error: string }> {
  const p = provider();
  if (!p) return { error: 'MetaMask was not found in this browser. Install it, then reload this page.' };
  try {
    const accounts = (await p.request({ method: 'eth_requestAccounts' })) as string[];
    const address = accounts[0];
    if (!address) return { error: 'MetaMask did not share an account.' };
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${chainId.toString(16)}` }] });
    return { address };
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === 4001) return { error: 'You declined in MetaMask.' };
    if (code === 4902) return { error: `MetaMask does not know chain ${chainId}. Add it in MetaMask, then connect again.` };
    return { error: 'MetaMask could not connect. Unlock it and try again.' };
  }
}

/** Sends exactly the payload the server bound to the approved digest. MetaMask shows its own confirmation. */
export async function sign(request_id: string, req: SignRequest): Promise<WalletOutcome> {
  const p = provider();
  if (!p) return { status: 'ERROR', code: 'WALLET_ERROR' };
  try {
    const outcome = await new MetaMaskAdapter(p).sign({ request_id, payload: req.payload as UnsignedPayload, approval_digest: req.approval_digest as `0x${string}` });
    if (outcome.status === 'SUBMITTED' && outcome.kind === 'TX') return { status: 'SUBMITTED', kind: 'TX', tx_hash: outcome.tx_hash };
    if (outcome.status === 'REJECTED') return outcome;
    // Batches and typed data have no K6 yet (pipeline.ts), so the UI does not claim them.
    return { status: 'ERROR', code: 'UNSUPPORTED_KIND' };
  } catch (e) {
    return { status: 'ERROR', code: e instanceof SignerError ? e.code : 'WALLET_ERROR' };
  }
}
