/**
 * What the signer process [S] does with the session key (§5.12, docs/session-permissions.md Decision 1). Pure apart
 * from the key file, so it is tested directly; signerWorker.ts runs it in the child process, the only process that
 * ever holds the key.
 *
 * [S] trusts nothing it is sent. It signs only:
 *   - a TX payload of one call, from the session address, to the DelegationManager v1.3.0, with no value,
 *     calling `redeemDelegations`, on Anvil or Sepolia;
 *   - whose approval digest, recomputed here over the payload and the render model, is the one approved;
 *   - under a policy snapshot of ALLOW_AUTO within the delegation.
 * The bounds on what the redemption can move are on chain (the caveats); this is the check that nothing else gets the
 * session key's signature. Its fee is bounded here too: at most `REDEMPTION_MAX_GAS` gas, at a price no higher than the
 * approved render model's `max_fee_cap_wei` (or `SWEEP_MAX_GAS_PRICE_WEI` when it has none).
 *
 * And one more thing, so the gas ETH the user sent the session key is never stranded (`checkSweep`): a plain ETH
 * transfer of the session address's balance back to the account the key file is named for
 * (<vault>.session-key.<chainId>.<account>), on that chain, with 21,000 gas and a capped gas price. The recipient comes
 * from the key file's own name, never from the request, so even a compromised parent can only send it home.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { approvalDigest, UnsignedPayload, type RenderModel } from '@acl/interfaces';
import { DELEGATION_FRAMEWORK } from '@acl/builder';
import { isAddressEqual, toFunctionSelector, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { KeyProtector } from './key-protector.ts';
import type { PolicySnapshot } from './adapter.ts';

export { RAW_PROTECTOR } from './key-protector.ts';

/** The chains [S] signs for: Anvil and Sepolia. Never mainnet. */
export const SESSION_CHAINS: readonly number[] = [31337, 11155111];
const REDEEM_SELECTOR = toFunctionSelector('redeemDelegations(bytes[],bytes32[],bytes[])');

export interface RedemptionRequest {
  payload: UnsignedPayload;
  approval_digest: Hex;
  render_model: RenderModel;
  policy_snapshot: PolicySnapshot;
  /** Transaction fields the parent read from the node. Not part of what was approved; they cannot change the call. */
  tx: { nonce: number; gas: string; gas_price: string };
}

/** The session key as 0x-hex: read from the key file, or created there on first start. Never rewritten. */
export function loadOrCreateSessionKey(keyPath: string, protector: KeyProtector): Hex {
  if (existsSync(keyPath)) {
    let key: Buffer;
    try {
      key = protector.unprotect(readFileSync(keyPath, 'utf8').trim());
    } catch (e) {
      throw new Error(`cannot read the session key at ${keyPath} (${e instanceof Error ? e.message : String(e)}). It only opens for the Windows user who created it. Nothing was changed.`);
    }
    if (key.length !== 32) throw new Error(`the session key at ${keyPath} is not 32 bytes. Nothing was changed.`);
    return `0x${key.toString('hex')}`;
  }
  const key = randomBytes(32);
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  writeFileSync(keyPath, `${protector.protect(key)}\n`, { mode: 0o600, flag: 'wx' });
  try { chmodSync(keyPath, 0o600); } catch { /* Windows: the user profile's ACL applies */ }
  return `0x${key.toString('hex')}`;
}

export const sessionAddressOf = (key: Hex): Address => privateKeyToAccount(key).address;

/** Null when [S] may sign this; otherwise the refusal code. */
export function checkRedemption(req: RedemptionRequest, session: Address): string | null {
  const parsed = UnsignedPayload.safeParse(req.payload);
  if (!parsed.success) return 'BAD_PAYLOAD';
  const p = parsed.data;
  if (p.kind !== 'TX') return 'NOT_A_REDEMPTION';
  if (!SESSION_CHAINS.includes(p.chain_id)) return 'WRONG_CHAIN';
  if (!isAddressEqual(p.from as Address, session)) return 'NOT_FROM_SESSION';
  const call = p.calls[0]!;
  if (!isAddressEqual(call.to as Address, DELEGATION_FRAMEWORK.contracts.DelegationManager) || call.value !== '0' || call.data.slice(0, 10).toLowerCase() !== REDEEM_SELECTOR) return 'NOT_A_REDEMPTION';
  if (req.policy_snapshot?.status !== 'ALLOW_AUTO' || req.policy_snapshot.within_delegation_scope !== true) return 'POLICY_REFUSED';
  let digest: Hex;
  try {
    digest = approvalDigest(p, null, req.render_model);
  } catch {
    return 'DIGEST_MISMATCH';
  }
  if (digest.toLowerCase() !== req.approval_digest.toLowerCase()) return 'DIGEST_MISMATCH';
  if (!Number.isSafeInteger(req.tx?.nonce) || req.tx.nonce < 0 || typeof req.tx.gas !== 'string' || !/^\d{1,30}$/.test(req.tx.gas) || typeof req.tx.gas_price !== 'string' || !/^\d{1,30}$/.test(req.tx.gas_price)) return 'BAD_TX_FIELDS';
  // The parent reads gas and gas price from the node, so they are not approved: without these bounds a compromised
  // parent could have the session key pay its whole balance as fee for one redemption.
  if (BigInt(req.tx.gas) > REDEMPTION_MAX_GAS) return 'GAS_TOO_HIGH';
  // The user's fee cap is in the render model, which the digest above binds; without one, the sweep's cap.
  const cap = req.render_model.max_fee_cap_wei;
  if (cap !== undefined && (typeof cap !== 'string' || !/^\d{1,78}$/.test(cap))) return 'BAD_TX_FIELDS';
  if (BigInt(req.tx.gas_price) > (cap !== undefined ? BigInt(cap) : SWEEP_MAX_GAS_PRICE_WEI)) return 'GAS_PRICE_TOO_HIGH';
  return null;
}

