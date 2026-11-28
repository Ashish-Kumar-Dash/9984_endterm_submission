/**
 * Pre-broadcast approval gate (the `rawTxValidator` hook of `@acl/egress`, §5.14 "TOCTOU").
 *
 * MetaMask signs the transaction, not our approval digest, and K6 compares the mined transaction with what was approved
 * only after it is on chain. So between the click and the block nothing checked the bytes that were broadcast. This gate
 * checks them: the gateway asks `validate()` for every `eth_sendRawTransaction` and refuses the ones the app did not
 * build. What it accepts:
 *
 * - a call the user approved in this app (destination, amount and calldata equal to the approved call, on this chain);
 * - the session key's redemption (`DelegationManager.redeemDelegations`), which has no click by design: what it may move
 *   is decided by the delegation's caveats on chain;
 * - one self-call by the connected account per approved batch (EIP-7702 / `wallet_sendCalls`): the wallet builds that
 *   outer call, and its calls are atomic with the on-chain assertions, so it cannot be split. The first matching
 *   self-call uses the approval up; only that same transaction (sender, nonce, calldata) may be sent again;
 * - the return transfer of the session key's gas (the sweep), approved by this server before it signs.
 *
 * An approval stays valid for `ttlMs` (a wallet may resend, and the same nonce cannot be mined twice), and the last
 * `keep` are remembered. A batch approval is used up by its first self-call (above); a call approval is not, because
 * its destination, amount and calldata are compared exactly.
 *
 * The sender is the signature's, which the gate does not re-derive: a transaction whose destination, amount and calldata
 * are exactly an approved call cannot pay anyone else. Nonce, gas and fees are the wallet's business and are not compared.
 */
import { isAddressEqual, toFunctionSelector, type Address, type TransactionSerializable } from 'viem';

export const REDEEM_DELEGATIONS_SELECTOR = toFunctionSelector('redeemDelegations(bytes[],bytes32[],bytes[])');

export type GateVerdict = { valid: true } | { valid: false; reason: string };

export interface ApprovedSend {
  chain_id: number;
  to: string;
  value: bigint;
  /** `0x` for a plain transfer. */
  data: string;
  /** Signer bound when recorded (account for user sends, session key for sweep). */
  from?: string;
  /** Fee-per-gas ceiling bound into the approval (RenderModel `max_fee_cap_wei`), in wei. */
  maxFeeCapWei?: bigint;
  /** What was approved, for the refusal-free audit trail and for tests. */
  label: string;
  at: number;
}

export interface BroadcastGateOptions {
  /** The chain this gateway serves. A transaction for another chain is never ours. */
  chainId: number;
  /** The Delegation Framework's DelegationManager: the one contract the session key calls, to redeem. */
  delegationManager?: string;
  /** The connected account (for approved sends and batch self-calls). Read per transaction: the user can switch accounts. */
  account?: () => string | null;
  /** The active session key (for ERC-7710 redemptions and gas sweeps). */
  sessionAddress?: () => string | null;
  /** Require a recovered `from` sender address on every `validate()` call (enabled on the live egress gateway). */
  requireSender?: boolean;
  /** Fee-per-gas ceiling (wei) enforced on `redeemDelegations` broadcasts. */
  redeemMaxFeeCapWei?: () => bigint | undefined;
  ttlMs?: number;
  keep?: number;
  now?: () => number;
}

/** An approved batch: the connected account may make one self-call (the wallet builds its calldata). */
interface BatchApproval { chain_id: number; from?: string; maxFeeCapWei?: bigint; at: number }
/** A batch approval that was used, and the self-call that used it: only that transaction may be sent again. */
interface UsedBatch extends BatchApproval { to: string; data: string; nonce: number; sender?: string }

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_KEEP = 32;

export class BroadcastGate {
  private readonly opts: BroadcastGateOptions;
  private readonly sends: ApprovedSend[] = [];
  private readonly batches: BatchApproval[] = [];
  private readonly usedBatches: UsedBatch[] = [];
  private readonly ttlMs: number;
  private readonly keep: number;
  private readonly now: () => number;

