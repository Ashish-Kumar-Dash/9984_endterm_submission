/**
 * The pre-broadcast approval gate (packages/ui/src/broadcast-gate.ts): what the gateway may let reach a node.
 *
 * Held to: only a call the user approved (destination, amount, calldata, chain), the session key's redemption, an
 * approved batch's self-call, or the session key's gas sweep. Everything else is refused before it is broadcast.
 */
import { describe, expect, it } from 'vitest';
import { parseTransaction, recoverTransactionAddress, type Hex, type TransactionSerializable } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BroadcastGate, REDEEM_DELEGATIONS_SELECTOR } from '../src/broadcast-gate.ts';

const CHAIN = 11155111;
const DELEGATION_MANAGER = '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3';
const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BOB = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const ACCOUNT = '0x23ff3013f0D7788fDa1326e842e36B4686a7e370';
const key = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;

const tx = (over: Partial<TransactionSerializable> = {}): TransactionSerializable =>
  ({ chainId: CHAIN, to: ALICE, value: 10_000_000_000_000_000n, data: '0x', ...over }) as TransactionSerializable;

function gate(opts: Partial<ConstructorParameters<typeof BroadcastGate>[0]> = {}) {
  let now = 1_000_000;
  const g = new BroadcastGate({ chainId: CHAIN, delegationManager: DELEGATION_MANAGER, account: () => ACCOUNT, now: () => now, ...opts });
  return { g, advance: (ms: number) => (now += ms) };
}

/** What `/api/confirm` hands the gate: the approved payload. */
const approvedSend = (g: BroadcastGate, over: { to?: string; value?: string; data?: string } = {}) =>
  g.approvePayload({
    kind: 'TX',
    chain_id: CHAIN,
    calls: [{ to: ALICE, value: '10000000000000000', data: '0x', ...over }],
  });

