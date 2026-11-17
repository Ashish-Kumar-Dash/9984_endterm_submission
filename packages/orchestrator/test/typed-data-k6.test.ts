/**
 * K6 for typed data (README known limit 7). A typed-data signature never lands on chain, so the request stayed in
 * SENT_TO_WALLET for good. The pipeline now recovers the signer over exactly the approved typed data: the user's
 * address gives POST_VERIFIED, anything else FAILED (K6_MISMATCH). The wallet's own check runs in the browser, so this
 * one is the server's.
 *
 * The pipeline is the stub one with the builder swapped for a typed-data payload; the signer signs with Anvil's
 * published test key (ADDR.user), which guards nothing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR, fixtures, UnsignedPayload } from '@acl/interfaces';
import type { SignerAdapter, SignOutcome } from '@acl/signer';
import { privateKeyToAccount } from 'viem/accounts';
import { parseEther, type Hex } from 'viem';
import { AuditLog, Orchestrator, createRegistry, createStubs, type ComponentConfig, type Settings } from '../src/index.ts';

const ANVIL_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OTHER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const user = privateKeyToAccount(ANVIL_KEY_0);
const ALICE = ADDR.alice;

const TYPED = {
  domain: { name: 'Session', version: '1', chainId: 31337, verifyingContract: ADDR.vendor },
  types: { Permission: [{ name: 'delegate', type: 'address' }, { name: 'limit', type: 'uint256' }] },
  primaryType: 'Permission',
  message: { delegate: ALICE, limit: '1000' },
} as const;

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'k6-typed-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const settings: Settings = {
    from: user.address,
    chain_id: 31337,
    limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: '0' }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
  };
  const book = [{ contact_id: 'alice', label: 'Alice', address: ALICE }];
  const config: ComponentConfig = { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' };
  const registry = createRegistry(config, createStubs({ chain_id: 31337, addressBook: book, pastCounterparties: [ALICE] }), {} as never);
  registry.components.builder = () => UnsignedPayload.parse({ kind: 'TYPED_DATA', chain_id: 31337, from: user.address, typed_data: TYPED });
  registry.components.verifier = async (payload, assertion_spec, resolved) => ({ ...fixtures.bundleT1(), request_id: resolved.request_id, payload, assertion_spec, verified: true });
  const o = new Orchestrator({ registry, log, settings });
  return { o };
}

const signer = (sign: () => Promise<SignOutcome>): SignerAdapter => ({ kind: 'AnvilTestSigner', sign });
const signAs = (key: Hex, typed: object = TYPED) => privateKeyToAccount(key).signTypedData(typed as Parameters<typeof user.signTypedData>[0]);

async function prepared() {
  const { o } = rig();
  const s = await o.submit({ request_id: crypto.randomUUID(), turn: 1, text: 'send 0.01 ETH to Alice', segments: [{ text: 'send 0.01 ETH to Alice', pasted: false }] });
  expect(s.state).toBe('AWAITING_CONFIRM');
  expect(s.pending?.payload.kind).toBe('TYPED_DATA');
  return { o, s };
}

describe('K6 for typed data', () => {
  it('a signature by the user over the approved typed data is POST_VERIFIED', async () => {
    const { o, s } = await prepared();
    const signature = await signAs(ANVIL_KEY_0);
    const done = await o.confirm(s, signer(async () => ({ status: 'SIGNED', kind: 'TYPED_DATA', signature })));
    expect(done.state).toBe('POST_VERIFIED');
    expect(done.post_verified).toBe(true);
  });

  it('a signature by another account FAILS', async () => {
    const { o, s } = await prepared();
    const signature = await signAs(OTHER_KEY);
    expect((await o.confirm(s, signer(async () => ({ status: 'SIGNED', kind: 'TYPED_DATA', signature })))).state).toBe('FAILED');
  });

  it('a signature by the user over different typed data FAILS', async () => {
    const { o, s } = await prepared();
    const signature = await signAs(ANVIL_KEY_0, { ...TYPED, message: { delegate: ALICE, limit: '999999' } });
    expect((await o.confirm(s, signer(async () => ({ status: 'SIGNED', kind: 'TYPED_DATA', signature })))).state).toBe('FAILED');
  });

  it('a malformed signature FAILS rather than throws', async () => {
    const { o, s } = await prepared();
    const signature = `0x${'00'.repeat(65)}` as Hex;
    expect((await o.confirm(s, signer(async () => ({ status: 'SIGNED', kind: 'TYPED_DATA', signature })))).state).toBe('FAILED');
  });
});