  constructor(opts: BroadcastGateOptions) {
    this.opts = opts;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.keep = opts.keep ?? DEFAULT_KEEP;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Records what the user approved (an `UnsignedPayload`'s calls). A batch is recorded as "the connected account may
   * self-call once", because the wallet decides the outer calldata of `wallet_sendCalls`.
   */
  approvePayload(payload: {
    kind: string;
    chain_id: number;
    from?: string;
    /** Absent on a signature payload (TYPED_DATA, PERMISSION_REQUEST): nothing is broadcast for those. */
    calls?: ReadonlyArray<{ to: string; value: string; data: string }>;
  }, opts?: { maxFeeCapWei?: bigint }): void {
    this.prune();
    if (payload.kind === 'BATCH') {
      const from = payload.from ?? this.opts.account?.() ?? undefined;
      this.batches.push({
        chain_id: payload.chain_id,
        ...(from ? { from } : {}),
        ...(opts?.maxFeeCapWei !== undefined ? { maxFeeCapWei: opts.maxFeeCapWei } : {}),
        at: this.now(),
      });
      return;
    }
    if (payload.kind !== 'TX' || !payload.calls) return;
    const from = payload.from ?? this.opts.account?.() ?? undefined;
    for (const c of payload.calls) {
      this.push({
        chain_id: payload.chain_id,
        to: c.to,
        value: BigInt(c.value),
        data: c.data.toLowerCase(),
        ...(from ? { from } : {}),
        ...(opts?.maxFeeCapWei !== undefined ? { maxFeeCapWei: opts.maxFeeCapWei } : {}),
        label: 'approved',
      });
    }
  }

  /** Records one call this server builds and signs itself (the session key's gas sweep). */
  approveCall(call: { chain_id: number; to: string; value: bigint; data?: string; from?: string; maxFeeCapWei?: bigint }): void {
    this.prune();
    const from = call.from ?? this.opts.sessionAddress?.() ?? undefined;
    this.push({
      chain_id: call.chain_id,
      to: call.to,
      value: call.value,
      data: (call.data ?? '0x').toLowerCase(),
      ...(from ? { from } : {}),
      ...(call.maxFeeCapWei !== undefined ? { maxFeeCapWei: call.maxFeeCapWei } : {}),
      label: 'sweep',
    });
  }

  /** The `rawTxValidator` the egress listener calls for every `eth_sendRawTransaction`. */
  validate(tx: TransactionSerializable, from?: Address): GateVerdict {
    this.prune();
    if (tx.chainId === undefined || tx.chainId === null) {
      return { valid: false, reason: 'NO_CHAIN_ID: this gateway only broadcasts transactions that name their chain' };
    }
    const chainId = Number(tx.chainId);
    if (chainId !== this.opts.chainId) {
      return { valid: false, reason: `CHAIN_MISMATCH: this gateway serves chain ${this.opts.chainId}, not ${chainId}` };
    }
    if (!tx.to) {
      return { valid: false, reason: 'NO_DESTINATION: contract creation is not an action this app builds' };
    }
    if (this.opts.requireSender && !from) {
      return { valid: false, reason: 'NO_SENDER: transaction signature could not be recovered' };
    }
    const value = tx.value ?? 0n;
    const data = (tx.data ?? '0x').toLowerCase();
    const to = tx.to as Address;
    const feePerGas = tx.maxFeePerGas ?? tx.gasPrice;

    const matchingSends = this.sends.filter((s) => s.chain_id === chainId && isAddressEqual(s.to as Address, to) && s.value === value && s.data === data);
    if (matchingSends.length > 0) {
      let failure = '';
      for (const s of matchingSends) {
        const expectedFrom = s.from ?? (s.label === 'sweep' ? this.opts.sessionAddress?.() : this.opts.account?.()) ?? null;
        if (from !== undefined || this.opts.requireSender) {
          if (!from) { failure = 'NO_SENDER: transaction signature could not be recovered'; continue; }
          if (!expectedFrom || !isAddressEqual(from, expectedFrom as Address)) {
            failure = 'SENDER_MISMATCH: transaction signer does not match the approved sender';
            continue;
          }
        }
        if (s.maxFeeCapWei !== undefined) {
          if (feePerGas === undefined) {
            if (from !== undefined || this.opts.requireSender) {
              failure = 'FEE_CAP_EXCEEDED: transaction declares no fee per gas';
              continue;
            }
          } else if (feePerGas > s.maxFeeCapWei) {
            failure = 'FEE_CAP_EXCEEDED: transaction gas fee exceeds the approved max_fee_cap_wei';
            continue;
          }
        }
        return { valid: true };
      }
      return { valid: false, reason: failure || 'NOT_APPROVED: nothing you approved matches this transaction' };
    }
    // The session key's automatic payment: an ERC-7710 redemption, whose limits the chain enforces.
    if (this.opts.delegationManager && isAddressEqual(to, this.opts.delegationManager as Address) && data.startsWith(REDEEM_DELEGATIONS_SELECTOR)) {
      if (value !== 0n) {
        return { valid: false, reason: 'REDEEM_VALUE_NONZERO: delegation redemption cannot carry ETH value' };
      }
      if (from !== undefined || this.opts.requireSender) {
        const session = this.opts.sessionAddress?.() ?? null;
        if (!from) return { valid: false, reason: 'NO_SENDER: transaction signature could not be recovered' };
        if (!session || !isAddressEqual(from, session as Address)) {
          return { valid: false, reason: 'SENDER_MISMATCH: delegation redemption must be signed by the session key' };
        }
      }
      const redeemCap = this.opts.redeemMaxFeeCapWei?.();
      if (redeemCap !== undefined) {
        if (feePerGas === undefined) {
          if (from !== undefined || this.opts.requireSender) return { valid: false, reason: 'FEE_CAP_EXCEEDED: transaction declares no fee per gas' };
        } else if (feePerGas > redeemCap) {
          return { valid: false, reason: 'FEE_CAP_EXCEEDED: delegation redemption gas fee exceeds cap' };
        }
      }
      return { valid: true };
    }
    // An approved batch: the wallet builds the outer call to the account itself (`wallet_sendCalls`, EIP-7702). The gate
    // cannot compare that calldata with the approval, and for a 7702 account a self-call can execute anything, so one
    // approved batch lets exactly one self-call through: the first that matches uses it up. The same transaction sent
    // again (same sender, nonce, calldata: a wallet's resend or speed-up) still passes, since only one transaction per
    // nonce can be mined; any other self-call needs a new approval.
    const account = this.opts.account?.() ?? null;
    if (account && isAddressEqual(to, account as Address) && data !== '0x') {
      const nonce = tx.nonce ?? 0;
      const batchFailure = (b: BatchApproval): string => {
        const expectedFrom = b.from ?? account;
        if (from !== undefined || this.opts.requireSender) {
          if (!from) return 'NO_SENDER: transaction signature could not be recovered';
          if (!isAddressEqual(from, expectedFrom as Address)) return 'SENDER_MISMATCH: batch self-call must be signed by the connected account';
        }
        if (b.maxFeeCapWei !== undefined) {
          if (feePerGas === undefined) {
            if (from !== undefined || this.opts.requireSender) return 'FEE_CAP_EXCEEDED: transaction declares no fee per gas';
          } else if (feePerGas > b.maxFeeCapWei) {
            return 'FEE_CAP_EXCEEDED: transaction gas fee exceeds the approved max_fee_cap_wei';
          }
        }
        return '';
      };
      const sameTransaction = (u: UsedBatch) =>
        u.chain_id === chainId && u.nonce === nonce && u.data === data && isAddressEqual(u.to as Address, to)
        && (from === undefined || u.sender === undefined || isAddressEqual(u.sender as Address, from));
      const resent = this.usedBatches.filter(sameTransaction);
      const matchingBatches = this.batches.filter((b) => b.chain_id === chainId);
      if (resent.length > 0 || matchingBatches.length > 0) {
        let failure = '';
        for (const u of resent) {
          failure = batchFailure(u);
          if (!failure) return { valid: true };
        }
        for (const b of matchingBatches) {
          failure = batchFailure(b);
          if (failure) continue;
          this.batches.splice(this.batches.indexOf(b), 1);
          this.usedBatches.push({ ...b, to, data, nonce, ...(from ? { sender: from } : {}) });
          while (this.usedBatches.length > this.keep) this.usedBatches.shift();
          return { valid: true };
        }
        return { valid: false, reason: failure || 'NOT_APPROVED: nothing you approved matches this batch transaction' };
      }
    }
    return {
      valid: false,
      reason: 'NOT_APPROVED: nothing you approved matches this transaction (destination, amount or calldata differs)',
    };
  }

  /** How many approvals are still live (tests). */
  get pending(): number {
    this.prune();
    return this.sends.length;
  }

  private push(send: Omit<ApprovedSend, 'at'>): void {
    this.sends.push({ ...send, at: this.now() });
    while (this.sends.length > this.keep) this.sends.shift();
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    while (this.sends.length > 0 && this.sends[0]!.at < cutoff) this.sends.shift();
    while (this.batches.length > 0 && this.batches[0]!.at < cutoff) this.batches.shift();
    while (this.usedBatches.length > 0 && this.usedBatches[0]!.at < cutoff) this.usedBatches.shift();
  }
}
