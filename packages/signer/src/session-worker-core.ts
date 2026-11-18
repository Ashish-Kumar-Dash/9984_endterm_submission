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
 * session key's signature.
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
  if (!Number.isSafeInteger(req.tx?.nonce) || req.tx.nonce < 0 || !/^\d+$/.test(req.tx.gas) || !/^\d+$/.test(req.tx.gas_price)) return 'BAD_TX_FIELDS';
  return null;
}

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
