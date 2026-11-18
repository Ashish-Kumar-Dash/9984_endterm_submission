/**
 * MetaMask path (§5.12, §5.9). Runs in the UI, through EIP-1193: the key never enters our code, and MetaMask shows its own
 * confirmation. Our digest cannot be enforced inside MetaMask (§5.11), so this path relies on K6 and on-chain assertions.
 */
import type { UnsignedPayload } from '@acl/interfaces';
import { isAddressEqual, recoverTypedDataAddress, type Hex } from 'viem';
import { SignerError, assertAccount, assertChain, chainHex, isHash, isHexBytes, rpcCall, type Eip1193, type SignOutcome, type SignRequest, type SignerAdapter } from './adapter.ts';

export type AtomicCapability = 'supported' | 'ready' | 'unsupported';

const USER_REJECTED = 4001;
const isAddressLike = (x: unknown): x is Hex => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x);
const isUserRejection = (e: unknown) => (e as { code?: unknown } | null)?.code === USER_REJECTED;

export class MetaMaskAdapter implements SignerAdapter {
  readonly kind = 'MetaMask';
  private readonly provider: Eip1193;

  constructor(provider: Eip1193) {
    this.provider = provider;
  }

  /** EIP-5792 capability for this account and chain. A wallet that cannot answer counts as unsupported. */
  async atomicCapability(from: string, chainId: number): Promise<AtomicCapability> {
    const key = chainHex(chainId);
    try {
      const caps = (await this.provider.request({ method: 'wallet_getCapabilities', params: [from, [key]] })) as Record<string, { atomic?: { status?: unknown } } | undefined> | null;
      const status = caps?.[key]?.atomic?.status;
      return status === 'supported' || status === 'ready' ? status : 'unsupported';
    } catch {
      return 'unsupported';
    }
  }

  /** For K6 on the batch path: the mined transaction hashes once the batch has landed. */
  async callsStatus(callsId: string): Promise<{ status: number; tx_hashes: Hex[] }> {
    const r = (await this.provider.request({ method: 'wallet_getCallsStatus', params: [callsId] })) as { status?: unknown; receipts?: Array<{ transactionHash?: unknown }> } | null;
    if (typeof r?.status !== 'number') throw new SignerError('WALLET_ERROR');
    return { status: r.status, tx_hashes: (r.receipts ?? []).map((x) => x.transactionHash).filter(isHash) };
  }

  async sign({ payload }: SignRequest): Promise<SignOutcome> {
    // Product MetaMask signer strictly refuses local test chain 31337 (§5.12, §16)
    if (payload.chain_id === 31337) throw new SignerError('WRONG_CHAIN');
    await assertChain(this.provider, payload.chain_id);
    await assertAccount(this.provider, payload.from);
    try {
      return await this.send(payload);
    } catch (e) {
      if (e instanceof SignerError) throw e;
      if (isUserRejection(e)) return { status: 'REJECTED' };
      // The wallet's code and message only: without them a wallet failure looks like a timeout (MetaMask 13.55's 4100
      // on ERC-7715 grants did).
      const code = (e as { code?: unknown } | null)?.code;
      const text = String((e as Error | null)?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      throw new SignerError('WALLET_ERROR', `${typeof code === 'number' ? code : '?'} — ${text || 'no message'}`);
    }
  }

  private async send(p: UnsignedPayload): Promise<SignOutcome> {
    if (p.kind === 'TX') {
      const call = p.calls[0];
      if (!call) throw new SignerError('UNSUPPORTED_KIND');
      const tx_hash = await this.provider.request({ method: 'eth_sendTransaction', params: [{ from: p.from, chainId: chainHex(p.chain_id), ...rpcCall(call) }] });
      if (!isHash(tx_hash)) throw new SignerError('WALLET_ERROR');
      return { status: 'SUBMITTED', kind: 'TX', tx_hash };
    }
    if (p.kind === 'BATCH') {
      if ((await this.atomicCapability(p.from, p.chain_id)) === 'unsupported') return { status: 'ATOMIC_UNSUPPORTED', capability: 'unsupported' };
      const r = (await this.provider.request({
        method: 'wallet_sendCalls',
        params: [
          {
            version: '2.0.0',
            from: p.from,
            chainId: chainHex(p.chain_id),
            // A top-level field in EIP-5792 v2, not a capability: a wallet rejects a capability it does not know (5700).
            atomicRequired: true,
            // `data` is optional in EIP-5792, and MetaMask rejects an empty one (-32602): a plain ETH transfer leaves it out.
            calls: p.calls.map((c) => { const { data, ...rest } = rpcCall(c); return data === '0x' ? rest : { ...rest, data }; }),
          },
        ],
      })) as { id?: unknown } | null;
      if (typeof r?.id !== 'string' || r.id === '') throw new SignerError('WALLET_ERROR');
      return { status: 'SUBMITTED', kind: 'CALLS', calls_id: r.id };
    }
    if (p.kind === 'PERMISSION_REQUEST') {
      // MetaMask builds and signs the delegation and shows its own scope screen. Exactly the approved request goes out.
      const r = await this.provider.request({ method: 'wallet_requestExecutionPermissions', params: [p.request] });
      if (!Array.isArray(r) || r.length !== 1) throw new SignerError('WALLET_ERROR');
      const granted = r[0] as { context?: unknown; delegationManager?: unknown; dependencies?: unknown };
      // An account that still has to be deployed is not the upgraded account the app checked; refuse it.
      if (!isHexBytes(granted.context) || !isAddressLike(granted.delegationManager) || (Array.isArray(granted.dependencies) && granted.dependencies.length > 0)) throw new SignerError('WALLET_ERROR');
      return { status: 'GRANTED', kind: 'PERMISSION', context: granted.context, delegation_manager: granted.delegationManager };
    }
    const signature = await this.provider.request({ method: 'eth_signTypedData_v4', params: [p.from, JSON.stringify(p.typed_data)] });
    if (!isHexBytes(signature)) throw new SignerError('WALLET_ERROR');
    // Off-chain signatures are exact (§5.11): ecrecover over the approved typed data must give the user's address.
    const signer = await recoverTypedDataAddress({ ...(p.typed_data as Parameters<typeof recoverTypedDataAddress>[0]), signature }).catch(() => {
      throw new SignerError('SIGNATURE_MISMATCH');
    });
    if (!isAddressEqual(signer, p.from as Hex)) throw new SignerError('SIGNATURE_MISMATCH');
    return { status: 'SIGNED', kind: 'TYPED_DATA', signature };
  }
}
