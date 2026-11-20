/**
 * Does MetaMask send its RPC traffic (balance reads and your broadcast) through this machine's checking gateway?
 *
 * EIP-1193 gives a page no way to read which RPC URL the wallet uses, and Sepolia is preconfigured in MetaMask with its
 * own provider. So the server asks instead: it picks a random address, the page asks MetaMask for that address's
 * balance, and only if the gateway then sees that exact read arrive with a browser-extension Origin is the wallet on
 * the gateway. A web page cannot send an extension Origin, and nobody else knows the address. A pass is good for two
 * minutes; `/api/confirm` asks for a fresh one, so a wallet switched back to its own provider is caught at signing.
 *
 * Used only when the user chose "Only through this computer's gateway" in Settings (`walletRoute: GATEWAY_ONLY`). The
 * default, MetaMask's own provider, never waits on it: blocking every user on Infura (#126) made the app unusable,
 * because MetaMask refuses to let a page change its built-in Sepolia RPC and the user must edit it by hand.
 *
 * Not covered: MetaMask features that bypass the selected RPC whatever it is (Smart Transactions, MetaMetrics).
 */
import { randomBytes } from 'node:crypto';

export class WalletRouteProbe {
  #address: string | null = null;
  #seenAt = 0;
  readonly #now: () => number;
  readonly #maxAgeMs: number;

  constructor(now: () => number = Date.now, maxAgeMs = 120_000) {
    this.#now = now;
    this.#maxAgeMs = maxAgeMs;
  }

  /** A new random address to ask MetaMask about. Forgets any earlier pass. */
  start(): `0x${string}` {
    this.#address = `0x${randomBytes(20).toString('hex')}`;
    this.#seenAt = 0;
    return this.#address as `0x${string}`;
  }

  /** The gateway's hook for the extension's own requests (`onExtensionRpc`). */
  observe(method: string, params: unknown): void {
    const asked = Array.isArray(params) && typeof params[0] === 'string' ? params[0].toLowerCase() : null;
    if (method === 'eth_getBalance' && this.#address !== null && asked === this.#address) this.#seenAt = this.#now();
  }

  onGateway(): boolean {
    return this.#seenAt > 0 && this.#now() - this.#seenAt <= this.#maxAgeMs;
  }
}
