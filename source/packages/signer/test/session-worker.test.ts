/**
 * The session key in [S] (docs/session-permissions.md, Decision 1): created once inside the signer process, kept in a
 * key file protected for the current user (DPAPI on Windows), never sent out. The process signs only a redemption
 * call to the DelegationManager, from the session address, that hashes to the approved digest, under an ALLOW_AUTO
 * snapshot. Everything else is refused with a code and nothing is signed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalDigest, fixtures, UnsignedPayload, type RenderModel } from '@acl/interfaces';
import { DELEGATION_FRAMEWORK, buildRedeemCall, transferExecution, unsignedDelegation } from '@acl/builder';
import { getAddress, parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { RAW_PROTECTOR, REDEMPTION_MAX_GAS, SWEEP_GAS, SWEEP_MAX_GAS_PRICE_WEI, checkRedemption, checkSweep, loadOrCreateSessionKey, sessionAddressOf, sessionKeyOwnerOf, signRedemptionTx, signSweepTx, type RedemptionRequest, type SweepRequest } from '../src/session-worker-core.ts';
import { SessionSignerProcess, workerEnv } from '../src/processManager.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'session-key-')); dirs.push(d); return d; };

const USER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const USDC = getAddress('0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0');
const MERCHANT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const rm: RenderModel = fixtures.renderT1();
const TX = { nonce: 3, gas: '200000', gas_price: '1000000000' };

function requestFor(session: Hex, over: { to?: Hex; value?: string; data?: Hex; from?: Hex; chain_id?: number } = {}): RedemptionRequest {
  const scope = { chain_id: 31337, delegator: USER, delegate: getAddress(session), token: USDC, period_amount: 20_000_000n, period_seconds: 86_400, start: 1, expiry: 2_000_000_000, recipient: null };
  const call = buildRedeemCall({ ...unsignedDelegation(scope, 1n), signature: '0x01' }, transferExecution(scope, MERCHANT, 5_000_000n));
  const payload = UnsignedPayload.parse({ kind: 'TX', chain_id: over.chain_id ?? 31337, from: over.from ?? session, calls: [{ to: over.to ?? call.to, value: over.value ?? '0', data: over.data ?? call.data }] });
  return { payload, approval_digest: approvalDigest(payload, null, rm), render_model: rm, policy_snapshot: { status: 'ALLOW_AUTO', within_delegation_scope: true }, tx: TX };
}

describe('the session key file', () => {
  it('is created once, owner-only, and gives the same address after a restart', () => {
    const path = join(tmp(), 'vault.db.session-key');
    const k1 = loadOrCreateSessionKey(path, RAW_PROTECTOR);
    expect(existsSync(path)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const k2 = loadOrCreateSessionKey(path, RAW_PROTECTOR);
    expect(sessionAddressOf(k2)).toBe(sessionAddressOf(k1));
  });

  it('holds the key only in its protected form', () => {
    const path = join(tmp(), 'k');
    const key = loadOrCreateSessionKey(path, { protect: (b) => `test:${Buffer.from(b).reverse().toString('hex')}`, unprotect: (s) => Buffer.from(s.slice(5), 'hex').reverse() });
    expect(readFileSync(path, 'utf8')).not.toContain(key.slice(2));
  });

  it('a key file that does not open stops with a message and is never replaced', () => {
    const path = join(tmp(), 'k');
    loadOrCreateSessionKey(path, RAW_PROTECTOR);
    const before = readFileSync(path, 'utf8');
    expect(() => loadOrCreateSessionKey(path, { protect: () => 'x', unprotect: () => { throw new Error('other user'); } })).toThrow(/cannot read the session key/);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('what [S] signs', () => {
  const key = `0x${'11'.repeat(32)}` as Hex;
  const session = sessionAddressOf(key);

  it('a redemption from the session address, approved digest, ALLOW_AUTO: a signed transaction of exactly that call', async () => {
    const req = requestFor(session);
    expect(checkRedemption(req, session)).toBeNull();
    const raw = await signRedemptionTx(key, req);
    const tx = parseTransaction(raw);
    expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(session);
    expect(getAddress(tx.to!)).toBe(DELEGATION_FRAMEWORK.contracts.DelegationManager);
    expect(tx.value ?? 0n).toBe(0n);
    expect(tx).toMatchObject({ data: req.payload.kind === 'TX' ? req.payload.calls[0]!.data : '', chainId: 31337, nonce: 3, gas: 200000n });
  });

  it.each<[string, (s: Hex) => RedemptionRequest]>([
    ['a call to another contract', (s) => requestFor(s, { to: MERCHANT })],
    ['value attached', (s) => requestFor(s, { value: '1' })],
    ['a call that is not redeemDelegations', (s) => requestFor(s, { data: '0xa9059cbb' })],
    ['from another account', (s) => requestFor(s, { from: USER })],
    ['mainnet', (s) => requestFor(s, { chain_id: 1 })],
    ['another digest', (s) => ({ ...requestFor(s), approval_digest: `0x${'00'.repeat(32)}` })],
    ['a render model other than the approved one', (s) => ({ ...requestFor(s), render_model: { ...rm, warnings: ['changed'] } })],
    ['a confirm-path verdict', (s) => ({ ...requestFor(s), policy_snapshot: { status: 'REQUIRE_CONFIRM', within_delegation_scope: true } })],
    ['outside the delegation', (s) => ({ ...requestFor(s), policy_snapshot: { status: 'ALLOW_AUTO', within_delegation_scope: false } })],
    ['a typed-data payload', (s) => ({ ...requestFor(s), payload: UnsignedPayload.parse({ kind: 'TYPED_DATA', chain_id: 31337, from: s, typed_data: { domain: { name: 'X', chainId: 31337 }, types: { M: [{ name: 'a', type: 'string' }] }, primaryType: 'M', message: { a: 'x' } } }) })],
  ])('refuses %s', (_, make) => {
    expect(checkRedemption(make(session), session)).not.toBeNull();
  });

  // Gas and gas price come from the parent, not from the approval: [S] bounds them itself.
  const capped = (cap: string, tx: Partial<RedemptionRequest['tx']>): RedemptionRequest => {
    const base = requestFor(session);
    const render_model = { ...rm, max_fee_cap_wei: cap };
    return { ...base, render_model, approval_digest: approvalDigest(base.payload, null, render_model), tx: { ...TX, ...tx } };
  };
  const GWEI = 10n ** 9n;

  it.each<[string, () => RedemptionRequest, string | null]>([
    ['the largest gas limit it allows', () => ({ ...requestFor(session), tx: { ...TX, gas: REDEMPTION_MAX_GAS.toString() } }), null],
    ['a gas limit above it', () => ({ ...requestFor(session), tx: { ...TX, gas: (REDEMPTION_MAX_GAS + 1n).toString() } }), 'GAS_TOO_HIGH'],
    ['no fee cap approved, price at the default cap', () => ({ ...requestFor(session), tx: { ...TX, gas_price: SWEEP_MAX_GAS_PRICE_WEI.toString() } }), null],
    ['no fee cap approved, price above the default cap', () => ({ ...requestFor(session), tx: { ...TX, gas_price: (SWEEP_MAX_GAS_PRICE_WEI + 1n).toString() } }), 'GAS_PRICE_TOO_HIGH'],
    ['price at the approved cap', () => capped((2n * GWEI).toString(), { gas_price: (2n * GWEI).toString() }), null],
    ['price above the approved cap', () => capped((2n * GWEI).toString(), { gas_price: (2n * GWEI + 1n).toString() }), 'GAS_PRICE_TOO_HIGH'],
    ['an approved cap above the default, used as approved', () => capped((900n * GWEI).toString(), { gas_price: (600n * GWEI).toString() }), null],
    ['a gas field that is not a decimal string', () => ({ ...requestFor(session), tx: { ...TX, gas: '0x30d40' } }), 'BAD_TX_FIELDS'],
    ['a gas price too long to be real', () => ({ ...requestFor(session), tx: { ...TX, gas_price: '1'.repeat(31) } }), 'BAD_TX_FIELDS'],
  ])('fee bounds: %s', (_, make, want) => {
    expect(checkRedemption(make(), session)).toBe(want);
  });

  it('a raised gas price with the cap edited out of the render model breaks the digest', () => {
    const req = capped((2n * GWEI).toString(), { gas_price: (400n * GWEI).toString() });
    const { max_fee_cap_wei: _dropped, ...uncapped } = req.render_model;
    expect(checkRedemption({ ...req, render_model: uncapped }, session)).toBe('DIGEST_MISMATCH');
  });
});

describe('the signer process', () => {
  it('passes the child only what it needs from the environment', () => {
    const env = workerEnv({ PATH: '/bin', SystemRoot: 'C:\\Windows', SEPOLIA_RPC_URL: 'https://x', OPENAI_API_KEY: 'sk-secret', ACL_LAUNCH_TOKEN: 'tok' });
    expect(Object.keys(env).sort()).toEqual(['PATH', 'SystemRoot']);
  });

  it('starts, reports its address, signs a valid redemption and refuses an invalid one', async () => {
    const path = join(tmp(), 'vault.db.session-key');
    const proc = await SessionSignerProcess.start({ keyPath: path, protector: 'raw' });
    try {
      const address = proc.address();
      expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
      const req = requestFor(address);
      const { raw_tx } = await proc.signRedemption(req);
      expect(await recoverTransactionAddress({ serializedTransaction: raw_tx as never })).toBe(address);
      await expect(proc.signRedemption({ ...req, approval_digest: `0x${'00'.repeat(32)}` })).rejects.toThrow(/DIGEST_MISMATCH/);
    } finally {
      proc.close();
    }
    // A restart reads the same key.
    const again = await SessionSignerProcess.start({ keyPath: path, protector: 'raw' });
    try {
      expect(again.address()).toBeTruthy();
    } finally {
      again.close();
    }
  }, 180_000);
});

/**
 * Returning the session key's gas ETH to its owner (the exit path: nothing stays stranded on the session address).
 * The only recipient [S] signs for is the account its key file is named for; the request cannot choose another.
 */
