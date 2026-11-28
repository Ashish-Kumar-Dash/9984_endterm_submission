/**
 * Session path (§5.12). The session key lives in the separate signer process [S] (signerWorker.ts); this adapter only
 * asks it to sign and broadcasts what comes back. Nothing here can see the key.
 *
 * It reads the transaction fields [S] cannot (nonce, gas, gas price) from the node. They are not part of what was
 * approved and cannot change the call: [S] signs exactly the payload's one call, and the signed bytes are compared
 * with the payload again here before anything is broadcast.
 */
import { isAddressEqual, parseTransaction, type Hex } from 'viem';
import { SignerError, assertChain, isHash, isHexBytes, rpcCall, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from './adapter.ts';
import type { UnsignedPayload } from '@acl/interfaces';
import type { RedemptionRequest } from './session-worker-core.ts';

/** [S]. It re-checks the digest and the policy snapshot itself and never logs its arguments. */
export interface SignerProcessClient {
  signRedemption(request: RedemptionRequest): Promise<{ raw_tx: Hex }>;
}

export class SessionKeyAdapter implements SignerAdapter {
  readonly kind = 'SessionKey';
  private readonly client: SignerProcessClient;
  private readonly rpc: Eip1193;

  constructor(client: SignerProcessClient, rpc: Eip1193) {
    this.client = client;
    this.rpc = rpc;
  }

  async sign({ payload, approval_digest, policy_snapshot, render_model }: SignRequest): Promise<SignOutcome> {
    // A redemption is one call to the DelegationManager.
    if (payload.kind !== 'TX') throw new SignerError('UNSUPPORTED_KIND');
    if (policy_snapshot?.status !== 'ALLOW_AUTO' || !policy_snapshot.within_delegation_scope || !render_model) throw new SignerError('POLICY_REFUSED');
    await assertChain(this.rpc, payload.chain_id);

    const call = payload.calls[0]!;
    let tx: RedemptionRequest['tx'];
    try {
      const [nonce, gas, gasPrice] = (await Promise.all([
        this.rpc.request({ method: 'eth_getTransactionCount', params: [payload.from, 'pending'] }),
        this.rpc.request({ method: 'eth_estimateGas', params: [{ from: payload.from, ...rpcCall(call) }] }),
        this.rpc.request({ method: 'eth_gasPrice' }),
      ])) as [Hex, Hex, Hex];
      if (render_model.max_fee_cap_wei !== undefined && BigInt(gasPrice) > BigInt(render_model.max_fee_cap_wei)) {
        throw new SignerError('FEE_CAP_EXCEEDED');
      }
      // A little headroom over the estimate: the period enforcer writes its state on the first redemption.
      tx = { nonce: Number(BigInt(nonce)), gas: ((BigInt(gas) * 12n) / 10n).toString(), gas_price: BigInt(gasPrice).toString() };
    } catch (e) {
      // The fee cap's own refusal stands; anything else is eth_estimateGas reverting where a caveat would: nothing to sign.
      if (e instanceof SignerError) throw e;
      throw new SignerError('WALLET_ERROR');
    }

    let raw_tx: Hex;
    try {
      ({ raw_tx } = await this.client.signRedemption({ payload, approval_digest, policy_snapshot, render_model, tx }));
    } catch {
      throw new SignerError('POLICY_REFUSED');
    }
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
