/**
 * Gas speed the user picks in the header. The speed is not part of the approval, so it never changes what was approved,
 * only how fast it is mined. The approval binds only a ceiling, the RenderModel's `max_fee_cap_wei` (default 500 gwei
 * per gas, in the digest): a speed whose fee per gas is above it refuses with FEE_CAP_EXCEEDED before anything is sent,
 * and K6 checks the mined transaction's fee against it. Used by the page (MetaMask) and by the server (Anvil test
 * signer), so it stays free of DOM and Node APIs.
 */
import { SignerError } from '../../signer/src/adapter.ts';

export type GasMode = 'slow' | 'medium' | 'fast';
export const GAS_MODES = ['slow', 'medium', 'fast'] as const;

type Request = (args: { method: string; params?: unknown }) => Promise<unknown>;

const PERCENTILES = [10, 50, 90];
const PICK: Record<GasMode, number> = { slow: 0, medium: 1, fast: 2 };
/** Empty testnet blocks report zero tips, so each speed has a floor that still gets mined. */
const TIP_FLOOR: Record<GasMode, bigint> = { slow: 100_000_000n, medium: 1_000_000_000n, fast: 2_000_000_000n };
/** Max fee as quarters of the next base fee: slow tolerates one rise, fast survives several full blocks. */
const HEADROOM: Record<GasMode, bigint> = { slow: 5n, medium: 8n, fast: 12n };

const toHex = (n: bigint) => `0x${n.toString(16)}`;

/** EIP-1559 fees for a speed, from the last five blocks. */
export async function feesFor(request: Request, mode: GasMode): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFeePerGas: bigint }> {
  const h = (await request({ method: 'eth_feeHistory', params: ['0x5', 'latest', PERCENTILES] })) as { baseFeePerGas?: string[]; reward?: string[][] };
  // The last entry is the base fee of the next block, the one this transaction can land in.
  const next = h.baseFeePerGas?.at(-1);
  if (!next) throw new Error('no base fee (pre-London chain?)');
  const tips = (h.reward ?? []).map((r) => BigInt(r[PICK[mode]] ?? '0x0'));
  const avg = tips.length ? tips.reduce((a, b) => a + b, 0n) / BigInt(tips.length) : 0n;
  const tip = avg > TIP_FLOOR[mode] ? avg : TIP_FLOOR[mode];
  return { maxPriorityFeePerGas: tip, maxFeePerGas: (BigInt(next) * HEADROOM[mode]) / 4n + tip, baseFeePerGas: BigInt(next) };
}

/** A provider that adds the chosen fees to `eth_sendTransaction` and enforces any approved fee cap on `eth_sendTransaction` and `wallet_sendCalls`. */
export function withGas<P extends { request: Request }>(p: P, mode: GasMode, maxFeeCapWei?: bigint): { request: Request } {
  return {
    request: async (args) => {
      if ((args.method !== 'eth_sendTransaction' && args.method !== 'wallet_sendCalls') || !Array.isArray(args.params)) return p.request(args);
      // Only the fee lookup may fall back. A failed send (e.g. user rejected) must not be retried: that is a second prompt.
      const f = await feesFor((a) => p.request(a), mode).catch(() => null);
      if (maxFeeCapWei !== undefined && f && f.maxFeePerGas > maxFeeCapWei) {
        throw new SignerError('FEE_CAP_EXCEEDED');
      }
      if (args.method === 'wallet_sendCalls' || !f) return p.request(args);
      const [tx, ...rest] = args.params as [Record<string, unknown>, ...unknown[]];
      return p.request({ ...args, params: [{ ...tx, maxFeePerGas: toHex(f.maxFeePerGas), maxPriorityFeePerGas: toHex(f.maxPriorityFeePerGas) }, ...rest] });
    },
  };
}

/** Legacy gas price for signers that only send type-0 transactions (the Anvil test signer). Pays the max fee. */
export function withGasPrice<P extends { request: Request }>(p: P, mode: GasMode, maxFeeCapWei?: bigint): { request: Request } {
  return {
    request: (args) => (args.method === 'eth_gasPrice'
      ? feesFor((a) => p.request(a), mode).then((f) => {
          if (maxFeeCapWei !== undefined && f.maxFeePerGas > maxFeeCapWei) {
            throw new SignerError('FEE_CAP_EXCEEDED');
          }
          return toHex(f.maxFeePerGas);
        }, () => p.request(args))
      : p.request(args)),
  };
}
