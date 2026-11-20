/**
 * The wallet in the page. Signing goes through BC2's `MetaMaskAdapter` (the same code the signer package tests), so
 * this file only finds the provider, connects, and turns the adapter's result into what the server accepts.
 *
 * Finding and connecting are wallet-agnostic: EIP-6963 announces whatever is installed, and `eth_requestAccounts`,
 * `wallet_switchEthereumChain` and `wallet_addEthereumChain` are standard everywhere. Signing is not, because
 * `MetaMaskAdapter` is the only `SignerAdapter` for a browser extension. `unverifiedSigningWallet()` is where that
 * boundary is stated, and `sign()` below is where it is enforced.
 */
import type { UnsignedPayload } from '@acl/interfaces';
import { SignerError } from '../../signer/src/adapter.ts';
import { MetaMaskAdapter, type AtomicCapability } from '../../signer/src/metamask.ts';
import type { SignRequest, WalletOutcome } from './api.ts';
import { withGas, type GasMode } from './gas.ts';

export interface Provider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

/** A wallet extension that announced itself (EIP-6963). With several installed, `window.ethereum` is just whichever one won. */
export interface WalletChoice {
  name: string;
  icon: string;
  rdns: string;
  provider: Provider;
}

const found = new Map<string, WalletChoice>();
addEventListener('eip6963:announceProvider', (e) => {
  const d = (e as CustomEvent<{ info?: { name?: unknown; icon?: unknown; rdns?: unknown }; provider?: Provider }>).detail;
  const { name, icon, rdns } = d?.info ?? {};
  if (typeof name !== 'string' || typeof rdns !== 'string' || !d?.provider) return;
  found.set(rdns, { name, rdns, provider: d.provider, icon: typeof icon === 'string' && icon.startsWith('data:image/') ? icon : '' });
});
dispatchEvent(new Event('eip6963:requestProvider'));

/** The wallet the user picked, kept across reloads so signing uses the wallet that connected. */
const CHOSEN_KEY = 'acl.wallet';
let chosen: string | null = (() => {
  try { return localStorage.getItem(CHOSEN_KEY); } catch { return null; }
})();

export const wallets = (): WalletChoice[] => [...found.values()];

/** The wallet Connect opens without asking (Settings). Per browser, because the installed wallets are. */
const DEFAULT_KEY = 'acl.defaultWallet';
export function defaultWallet(): string | null {
  try { return localStorage.getItem(DEFAULT_KEY); } catch { return null; }
}
export function setDefaultWallet(rdns: string | null): void {
  try { rdns ? localStorage.setItem(DEFAULT_KEY, rdns) : localStorage.removeItem(DEFAULT_KEY); } catch { /* storage blocked: Connect keeps asking */ }
}

/**
 * The picked wallet, else `window.ethereum`. A picked wallet that has not announced itself gives null, never the
 * default: falling back would send a signature request to a different wallet than the one the user connected.
 */
export const provider = (): Provider | null =>
  chosen ? (found.get(chosen)?.provider ?? null) : ((window as unknown as { ethereum?: Provider }).ethereum ?? null);

function choose(rdns: string | null): void {
  chosen = rdns;
  try { rdns ? localStorage.setItem(CHOSEN_KEY, rdns) : localStorage.removeItem(CHOSEN_KEY); } catch { /* private window: this page load only */ }
}

/** MetaMask's EIP-6963 rdns, and its Flask and beta builds (`io.metamask.flask`). */
const VERIFIED_SIGNING_RDNS = /^io\.metamask(\.|$)/;

/**
 * The connected wallet's name when this build does not cover signing with it, else null.
 *
 * Any announced wallet can connect: that path uses only standard methods. Signing cannot, because the batch
 * (EIP-5792) and permission (ERC-7715) paths in `MetaMaskAdapter` depend on behaviour only MetaMask is tested
 * against, and because the gateway workaround in `manualGatewaySteps` reads MetaMask's own validation messages. So
 * the UI names the boundary instead of sending a signature request through an adapter no test covers.
 *
 * This bounds compatibility, not security, and is not an anti-impersonation check: both an EIP-6963 `rdns` and the
 * `isMetaMask` flag are asserted by the extension and cannot be verified from the page. An extension claiming to be
 * MetaMask reaches exactly the adapter it reached before this function existed. What it does is stop a wallet that
 * reports itself honestly from being driven through an adapter written for a different one. Nothing the access layer
 * checks rests on it either way: by the time any adapter is called the payload is already the one bound to the
 * approved digest (signer/src/adapter.ts).
 */
