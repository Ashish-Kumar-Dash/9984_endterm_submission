/**
 * Session permissions end to end on a local Anvil with the real Delegation Framework v1.3.0 bytecode
 * (docs/session-permissions.md): grant, automatic payment inside the limit, a payment over it that waits for the
 * user, revoke, and the next payment waiting again. The real builder, verifier, policy, K6, vault and signer
 * process [S] run; only `understand` is replaced by the resolved intent [5] would give, so no model runs.
 *
 * Needs `anvil` on PATH; skipped otherwise.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI } from '@acl/builder';
import { Sanitizer } from '@acl/sanitizer';
import { SessionKeyAdapter, SessionSignerProcess, type Eip1193 } from '@acl/signer';
import { decodeWithEthers } from '@acl/verifier';
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, toHex, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { installDelegationFramework, makeMetaMaskSmartAccount } from '../../builder/scripts/anvil-framework.ts';
import { AnvilTestSigner } from '../../signer/src/anvil-test-signer.ts';
import {
  AuditLog, Orchestrator, Vault, createReal, createRegistry, createStubs, periodAvailable, tokenRegistryFromNetwork, type ComponentConfig, type Resolved,
  type SessionPermissions, type Settings,
} from '../src/index.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = spawnSync('anvil', ['--version']).status === 0;
const user = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 0 });
const MERCHANT = getAddress(ADDR.alice);
const USDC = getAddress(ANVIL_CONFIG.registryTokens.USDC!.address);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const DAY = 86_400;

let child: ReturnType<typeof spawn> | undefined;
let url = '';
let dir = '';
const closers: Array<{ close(): void }> = [];

beforeAll(async () => {
  if (!ready) return;
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  });
  url = `http://127.0.0.1:${port}`;
  child = spawn('anvil', ['--port', String(port), '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
  const client = createPublicClient({ transport: http(url) });
  for (let i = 0; i < 150 && (await client.getChainId().catch(() => 0)) !== 31337; i++) await new Promise((r) => setTimeout(r, 200));
  const setup = spawnSync(process.execPath, [join(root, 'packages', 'ui', 'scripts', 'anvil-setup.ts'), url], { encoding: 'utf8' });
  if (setup.status !== 0) throw new Error(`anvil-setup failed: ${setup.stderr}`);
  await installDelegationFramework(url);
  await makeMetaMaskSmartAccount(url, user);
  dir = mkdtempSync(join(tmpdir(), 'perm-anvil-'));
}, 120_000);

afterAll(() => {
  for (const c of closers.splice(0)) c.close();
  child?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const transfer = (amount: bigint): Resolved => ({
  request_id: crypto.randomUUID(), mode: 'EXECUTE', action: 'TRANSFER_ERC20',
  slots: {
    recipient: { value: MERCHANT, provenance: 'USER', selected_by: null, pasted: false },
    amount: { value: amount, provenance: 'USER', selected_by: null, pasted: false },
    asset: { symbol: 'USDC', contractAddress: USDC, decimals: 6 } as never,
    chain: { chainId: 31337 },
  },
  fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
});
const grant = (): Resolved => ({
  request_id: crypto.randomUUID(), mode: 'EXECUTE', action: 'GRANT_PERMISSION',
  slots: { asset: { symbol: 'USDC', contractAddress: USDC, decimals: 6 } as never, limit: { amount: 20_000_000n, period_seconds: DAY, provenance: 'USER' }, chain: { chainId: 31337 } } as Resolved['slots'],
  fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
});
const revoke = (): Resolved => ({ request_id: crypto.randomUUID(), mode: 'EXECUTE', action: 'REVOKE_PERMISSION', slots: {}, fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED' });

describe.skipIf(!ready)('session permissions on Anvil: grant, use, revoke', () => {
  it('runs the whole lifecycle with the real contracts and the real signer process', async () => {
    const client = createPublicClient({ transport: http(url) });
    const rpc = client as unknown as Eip1193;
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
    const vault = new Vault({ path: join(dir, 'vault.db'), keyHex: 'ef'.repeat(32) });
    const signerProc = await SessionSignerProcess.start({ keyPath: join(dir, 'vault.db.session-key'), protector: 'raw' });
    closers.push(signerProc, vault, log);
    const session = signerProc.address();
    // Decision 5: the session key pays its own gas.
    await client.request({ method: 'anvil_setBalance' as never, params: [session, toHex(10n ** 18n)] as never });
    const ethCall = async (to: Address, data: Hex) => ((await client.call({ to, data }).catch(() => null))?.data ?? null) as Hex | null;

    const settings: Settings = {
      from: user.address, chain_id: 31337, path: 'SESSION', act_mode: true, within_delegation_scope: null,
      limits: [{ token: USDC.toLowerCase(), per_tx: '100000000', daily_remaining: '100000000', hard_cap: '1000000000', approve_max: '0' }],
    };
    const real = createReal({
      sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [user.address] }),
      resolverEnv: { addressBook: [], userAddresses: [user.address], userAddress: user.address, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
      configuredChain: 'anvil', knownContracts: [DELEGATION_FRAMEWORK.contracts.DelegationManager], secondDecoder: decodeWithEthers,
      getTransaction: async (h) => { const t = await client.getTransaction({ hash: h }); return { chainId: t.chainId ?? -1, to: t.to, value: t.value, input: t.input }; },
    });
    const registry = createRegistry({ sanitizer: 'stub', understand: 'stub', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'real' } satisfies ComponentConfig, createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] }), real);
    let next: Resolved = grant();
    registry.components.understand = async () => ({ intent: { version: 'I2.v2', mode: 'EXECUTE', action: next.action, slots: {}, ambiguity_flags: [] }, resolved: next });
    const permissions: SessionPermissions = {
      sessionAddress: () => session, grantVia: 'TYPED_DATA', delegatorReady: () => true, store: vault.permissions,
      // The chain's clock: the period enforcer refuses a redemption before the start.
      now: () => Math.floor(Date.now() / 1000) - 60,
      available: (rec) => periodAvailable(rec, ethCall),
    };
    const o = new Orchestrator({ registry, log, settings, rpc, permissions });
    const run = (r: Resolved) => { next = r; return o.submit({ request_id: r.request_id, turn: 1, text: 'x', segments: [{ text: 'x', pasted: false }] }); };
    const wallet = new AnvilTestSigner(rpc);
    const sessionSigner = new SessionKeyAdapter(signerProc, rpc);
    const usdc = (a: Address) => client.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });

    // 1. Grant: 20 USDC a day. The user signs the delegation; K6 recovers it; the vault keeps it.
    const g = await run(grant());
    expect(g.state).toBe('AWAITING_CONFIRM');
    expect((await o.confirm(g, wallet)).state).toBe('POST_VERIFIED');
    const rec = vault.permissions.active(31337, user.address, Math.floor(Date.now() / 1000));
    expect(rec?.scope.delegate).toBe(session);

    // 2. A payment inside the limit is signed by the session key, with no confirmation, and K6 checks the mined tx.
    const before = await usdc(MERCHANT);
    const t1 = await run(transfer(15_000_000n));
    expect(t1.verdict?.status).toBe('ALLOW_AUTO');
    expect(t1.state).toBe('AUTO_REDEEM');
    expect(t1.auto?.payload).toMatchObject({ kind: 'TX', from: session, calls: [{ to: DELEGATION_FRAMEWORK.contracts.DelegationManager, value: '0' }] });
    const done = await o.autoRedeem(t1, sessionSigner);
    expect(done.state).toBe('POST_VERIFIED');
    expect((await usdc(MERCHANT)) - before).toBe(15_000_000n);
    expect(await periodAvailable(rec!, ethCall)).toBe(5_000_000n);

    // 3. Over what is left this period: not automatic. It waits for the user, as an ordinary transfer from the account.
    const t2 = await run(transfer(6_000_000n));
    expect(t2.verdict?.status).toBe('REQUIRE_CONFIRM');
    expect(t2.state).toBe('AWAITING_CONFIRM');
    expect(t2.pending?.payload).toMatchObject({ from: user.address });

    // 4. Revoke: disableDelegation from the user's account; done when the DelegationManager says so.
    const r = await run(revoke());
    expect(r.state).toBe('AWAITING_CONFIRM');
    expect((await o.confirm(r, wallet)).state).toBe('POST_VERIFIED');
    expect(vault.permissions.list(31337, user.address, Math.floor(Date.now() / 1000))[0]?.status).toBe('REVOKED');

    // 5. After the revoke nothing is automatic, even inside the old limit.
    const t3 = await run(transfer(1_000_000n));
    expect(t3.state).toBe('AWAITING_CONFIRM');

    // 6. A permission revoked in the wallet's own permissions screen is disabled on chain while the vault still lists it
    // as ACTIVE. The session key must not sign against it, and nothing may be paid (bug 73, decision 4).
    const g2 = await run(grant());
    expect((await o.confirm(g2, wallet)).state).toBe('POST_VERIFIED');
    const live = vault.permissions.active(31337, user.address, Math.floor(Date.now() / 1000))!;
    const walletClient = createWalletClient({ account: user, transport: http(url) });
    const disable = await walletClient.writeContract({
      address: DELEGATION_FRAMEWORK.contracts.DelegationManager,
      abi: DELEGATION_MANAGER_V13_ABI,
      functionName: 'disableDelegation',
      args: [live.delegation],
      chain: null,
    });
    await client.waitForTransactionReceipt({ hash: disable });
    expect(vault.permissions.active(31337, user.address, Math.floor(Date.now() / 1000))?.id).toBe(live.id);
    const beforeDisabled = await usdc(MERCHANT);
    const t4 = await run(transfer(1_000_000n));
    expect(t4.state).toBe('AUTO_REDEEM');
    const refused = await o.autoRedeem(t4, sessionSigner);
    expect(refused.state).not.toBe('POST_VERIFIED');
    expect(await usdc(MERCHANT)).toBe(beforeDisabled);

    // 7. BUGS #109: revoking it in the app now must not build a disableDelegation that would revert (AlreadyDisabled).
    // The chain already says it is revoked, so the app marks it revoked, with no transaction.
    const again = await o.submitAppRequest({ request_id: crypto.randomUUID(), kind: 'REVOKE_PERMISSION', permission_id: live.id });
    expect(again.state).toBe('DENIED');
    expect(again.pending).toBeUndefined();
    expect(vault.permissions.list(31337, user.address, Math.floor(Date.now() / 1000)).find((p) => p.id === live.id)?.status).toBe('REVOKED');
  }, 180_000);
});
