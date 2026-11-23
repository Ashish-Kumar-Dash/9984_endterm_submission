/**
 * Signer adapter (architecture §5.12). Owner: H2 (adapter), BC2 (signer process).
 *
 * One interface, three signers: MetaMask (via the UI), SessionKey (via the separate signer process) and AnvilTestSigner
 * (test builds only). The same pipeline runs in the demo, CI and the harness. No adapter here ever holds the user's key
 * or the session key.
 *
 * The payload passed in must be the one `RequestFlow.sendToWallet` returned, so it has already been checked against the
 * approved digest. This file has no Node imports: the MetaMask path runs in the browser.
 */
import type { PolicyStatus, RenderModel, UnsignedPayload } from '@acl/interfaces';
import { toHex, type Hex } from 'viem';

/** EIP-1193: a wallet provider, or a JSON-RPC client with the same shape. */
export interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** What the signer process needs to re-check R9 itself (§5.12). TODO(decision): BC2 to extend this (period spend, caps). */
export interface PolicySnapshot {
  status: PolicyStatus;
  within_delegation_scope: boolean;
}

export interface SignRequest {
  request_id: string;
  payload: UnsignedPayload;
  approval_digest: Hex;
  /** Required on the session path. */
  policy_snapshot?: PolicySnapshot;
  /** The session path: what was verified and bound into the digest, so [S] can recompute it itself. */
  render_model?: RenderModel;
}

export type SignOutcome =
  /** `raw_tx` is present when this adapter saw the signed bytes (MetaMask never exposes them). */
  | { status: 'SUBMITTED'; kind: 'TX'; tx_hash: Hex; raw_tx?: Hex }
  /** `tx_hash`: the one transaction the batch landed in, once the wallet reports it (`wallet_getCallsStatus`). */
  | { status: 'SUBMITTED'; kind: 'CALLS'; calls_id: string; tx_hash?: Hex }
  | { status: 'SIGNED'; kind: 'TYPED_DATA'; signature: Hex }
  /**
   * ERC-7715: the wallet granted a permission. `context` is the encoded delegation it built and signed; K6 decodes it
   * and checks it is inside the approved scope before anything is stored.
   */
  | { status: 'GRANTED'; kind: 'PERMISSION'; context: Hex; delegation_manager: Hex }
  /** The user declined in the wallet. */
  | { status: 'REJECTED' }
  /**
   * The wallet cannot run the batch atomically, so nothing was sent. Dropping the assertions here would change what was
   * approved: the orchestrator must rebuild in simulation-only mode, re-verify, ask again, and record the fallback (§5.9).
   */
  | { status: 'ATOMIC_UNSUPPORTED'; capability: 'unsupported' };

export const SIGNER_ERRORS = [
  'WRONG_CHAIN', 'ACCOUNT_MISMATCH', 'WALLET_ERROR', 'UNSUPPORTED_KIND', 'SIGNATURE_MISMATCH', 'POLICY_REFUSED', 'PAYLOAD_MISMATCH', 'NOT_A_TEST_ACCOUNT', 'NOT_A_TEST_BUILD',
  /** The network's fee per gas is above the cap bound into the approval (RenderModel `max_fee_cap_wei`): nothing was sent. */
  'FEE_CAP_EXCEEDED',
] as const;
export type SignerErrorCode = (typeof SIGNER_ERRORS)[number];

/**
 * The message is the fixed code only. `detail` is the wallet's own code and text: untrusted, shown to the user under
 * "More info" and nowhere else (never sent to the server or the model, never used in logic).
 */
export class SignerError extends Error {
  readonly code: SignerErrorCode;
  readonly detail?: string;

  constructor(code: SignerErrorCode, detail?: string) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

export interface SignerAdapter {
  readonly kind: 'MetaMask' | 'SessionKey' | 'AnvilTestSigner';
  sign(request: SignRequest): Promise<SignOutcome>;
}

/** K6 post-verification (BC1): after mining, do the security fields equal the verified payload? */
export type PostVerify = (payload: UnsignedPayload, outcome: SignOutcome) => Promise<boolean>;

/**
 * @internal Test-only convenience wrapper (runtime orchestrator uses `confirm()` + `settle()`).
 * Signs, then runs K6 on anything sent to the chain. `post_verified` is null when there is no transaction to check.
 * A K6 hook that throws counts as a failed check.
 */
export async function signAndVerify(adapter: SignerAdapter, request: SignRequest, k6: PostVerify): Promise<{ outcome: SignOutcome; post_verified: boolean | null }> {
  const outcome = await adapter.sign(request);
  if (outcome.status !== 'SUBMITTED') return { outcome, post_verified: null };
  let post_verified = false;
  try {
    post_verified = await k6(request.payload, outcome);
  } catch {
    // Fails closed.
  }
  return { outcome, post_verified };
}

export const isHash = (x: unknown): x is Hex => typeof x === 'string' && /^0x[0-9a-fA-F]{64}$/.test(x);
export const isHexBytes = (x: unknown): x is Hex => typeof x === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(x);
export const chainHex = (chainId: number): Hex => toHex(chainId);
export const rpcCall = (c: { to: string; value: string; data: string }) => ({ to: c.to, value: toHex(BigInt(c.value)), data: c.data });

/** The wallet must hold the account the payload is from; otherwise it rejects without a prompt and only a generic error comes back. */
export async function assertAccount(rpc: Eip1193, from: string): Promise<void> {
  const accounts = await rpc.request({ method: 'eth_accounts' }).catch(() => {
    throw new SignerError('WALLET_ERROR');
  });
  if (!Array.isArray(accounts) || !accounts.some((a) => typeof a === 'string' && a.toLowerCase() === from.toLowerCase())) throw new SignerError('ACCOUNT_MISMATCH');
}

/** Refuses to sign if the provider is on a different chain than the payload. */
export async function assertChain(rpc: Eip1193, chainId: number): Promise<void> {
  const reported = await rpc.request({ method: 'eth_chainId' }).catch(() => {
    throw new SignerError('WALLET_ERROR');
  });
  if (typeof reported !== 'string' || !/^0x[0-9a-fA-F]+$/.test(reported) || BigInt(reported) !== BigInt(chainId)) throw new SignerError('WRONG_CHAIN');
}