export function unverifiedSigningWallet(): string | null {
  if (chosen) return VERIFIED_SIGNING_RDNS.test(chosen) ? null : (found.get(chosen)?.name ?? chosen);
  // No pick: `window.ethereum`, which announced nothing, so its own flag is all there is to go on.
  const p = provider() as (Provider & { isMetaMask?: boolean }) | null;
  // Nothing connected at all is the "Connect a wallet to sign" case, not this one.
  return !p || p.isMetaMask === true ? null : 'This wallet';
}

/**
 * Where the checking gateway listens, for the callers that have no value to pass.
 *
 * `Session.rpc_url` is optional, so both entry points below default to this rather than each carrying its own literal:
 * a gateway that moved would otherwise be corrected in one of them and not the other, and the quiet failure mode is
 * MetaMask being pointed at a port nothing is serving.
 */
export const DEFAULT_GATEWAY_RPC = 'http://127.0.0.1:8545';

/** The network entry this app asks MetaMask to use, so reads and broadcasts go through [13] rather than the wallet's own provider. */
export function gatewayChainParams(chainId: number, rpcUrl: string) {
  return {
    chainId: `0x${chainId.toString(16)}`,
    chainName: chainId === 11155111 ? 'Sepolia (ACL Hardened Gateway)' : chainId === 31337 ? 'Anvil (ACL Local)' : `Chain ${chainId}`,
    rpcUrls: [rpcUrl],
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    blockExplorerUrls: chainId === 11155111 ? ['https://sepolia.etherscan.io'] : [],
  };
}

/**
 * MetaMask will not take a new RPC URL through wallet_addEthereumChain for a network it already has when that
 * network's symbol is not a 1-6 character string equal to what we send. Its built-in Sepolia uses "SepoliaETH"
 * (10 characters), so no value can pass both checks (metamask-extension add-ethereum-chain.ts and
 * ethereum-chain-utils.ts). The user has to add the gateway URL to that network by hand once.
 */
export function manualGatewaySteps(message: string, chainId: number, rpcUrl: string): string | null {
  if (!/does not match currency symbol|1-6 character string 'nativeCurrency\.symbol'/.test(message)) return null;
  const name = chainId === 11155111 ? 'Sepolia' : `chain ${chainId}`;
  return `MetaMask cannot switch its built-in ${name} network to this machine's gateway from a web page. In MetaMask, open the network menu, choose Edit on ${name}, add the RPC URL ${rpcUrl}, select it, then press Check again.`;
}

/**
 * Points MetaMask at the local checking gateway for this chain, on purpose rather than only as a fallback.
 *
 * EIP-1193 has no way to read which RPC URL a wallet is using for a chain, so the app cannot detect that MetaMask is
 * on its own provider (Infura, for a preconfigured Sepolia) and must not pretend it can. It offers the switch instead
 * and leaves the decision with the user: MetaMask shows its own add-network prompt, and declining changes nothing.
 *
 * Without this, `connect()` only reaches `wallet_addEthereumChain` through the 4902 "unrecognized chain" path, which
 * never fires for a chain the wallet already knows - so MetaMask's balance reads and its broadcast stay outside the
 * gateway's Host/Origin checks, method allowlist, DLP scan and egress records.
 */
export async function useLocalGateway(chainId: number, rpcUrl: string = DEFAULT_GATEWAY_RPC): Promise<{ ok: true } | { error: string }> {
  const p = provider();
  if (!p) return { error: 'MetaMask was not found in this browser.' };
  try {
    await p.request({ method: 'wallet_addEthereumChain', params: [gatewayChainParams(chainId, rpcUrl)] });
    return { ok: true };
  } catch (e: any) {
    if (e?.code === 4001) return { error: 'You declined the network change in MetaMask. Nothing was changed.' };
    const manual = manualGatewaySteps(String(e?.message ?? ''), chainId, rpcUrl);
    if (manual) return { error: manual };
    return { error: `MetaMask would not use the local gateway: ${e?.message || 'Unknown error'}` };
  }
}