/**
 * Gas limit [S] signs for a redemption at most. One `redeemDelegations` with its caveat enforcers and the
 * OutcomeAssertions hooks needs a few hundred thousand; the parent asks for the node's estimate plus 20%.
 */
export const REDEMPTION_MAX_GAS = 1_000_000n;

/** Signs the checked redemption. Callers run `checkRedemption` first; this signs exactly the payload's one call. */
export async function signRedemptionTx(key: Hex, req: RedemptionRequest): Promise<Hex> {
  const p = req.payload as Extract<UnsignedPayload, { kind: 'TX' }>;
  const call = p.calls[0]!;
  return privateKeyToAccount(key).signTransaction({
    type: 'legacy',
    chainId: p.chain_id,
    to: call.to as Address,
    value: 0n,
    data: call.data as Hex,
    nonce: req.tx.nonce,
    gas: BigInt(req.tx.gas),
    gasPrice: BigInt(req.tx.gas_price),
  });
}

/** The (chain, account) a session key file belongs to, from its name `<vault>.session-key.<chainId>.<account>`. */
export function sessionKeyOwnerOf(keyPath: string): { chain_id: number; owner: Address } | null {
  const m = /\.session-key\.(\d+)\.(0x[0-9a-fA-F]{40})$/.exec(keyPath);
  if (!m) return null;
  const chain_id = Number(m[1]);
  return Number.isSafeInteger(chain_id) ? { chain_id, owner: m[2] as Address } : null;
}

/** Returning the session key's ETH to its owner: a plain transfer, nothing else. */
export interface SweepRequest {
  chain_id: number;
  /** Must be the owner the key file is named for; [S] checks it and refuses anything else. */
  to: Address;
  /** Wei, decimal. The parent computes balance minus fee; a wrong value can only fail, never go elsewhere. */
  value: string;
  tx: { nonce: number; gas_price: string };
}

export const SWEEP_GAS = 21_000n;
/** Above this a parent could burn the balance as fee instead of returning it. 500 gwei is far above Sepolia's usual. */
export const SWEEP_MAX_GAS_PRICE_WEI = 500n * 10n ** 9n;

/** Null when [S] may sign this return transfer; otherwise the refusal code. */
export function checkSweep(req: SweepRequest, bound: { chain_id: number; owner: Address } | null): string | null {
  if (!bound) return 'NO_OWNER';
  if (!SESSION_CHAINS.includes(req?.chain_id) || req.chain_id !== bound.chain_id) return 'WRONG_CHAIN';
  if (typeof req.to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(req.to) || !isAddressEqual(req.to, bound.owner)) return 'NOT_TO_OWNER';
  if (typeof req.value !== 'string' || !/^\d{1,78}$/.test(req.value) || BigInt(req.value) <= 0n) return 'BAD_TX_FIELDS';
  if (!Number.isSafeInteger(req.tx?.nonce) || req.tx.nonce < 0 || typeof req.tx.gas_price !== 'string' || !/^\d{1,30}$/.test(req.tx.gas_price)) return 'BAD_TX_FIELDS';
  if (BigInt(req.tx.gas_price) > SWEEP_MAX_GAS_PRICE_WEI) return 'GAS_PRICE_TOO_HIGH';
  return null;
}

/** Signs the checked return transfer. Callers run `checkSweep` first; the recipient signed is the bound owner. */
export async function signSweepTx(key: Hex, req: SweepRequest, bound: { chain_id: number; owner: Address }): Promise<Hex> {
  return privateKeyToAccount(key).signTransaction({
    type: 'legacy',
    chainId: bound.chain_id,
    to: bound.owner,
    value: BigInt(req.value),
    data: '0x',
    nonce: req.tx.nonce,
    gas: SWEEP_GAS,
    gasPrice: BigInt(req.tx.gas_price),
  });
}