describe('returning the session ETH to its owner', () => {
  const key = `0x${'11'.repeat(32)}` as Hex;
  const owner = { chain_id: 31337, owner: USER };
  const sweep = (over: Partial<SweepRequest> = {}): SweepRequest => ({ chain_id: 31337, to: USER, value: '4000000000000000', tx: { nonce: 0, gas_price: '1000000000' }, ...over });

  it('reads the owner from the key file name, and none from the old shared file', () => {
    expect(sessionKeyOwnerOf(`/v/vault.db.session-key.11155111.${USER.toLowerCase()}`)).toEqual({ chain_id: 11155111, owner: USER.toLowerCase() });
    expect(sessionKeyOwnerOf('/v/vault.db.session-key')).toBeNull();
  });

  it('signs a plain 21,000-gas transfer to the owner, of exactly the value asked', async () => {
    expect(checkSweep(sweep(), owner)).toBeNull();
    const raw = await signSweepTx(key, sweep(), owner);
    const tx = parseTransaction(raw);
    expect(getAddress(tx.to!)).toBe(USER);
    expect(tx.value).toBe(4_000_000_000_000_000n);
    expect(tx.gas).toBe(SWEEP_GAS);
    expect(tx.data).toBeUndefined();
    expect(tx.chainId).toBe(31337);
    expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(sessionAddressOf(key));
  });

  it.each([
    ['another recipient', sweep({ to: MERCHANT }), 'NOT_TO_OWNER'],
    ['another chain', sweep({ chain_id: 11155111 }), 'WRONG_CHAIN'],
    ['mainnet', sweep({ chain_id: 1 }), 'WRONG_CHAIN'],
    ['nothing to send', sweep({ value: '0' }), 'BAD_TX_FIELDS'],
    ['a negative value', sweep({ value: '-1' }), 'BAD_TX_FIELDS'],
    ['a gas price that burns the balance as fee', sweep({ tx: { nonce: 0, gas_price: (SWEEP_MAX_GAS_PRICE_WEI + 1n).toString() } }), 'GAS_PRICE_TOO_HIGH'],
  ])('refuses %s', (_name, req, code) => {
    expect(checkSweep(req, owner)).toBe(code);
  });

  it('refuses everything for a key file with no owner in its name', () => {
    expect(checkSweep(sweep(), null)).toBe('NO_OWNER');
  });

  it('the signer process returns only to the owner its key file names', async () => {
    const path = join(tmp(), `vault.db.session-key.31337.${USER.toLowerCase()}`);
    const proc = await SessionSignerProcess.start({ keyPath: path, protector: 'raw' });
    try {
      const { raw_tx } = await proc.signSweep(sweep());
      expect(getAddress(parseTransaction(raw_tx).to!)).toBe(USER);
      await expect(proc.signSweep(sweep({ to: MERCHANT }))).rejects.toThrow(/NOT_TO_OWNER/);
    } finally {
      proc.close();
    }
  }, 180_000);
});