/**
 * Asks MetaMask for the account and moves it to the server's chain (prompting to add it via Egress Gateway if needed).
 * Returns the account, or a message to show.
 *
 * `gatewayAdded` says whether this call is what put the gateway network into MetaMask. It is false whenever the wallet
 * already knew the chain, which is the common case for Sepolia - the UI uses it to offer `useLocalGateway()`, never to
 * claim where MetaMask's traffic actually goes.
 */
export async function connect(chainId: number, rpcUrl: string = DEFAULT_GATEWAY_RPC, rdns?: string): Promise<{ address: string; gatewayAdded: boolean } | { error: string }> {
  // No announced wallet clears an old pick, so a stale one never blocks `window.ethereum`.
  choose(rdns && found.has(rdns) ? rdns : null);
  const p = provider();
  const name = (chosen && found.get(chosen)?.name) || 'MetaMask';
  // The wallet's own words, so a refusal the user did not make (a hidden test network, a pending prompt) is visible.
  const said = (e: any) => (e?.message ? ` (${name}: ${e.message})` : '');
  if (!p) return { error: `${name} was not found in this browser. Install it, then reload this page.` };
  try {
    const accounts = (await p.request({ method: 'eth_requestAccounts' })) as string[];
    const address = accounts[0];
    if (!address) return { error: `${name} did not share an account.` };

    const chainIdHex = `0x${chainId.toString(16)}`;
    let gatewayAdded = false;
    try {
      await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chainIdHex }] });
    } catch (switchErr: any) {
      const switchCode = switchErr?.code ?? switchErr?.data?.originalError?.code;
      // 4902 indicates chain is not configured in MetaMask yet
      if (switchCode === 4902 || switchErr?.message?.includes('Unrecognized chain') || switchErr?.message?.includes('wallet_addEthereumChain')) {
        try {
          await p.request({ method: 'wallet_addEthereumChain', params: [gatewayChainParams(chainId, rpcUrl)] });
          gatewayAdded = true;
        } catch (addErr: any) {
          if (addErr?.code === 4001) return { error: `You declined adding the network in ${name}.${said(addErr)}` };
          return { error: `Failed to add network in ${name}: ${addErr?.message || 'Unknown error'}` };
        }
      } else if (switchCode === 4001) {
        return { error: `${name} did not switch to chain ${chainId}.${said(switchErr)}` };
      } else {
        throw switchErr;
      }
    }
    return { address, gatewayAdded };
  } catch (e: any) {
    if (e?.code === 4001) return { error: `You declined in ${name}.${said(e)}` };
    return { error: `${name} could not connect: ${e?.message || 'Unlock it and try again.'}` };
  }
}

/**
 * Withdraws this site's access to the account in MetaMask (EIP-2255), so the next Connect asks again. Wallets without
 * the method keep the permission; the page forgets the account either way.
 */
export async function disconnect(): Promise<void> {
  await provider()?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => undefined);
}

/** What MetaMask reports for this account on this chain (EIP-5792). `supported`: already a smart account. */
export async function atomicStatus(address: string, chainId: number): Promise<AtomicCapability> {
  const p = provider();
  return p ? new MetaMaskAdapter(p).atomicCapability(address, chainId) : 'unsupported';
}

const BATCH_POLL_MS = 2_000;
/** Under the server's 10-minute wallet timeout, which also covers the time the user spends in MetaMask. */
const BATCH_WAIT_MS = 5 * 60_000;

export interface LandedOutcome {
  ok: boolean;
  tx_hash?: string;
  detail?: string;
}

/**
 * The one transaction a sent batch landed in, or an informative failure detail. EIP-5792 status 100 is pending;
 * from 200 on the batch is done, including 500 (reverted on-chain), which still names the transaction so the
 * server records the revert.
 */
