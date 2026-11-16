/**
 * MetaMask in the page. Signing goes through BC2's `MetaMaskAdapter` (the same code the signer package tests), so this
 * file only finds the provider, connects, and turns the adapter's result into what the server accepts.
 */
import type { UnsignedPayload } from '@acl/interfaces';
import { SignerError } from '../../signer/src/adapter.ts';
import { MetaMaskAdapter } from '../../signer/src/metamask.ts';
import type { SignRequest, WalletOutcome } from './api.ts';
import { withGas, type GasMode } from './gas.ts';

export interface Provider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export const provider = (): Provider | null => (window as unknown as { ethereum?: Provider }).ethereum ?? null;

/** Asks MetaMask for the account and moves it to the server's chain (prompting to add it via Egress Gateway if needed). Returns the account, or a message to show. */
export async function connect(chainId: number, rpcUrl = 'http://127.0.0.1:8545'): Promise<{ address: string } | { error: string }> {
  const p = provider();
  if (!p) return { error: 'MetaMask was not found in this browser. Install it, then reload this page.' };
  try {
    const accounts = (await p.request({ method: 'eth_requestAccounts' })) as string[];
    const address = accounts[0];
    if (!address) return { error: 'MetaMask did not share an account.' };

    const chainIdHex = `0x${chainId.toString(16)}`;
    try {
      await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chainIdHex }] });
    } catch (switchErr: any) {
      const switchCode = switchErr?.code ?? switchErr?.data?.originalError?.code;
      // 4902 indicates chain is not configured in MetaMask yet
      if (switchCode === 4902 || switchErr?.message?.includes('Unrecognized chain') || switchErr?.message?.includes('wallet_addEthereumChain')) {
        try {
          await p.request({
            method: 'wallet_addEthereumChain',
            params: [
              {
                chainId: chainIdHex,
                chainName: chainId === 11155111 ? 'Sepolia (ACL Hardened Gateway)' : chainId === 31337 ? 'Anvil (ACL Local)' : `Chain ${chainId}`,
                rpcUrls: [rpcUrl],
                nativeCurrency: { name: 'SepoliaETH', symbol: 'ETH', decimals: 18 },
                blockExplorerUrls: chainId === 11155111 ? ['https://sepolia.etherscan.io'] : [],
              },
            ],
          });
        } catch (addErr: any) {
          if (addErr?.code === 4001) return { error: 'You declined adding the network in MetaMask.' };
          return { error: `Failed to add network in MetaMask: ${addErr?.message || 'Unknown error'}` };
        }
      } else if (switchCode === 4001) {
        return { error: 'You declined switching networks in MetaMask.' };
      } else {
        throw switchErr;
      }
    }
    return { address };
  } catch (e: any) {
    if (e?.code === 4001) return { error: 'You declined in MetaMask.' };
    return { error: `MetaMask could not connect: ${e?.message || 'Unlock it and try again.'}` };
  }
}

/**
 * Withdraws this site's access to the account in MetaMask (EIP-2255), so the next Connect asks again. Wallets without
 * the method keep the permission; the page forgets the account either way.
 */
export async function disconnect(): Promise<void> {
  await provider()?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => undefined);
}

/** Sends exactly the payload the server bound to the approved digest. MetaMask shows its own confirmation. */
export async function sign(request_id: string, req: SignRequest, gas: GasMode): Promise<WalletOutcome> {
  const p = provider();
  if (!p) return { status: 'ERROR', code: 'WALLET_ERROR' };
  try {
    const outcome = await new MetaMaskAdapter(withGas(p, gas)).sign({ request_id, payload: req.payload as UnsignedPayload, approval_digest: req.approval_digest as `0x${string}` });
    if (outcome.status === 'SUBMITTED' && outcome.kind === 'TX') return { status: 'SUBMITTED', kind: 'TX', tx_hash: outcome.tx_hash };
    if (outcome.status === 'REJECTED') return outcome;
    // Batches and typed data have no K6 yet (pipeline.ts), so the UI does not claim them.
    return { status: 'ERROR', code: 'UNSUPPORTED_KIND' };
  } catch (e) {
    return { status: 'ERROR', code: e instanceof SignerError ? e.code : 'WALLET_ERROR' };
  }
}
