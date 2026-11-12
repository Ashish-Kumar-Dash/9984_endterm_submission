/**
 * Session path (§5.12). The session key lives in BC2's separate signer process; this client only asks it to sign and
 * broadcasts what comes back. Nothing here can see the key.
 */
import { isAddressEqual, parseTransaction, type Hex } from 'viem';
import { SignerError, assertChain, isHash, isHexBytes, type Eip1193, type PolicySnapshot, type SignOutcome, type SignRequest, type SignerAdapter } from './adapter.ts';
import type { UnsignedPayload } from '@acl/interfaces';

/** BC2's signer process [S]. It re-checks the digest and the delegation scope itself and never logs its arguments. */
export interface SignerProcessClient {
  signRedemption(payload: UnsignedPayload, approval_digest: Hex, policy_snapshot: PolicySnapshot): Promise<{ raw_tx: Hex }>;
}

export class SessionKeyAdapter implements SignerAdapter {
  readonly kind = 'SessionKey';
  private readonly client: SignerProcessClient;
  private readonly rpc: Eip1193;

  constructor(client: SignerProcessClient, rpc: Eip1193) {
    this.client = client;
    this.rpc = rpc;
  }

  async sign({ payload, approval_digest, policy_snapshot }: SignRequest): Promise<SignOutcome> {
    // A redemption is one call to the DelegationManager. TODO(decision): BC2 to confirm once the session path exists.
    if (payload.kind !== 'TX') throw new SignerError('UNSUPPORTED_KIND');
    if (policy_snapshot?.status !== 'ALLOW_AUTO' || !policy_snapshot.within_delegation_scope) throw new SignerError('POLICY_REFUSED');
    await assertChain(this.rpc, payload.chain_id);

    const { raw_tx } = await this.client.signRedemption(payload, approval_digest, policy_snapshot);
    if (!isHexBytes(raw_tx)) throw new SignerError('WALLET_ERROR');
    assertRawMatches(raw_tx, payload);

    const tx_hash = await this.rpc.request({ method: 'eth_sendRawTransaction', params: [raw_tx] });
    if (!isHash(tx_hash)) throw new SignerError('WALLET_ERROR');
    return { status: 'SUBMITTED', kind: 'TX', tx_hash, raw_tx };
  }
}

/** Refuses to broadcast signed bytes that differ from the approved payload. */
function assertRawMatches(raw: Hex, payload: Extract<UnsignedPayload, { kind: 'TX' }>): void {
  const call = payload.calls[0];
  let tx;
  try {
    tx = parseTransaction(raw as Parameters<typeof parseTransaction>[0]);
  } catch {
    throw new SignerError('PAYLOAD_MISMATCH');
  }
  // A type-4 transaction can re-delegate the session account; a redemption never carries one.
  if ((tx as { authorizationList?: unknown[] }).authorizationList?.length || tx.type === 'eip7702') throw new SignerError('PAYLOAD_MISMATCH');
  const same = call !== undefined && tx.to !== undefined && tx.to !== null && isAddressEqual(tx.to, call.to as Hex) && (tx.value ?? 0n) === BigInt(call.value) && (tx.data ?? '0x').toLowerCase() === call.data.toLowerCase() && tx.chainId === payload.chain_id;
  if (!same) throw new SignerError('PAYLOAD_MISMATCH');
}