describe('the pre-broadcast approval gate', () => {
  it('lets through the transaction the user approved, parsed from its signed bytes', async () => {
    const { g } = gate();
    approvedSend(g);
    const raw = await privateKeyToAccount(key).signTransaction({
      chainId: CHAIN,
      to: ALICE,
      value: 10_000_000_000_000_000n,
      data: '0x',
      gas: 21_000n,
      nonce: 0,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    expect(g.validate(parseTransaction(raw))).toEqual({ valid: true });
  });

  it('refuses a payment to anyone else, for another amount, or with other calldata', () => {
    const { g } = gate();
    approvedSend(g);
    expect(g.validate(tx())).toEqual({ valid: true });
    for (const wrong of [tx({ to: BOB }), tx({ value: 1n }), tx({ data: '0xdeadbeef' as Hex })]) {
      const v = g.validate(wrong);
      expect(v.valid).toBe(false);
      expect(v.valid === false && v.reason).toMatch(/^NOT_APPROVED/);
    }
  });

  it('refuses a transaction for another chain, with no chain, or with no destination', () => {
    const { g } = gate();
    approvedSend(g);
    expect(g.validate(tx({ chainId: 1 }))).toMatchObject({ valid: false, reason: expect.stringMatching(/^CHAIN_MISMATCH/) });
    expect(g.validate(tx({ chainId: undefined }))).toMatchObject({ valid: false, reason: expect.stringMatching(/^NO_CHAIN_ID/) });
    expect(g.validate(tx({ to: null }))).toMatchObject({ valid: false, reason: expect.stringMatching(/^NO_DESTINATION/) });
  });

  it('refuses anything when nothing was approved', () => {
    const { g } = gate();
    expect(g.validate(tx()).valid).toBe(false);
  });

  it('lets the session key redeem a delegation, and nothing else on the DelegationManager', () => {
    const { g } = gate();
    const redeem = tx({ to: DELEGATION_MANAGER, value: 0n, data: `${REDEEM_DELEGATIONS_SELECTOR}${'00'.repeat(64)}` as Hex });
    expect(g.validate(redeem)).toEqual({ valid: true });
    // A different call on the same contract is not an automatic payment.
    expect(g.validate(tx({ to: DELEGATION_MANAGER, value: 0n, data: '0x12345678' as Hex })).valid).toBe(false);
  });

  it('lets an approved batch self-call the connected account, but not a plain transfer to it', () => {
    const { g } = gate();
    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN, calls: [{ to: ALICE, value: '1', data: '0x' }] });
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be' as Hex }))).toEqual({ valid: true });
    expect(g.validate(tx({ to: ACCOUNT, value: 1n, data: '0x' })).valid).toBe(false);
    // Without an approved batch, a self-call is not an action either.
    const other = gate().g;
    expect(other.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be' as Hex })).valid).toBe(false);
  });

  it('one approved batch lets one self-call through: a second, with other calldata or a new nonce, is refused', () => {
    const { g } = gate();
    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN, calls: [{ to: ALICE, value: '1', data: '0x' }] });
    const approved = tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0001' as Hex, nonce: 7 });
    expect(g.validate(approved)).toEqual({ valid: true });
    // For an EIP-7702 account a self-call can execute anything: the approval is used up, not open for ten minutes.
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5beffff' as Hex, nonce: 8 })).valid).toBe(false);
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0001' as Hex, nonce: 8 })).valid).toBe(false);
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5beffff' as Hex, nonce: 7 })).valid).toBe(false);
  });

  it('the self-call that used a batch approval may be sent again (a resend or a speed-up, same nonce)', () => {
    const { g } = gate();
    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN, calls: [{ to: ALICE, value: '1', data: '0x' }] }, { maxFeeCapWei: 50_000_000_000n });
    const selfCall = (maxFeePerGas: bigint) => tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0001' as Hex, nonce: 7, maxFeePerGas });
    expect(g.validate(selfCall(10_000_000_000n))).toEqual({ valid: true });
    expect(g.validate(selfCall(10_000_000_000n))).toEqual({ valid: true });
    expect(g.validate(selfCall(20_000_000_000n))).toEqual({ valid: true });
    // A resend is still held to the batch's fee cap.
    expect(g.validate(selfCall(60_000_000_000n))).toMatchObject({ valid: false, reason: expect.stringMatching(/^FEE_CAP_EXCEEDED/) });
  });

  it('two approved batches let two different self-calls through', () => {
    const { g } = gate();
    const batch = { kind: 'BATCH', chain_id: CHAIN, calls: [{ to: ALICE, value: '1', data: '0x' }] };
    g.approvePayload(batch);
    g.approvePayload(batch);
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0001' as Hex, nonce: 7 }))).toEqual({ valid: true });
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0002' as Hex, nonce: 8 }))).toEqual({ valid: true });
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0003' as Hex, nonce: 9 })).valid).toBe(false);
  });

  it('a used batch approval is forgotten after its time to live: not even its own self-call is sent again', () => {
    const { g, advance } = gate();
    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN, calls: [{ to: ALICE, value: '1', data: '0x' }] });
    const first = tx({ to: ACCOUNT, value: 0n, data: '0x34fcd5be0001' as Hex, nonce: 7 });
    expect(g.validate(first)).toEqual({ valid: true });
    advance(10 * 60_000 + 1);
    expect(g.validate(first).valid).toBe(false);
  });

  it('the self-call resend check binds the recovered sender', async () => {
    const signer = privateKeyToAccount(key);
    const { g } = gate({ account: () => signer.address, requireSender: true });
    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN, calls: [{ to: ALICE, value: '1', data: '0x' }] });
    const call = tx({ to: signer.address, value: 0n, data: '0x34fcd5be0001' as Hex, nonce: 7 });
    expect(g.validate(call, signer.address)).toEqual({ valid: true });
    expect(g.validate(call, signer.address)).toEqual({ valid: true });
    // Signed by anyone else it is not the same transaction, and the approval is already used.
    expect(g.validate(call, BOB)).toMatchObject({ valid: false, reason: expect.stringMatching(/^NOT_APPROVED/) });
  });

  it('lets the session key return its gas, once this server recorded the sweep', () => {
    const { g } = gate();
    const sweep = { chain_id: CHAIN, to: ACCOUNT, value: 5_000_000_000_000n, data: '0x' };
    expect(g.validate(tx({ to: ACCOUNT, value: sweep.value })).valid).toBe(false);
    g.approveCall(sweep);
    expect(g.validate(tx({ to: ACCOUNT, value: sweep.value }))).toEqual({ valid: true });
  });

  it('forgets an approval after its time to live', () => {
    const { g, advance } = gate({ ttlMs: 60_000 });
    approvedSend(g);
    expect(g.validate(tx())).toEqual({ valid: true });
    advance(60_001);
    expect(g.validate(tx())).toMatchObject({ valid: false, reason: expect.stringMatching(/^NOT_APPROVED/) });
    expect(g.pending).toBe(0);
  });

  it('remembers only the last approvals, so a long session cannot grow without bound', () => {
    const { g } = gate({ keep: 2 });
    for (let i = 0; i < 5; i++) approvedSend(g, { value: String(i + 1) });
    expect(g.pending).toBe(2);
    expect(g.validate(tx({ value: 5n }))).toEqual({ valid: true });
    expect(g.validate(tx({ value: 1n })).valid).toBe(false);
  });

  it('binds recovered sender on approved TX, batch, sweep and delegation redemption', async () => {
    const signerAccount = privateKeyToAccount(key);
    const sessionKey = privateKeyToAccount(('0x' + '22'.repeat(32)) as Hex);
    const { g } = gate({
      account: () => signerAccount.address,
      sessionAddress: () => sessionKey.address,
      requireSender: true,
    });
    g.approvePayload(
      { kind: 'TX', chain_id: CHAIN, calls: [{ to: BOB, value: '100', data: '0x' }] },
      { maxFeeCapWei: 5_000_000_000n },
    );

    const validRaw = await signerAccount.signTransaction({
      chainId: CHAIN,
      to: BOB,
      value: 100n,
      data: '0x',
      nonce: 0,
      gas: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    const validParsed = parseTransaction(validRaw);
    const validFrom = await recoverTransactionAddress({
      serializedTransaction: validRaw as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'],
    });
    expect(g.validate(validParsed)).toMatchObject({ valid: false, reason: expect.stringMatching(/^NO_SENDER/) });
    expect(g.validate(validParsed, validFrom)).toEqual({ valid: true });

    const wrongSenderRaw = await sessionKey.signTransaction({
      chainId: CHAIN,
      to: BOB,
      value: 100n,
      data: '0x',
      nonce: 0,
      gas: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    const wrongSenderFrom = await recoverTransactionAddress({
      serializedTransaction: wrongSenderRaw as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'],
    });
    expect(g.validate(parseTransaction(wrongSenderRaw), wrongSenderFrom)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/^SENDER_MISMATCH/),
    });

    const redeemTx = tx({ to: DELEGATION_MANAGER, value: 0n, data: `${REDEEM_DELEGATIONS_SELECTOR}00` as Hex, gasPrice: 1_000_000_000n });
    expect(g.validate(redeemTx, sessionKey.address)).toEqual({ valid: true });
    expect(g.validate(redeemTx, signerAccount.address)).toMatchObject({ valid: false, reason: expect.stringMatching(/^SENDER_MISMATCH/) });
    expect(g.validate({ ...redeemTx, value: 1n }, sessionKey.address)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/^REDEEM_VALUE_NONZERO/),
    });

    g.approveCall({ chain_id: CHAIN, to: signerAccount.address, value: 500n, from: sessionKey.address, maxFeeCapWei: 2_000_000_000n });
    const sweepTx = tx({ to: signerAccount.address, value: 500n, data: '0x', gasPrice: 2_000_000_000n });
    expect(g.validate(sweepTx, sessionKey.address)).toEqual({ valid: true });
    expect(g.validate(sweepTx, signerAccount.address)).toMatchObject({ valid: false, reason: expect.stringMatching(/^SENDER_MISMATCH/) });

    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN }, { maxFeeCapWei: 3_000_000_000n });
    const batchTx = tx({ to: signerAccount.address, value: 0n, data: '0x1234', maxFeePerGas: 3_000_000_000n });
    // The wrong signer first: a refused self-call does not use the approval up, the right one then does.
    expect(g.validate(batchTx, sessionKey.address)).toMatchObject({ valid: false, reason: expect.stringMatching(/^SENDER_MISMATCH/) });
    expect(g.validate(batchTx, signerAccount.address)).toEqual({ valid: true });
  });

  it('rejects approved transactions whose gas fee exceeds the bound max_fee_cap_wei', () => {
    const sessionAddr = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
    const { g } = gate({
      sessionAddress: () => sessionAddr,
      requireSender: true,
      redeemMaxFeeCapWei: () => 5_000_000_000n,
    });
    g.approvePayload(
      { kind: 'TX', chain_id: CHAIN, calls: [{ to: ALICE, value: '1000', data: '0x' }] },
      { maxFeeCapWei: 2_000_000_000n },
    );
    expect(g.validate(tx({ value: 1000n, maxFeePerGas: 2_000_000_001n }), ACCOUNT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/^FEE_CAP_EXCEEDED/),
    });
    expect(g.validate(tx({ value: 1000n, maxFeePerGas: 2_000_000_000n }), ACCOUNT)).toEqual({ valid: true });

    g.approveCall({ chain_id: CHAIN, to: ACCOUNT, value: 100n, from: sessionAddr, maxFeeCapWei: 1_500_000_000n });
    expect(g.validate(tx({ to: ACCOUNT, value: 100n, gasPrice: 1_500_000_001n }), sessionAddr)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/^FEE_CAP_EXCEEDED/),
    });

    g.approvePayload({ kind: 'BATCH', chain_id: CHAIN }, { maxFeeCapWei: 3_000_000_000n });
    expect(g.validate(tx({ to: ACCOUNT, value: 0n, data: '0xabcd', maxFeePerGas: 3_000_000_001n }), ACCOUNT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/^FEE_CAP_EXCEEDED/),
    });

    expect(
      g.validate(tx({ to: DELEGATION_MANAGER, value: 0n, data: `${REDEEM_DELEGATIONS_SELECTOR}00` as Hex, gasPrice: 5_000_000_001n }), sessionAddr),
    ).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/^FEE_CAP_EXCEEDED/),
    });
  });
});