async function landedIn(adapter: MetaMaskAdapter, callsId: string): Promise<LandedOutcome> {
  const deadline = Date.now() + BATCH_WAIT_MS;
  let lastStatus: number | null = null;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    try {
      const r = await adapter.callsStatus(callsId);
      lastStatus = r.status;
      if (r.status >= 200) {
        if (r.tx_hashes.length === 1) return { ok: true, tx_hash: r.tx_hashes[0]! };
        if (r.status === 500) {
          const tx = r.tx_hashes[0];
          return { ok: false, detail: `Batch reverted on-chain (status 500)${tx ? `; transaction: ${tx}` : ''}` };
        }
        return { ok: false, detail: `Batch completed with status ${r.status} but unexpected transaction count (${r.tx_hashes.length})` };
      }
    } catch (e: any) {
      lastError = String(e?.message || e || '');
    }
    await new Promise((done) => setTimeout(done, BATCH_POLL_MS));
  }
  return {
    ok: false,
    detail: `Batch timed out waiting to confirm after 5 minutes (calls ID: ${callsId}${lastStatus !== null ? `, last status: ${lastStatus}` : ''}${lastError ? `, last error: ${lastError}` : ''})`,
  };
}

/** Sends exactly the payload the server bound to the approved digest. MetaMask shows its own confirmation. */
export async function sign(request_id: string, req: SignRequest, gas: GasMode): Promise<WalletOutcome> {
  const p = provider();
  if (!p) return { status: 'ERROR', code: 'WALLET_ERROR' };
  // The Confirm button is already disabled for an unverified wallet (Chat `Confirm`). This is the same refusal where
  // it does not depend on the UI having got it right: nothing reaches `MetaMaskAdapter` through another extension.
  const unverified = unverifiedSigningWallet();
  if (unverified) return { status: 'ERROR', code: 'WALLET_ERROR', detail: `${unverified} is not a verified signing wallet in this build. Signing is tested only with MetaMask.` };
  const payload = req.payload as UnsignedPayload;
  try {
    const adapter = new MetaMaskAdapter(withGas(p, gas));
    // The server builds a batch only for an account MetaMask reported as already upgraded. If that changed, stop: on
    // `ready`, MetaMask would ask for the EIP-7702 upgrade inside this payment.
    if (payload.kind === 'BATCH' && (await adapter.atomicCapability(payload.from, payload.chain_id)) !== 'supported') return { status: 'ERROR', code: 'UNSUPPORTED_KIND' };
    const outcome = await adapter.sign({ request_id, payload, approval_digest: req.approval_digest as `0x${string}` });
    if (outcome.status === 'SUBMITTED' && outcome.kind === 'TX') return { status: 'SUBMITTED', kind: 'TX', tx_hash: outcome.tx_hash };
    if (outcome.status === 'SUBMITTED' && outcome.kind === 'CALLS') {
      const landed = await landedIn(adapter, outcome.calls_id);
      return landed.ok && landed.tx_hash
        ? { status: 'SUBMITTED', kind: 'CALLS', calls_id: outcome.calls_id, tx_hash: landed.tx_hash }
        : { status: 'ERROR', code: 'WALLET_ERROR', detail: landed.detail ?? 'Batch failed in wallet' };
    }
    if (outcome.status === 'REJECTED') return outcome;
    // The server recovers the signer over the approved typed data itself (K6 for typed data) before claiming anything.
    if (outcome.status === 'SIGNED') return { status: 'SIGNED', kind: 'TYPED_DATA', signature: outcome.signature };
    // ERC-7715: MetaMask built and signed the delegation. The server decodes it and checks the scope (K6).
    if (outcome.status === 'GRANTED') return { status: 'GRANTED', kind: 'PERMISSION', context: outcome.context, delegation_manager: outcome.delegation_manager };
    return { status: 'ERROR', code: 'UNSUPPORTED_KIND' };
  } catch (e) {
    if (!(e instanceof SignerError)) return { status: 'ERROR', code: 'WALLET_ERROR' };
    return e.detail ? { status: 'ERROR', code: e.code, detail: e.detail } : { status: 'ERROR', code: e.code };
  }
}
