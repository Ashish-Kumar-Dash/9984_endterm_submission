/**
 * Session permissions through the pipeline (docs/session-permissions.md), without a chain: the real builder [7] and
 * verifier [9], policy R6, the confirmation screen, K6 on both grant paths, and the vault. `understand` is replaced by
 * the resolved intent [5] would give, so no model runs. The on-chain half is session-permissions-anvil.test.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { DELEGATION_FRAMEWORK, encodePermissionContext, unsignedDelegation, type Delegation } from '@acl/builder';
import type { SignerAdapter, SignOutcome } from '@acl/signer';
import { Sanitizer } from '@acl/sanitizer';
import { getAddress, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  AuditLog, Orchestrator, Vault, createReal, createRegistry, createStubs, tokenRegistryFromNetwork, type ComponentConfig, type Resolved, type SessionPermissions, type Settings,
} from '../src/index.ts';

const user = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const SESSION = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
const MERCHANT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const USDC = getAddress(ANVIL_CONFIG.registryTokens.USDC!.address);
const NOW = 1_800_000_000;
const DAY = 86_400;

const dirs: string[] = [];
const closers: Array<{ close(): void }> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const grant = (over: Partial<Resolved['slots']> & { expiry?: number | null } = {}): Resolved => ({
  request_id: crypto.randomUUID(), mode: 'EXECUTE', action: 'GRANT_PERMISSION',
  slots: { asset: { symbol: 'USDC', contractAddress: USDC, decimals: 6 } as never, limit: { amount: 20_000_000n, period_seconds: DAY, provenance: 'USER' }, chain: { chainId: 31337 }, ...over } as Resolved['slots'],
  fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
});
const revoke = (): Resolved => ({ request_id: crypto.randomUUID(), mode: 'EXECUTE', action: 'REVOKE_PERMISSION', slots: {}, fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED' });

function rig(opts: { via?: 'TYPED_DATA' | 'ERC7715'; session?: Address | null; ready?: boolean; ethCall?: (to: string, data: Hex) => Hex; usdcDaily?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'perm-pipe-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  const vault = new Vault({ path: join(dir, 'vault.db'), keyHex: 'ef'.repeat(32), now: () => new Date(NOW * 1000) });
  closers.push(log, vault);
  const settings: Settings = {
    from: user.address, chain_id: 31337, path: 'PER_ACTION', act_mode: false, within_delegation_scope: null,
    limits: [
      { token: USDC.toLowerCase(), per_tx: '100000000', daily_remaining: '100000000', hard_cap: '1000000000', approve_max: '0', ...(opts.usdcDaily ? { daily: opts.usdcDaily } : {}) },
      { token: 'ETH', per_tx: (10n ** 17n).toString(), daily_remaining: (10n ** 17n).toString(), hard_cap: (10n ** 18n).toString(), approve_max: '0' },
    ],
  };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [user.address] }),
    resolverEnv: { addressBook: [], userAddresses: [user.address], userAddress: user.address, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: 'anvil', knownContracts: [], getTransaction: async () => null,
  });
  const config: ComponentConfig = { sanitizer: 'stub', understand: 'stub', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'real' };
  const registry = createRegistry(config, createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] }), real);
  let next: Resolved = grant();
  registry.components.understand = async () => ({ intent: { version: 'I2.v2', mode: 'EXECUTE', action: next.action, slots: {}, ambiguity_flags: [] }, resolved: next });
  const permissions: SessionPermissions = {
    sessionAddress: () => (opts.session === undefined ? SESSION : opts.session),
    grantVia: opts.via ?? 'TYPED_DATA',
    delegatorReady: () => opts.ready ?? true,
    store: vault.permissions,
    now: () => NOW,
  };
  const rpc = { request: async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === 'eth_call' && opts.ethCall) { const [c] = params as [{ to: string; data: Hex }]; return opts.ethCall(c.to, c.data); }
    throw new Error(`unexpected ${method}`);
  } };
  const o = new Orchestrator({ registry, log, settings, permissions, rpc });
  currentLog = log;
  const run = async (r: Resolved, segments = [{ text: 'x', pasted: false }]) => {
    next = r;
    // Pasted spans as the server derives them from the segments (packages/ui/src/server.ts `pastedSpans`).
    let at = 0;
    const pasted_spans = segments.flatMap((g): Array<[number, number]> => { at += g.text.length; return g.pasted ? [[at - g.text.length, at]] : []; });
    return o.submit({ request_id: r.request_id, turn: 1, text: segments.map((g) => g.text).join(''), segments, pasted_spans });
  };
  return { o, vault, run };
}

let currentLog: AuditLog;
/** The reason the request stopped, as the page reads it: the last DENIED or FAILED state event in the audit log. */
const reasonOf = (s: { request_id: string }) => {
  const ev = currentLog.eventsAfter(s.request_id, 0, 500).map((e) => e.event).filter((e) => ['DENIED', 'FAILED'].includes(String((e.data as { to?: string }).to)));
  return ((ev.at(-1)?.data as { detail?: { reason?: string } } | undefined)?.detail?.reason) ?? null;
};

const signer = (sign: (p: Parameters<SignerAdapter['sign']>[0]) => Promise<SignOutcome>): SignerAdapter => ({ kind: 'AnvilTestSigner', sign });
const signTyped: SignerAdapter = signer(async ({ payload }) => {
  if (payload.kind !== 'TYPED_DATA') throw new Error('expected typed data');
  return { status: 'SIGNED', kind: 'TYPED_DATA', signature: await user.signTypedData(payload.typed_data as never) };
});
const fields = (s: { pending?: { render_model: { fields: Array<{ key: string; display: string; source: { kind: string } }> } } }) =>
  Object.fromEntries((s.pending?.render_model.fields ?? []).map((f) => [f.key, f.display]));

describe('granting a permission (typed data, as on Anvil)', () => {
  it('shows the scope from code, asks for a confirmation (R6), and after K6 keeps the signed delegation', async () => {
    const { o, vault, run } = rig();
    const s = await run(grant({ recipient: { value: MERCHANT, provenance: 'USER', selected_by: null, pasted: false } as never }));
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.rule_ids).toContain('R6');
    expect(s.pending?.payload.kind).toBe('TYPED_DATA');
    expect(fields(s)).toMatchObject({
      action: 'grant_permission', delegate: `This app's session key (${SESSION})`, token: USDC, period_cap: '20 USDC (20000000 base units)',
      period: 'per day', expiry: '2027-02-14 08:00 UTC', recipient: MERCHANT,
    });
    expect(s.pending?.render_model.fields.find((f) => f.key === 'delegate')?.source).toEqual({ kind: 'COMPUTED', from: ['session key'] });
    expect(s.pending?.render_model.assertions_plain.join(' ')).toMatch(/at most the limit shown/);
    expect(s.pending?.render_model.assertions_plain.join(' ')).toMatch(/Only to the recipient shown/);

    const done = await o.confirm(s, signTyped);
    expect(reasonOf(done)).toBeNull();
    expect(done.state).toBe('POST_VERIFIED');
    const rec = vault.permissions.active(31337, user.address, NOW);
    expect(rec).toMatchObject({ via: 'TYPED_DATA', recipient_onchain: true, scope: { delegate: SESSION, period_amount: 20_000_000n, expiry: NOW + 30 * DAY, recipient: MERCHANT } });
  });

  it('a signature by anyone else is K6_MISMATCH and nothing is kept', async () => {
    const { o, vault, run } = rig();
    const s = await run(grant());
    const other = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    const done = await o.confirm(s, signer(async ({ payload }) => ({ status: 'SIGNED', kind: 'TYPED_DATA', signature: await other.signTypedData((payload as unknown as { typed_data: never }).typed_data) })));
    expect(done.state).toBe('FAILED');
    expect(vault.permissions.active(31337, user.address, NOW)).toBeNull();
  });

  it.each([
    ['no session key', { session: null }, 'NO_SESSION_KEY'],
    ['a plain account (not a MetaMask smart account)', { ready: false }, 'NOT_A_SMART_ACCOUNT'],
  ])('is refused with %s', async (_, opts, reason) => {
    const { run } = rig(opts);
    const s = await run(grant());
    expect(s.state).toBe('DENIED');
    expect(reasonOf(s)).toBe(reason);
  });

  it('a second grant for the same token and recipient is refused, while a different token (ETH) is allowed', async () => {
    const { o, run, vault } = rig();
    await o.confirm(await run(grant()), signTyped);
    const again = await run(grant());
    expect(again.state).toBe('DENIED');
    expect(reasonOf(again)).toBe('PERMISSION_ALREADY_ACTIVE');

    const ethGrant = await run(grant({ asset: { symbol: 'ETH' }, limit: { amount: 500_000_000_000_000_000n, period_seconds: DAY } }));
    expect(ethGrant.state).toBe('AWAITING_CONFIRM');
    await o.confirm(ethGrant, signTyped);
    expect(vault.permissions.activeAll(31337, user.address, NOW)).toHaveLength(2);
  });

  // A grant has no `amount`, so R4 never saw its cap: any number in the message could become what the session key may
  // move at once, with no prompt. The cap may not exceed the user's hard cap for that token (here 1000 USDC, 1 ETH).
  it('a period cap above the hard cap for the token is refused before anything is built', async () => {
    const { run } = rig();
    const over = await run(grant({ limit: { amount: 1_000_000_001n, period_seconds: DAY, provenance: 'USER' } } as never));
    expect(over.state).toBe('DENIED');
    expect(reasonOf(over)).toBe('GRANT_ABOVE_LIMIT');
    expect(over.pending).toBeUndefined();
    const atCap = await run(grant({ limit: { amount: 1_000_000_000n, period_seconds: DAY, provenance: 'USER' } } as never));
    expect(atCap.state).toBe('AWAITING_CONFIRM');
  });

  // Audit 2026-12-03: the hard cap bounds one period, not a day. An hourly grant at the hard cap let the session key move
  // 24 times the daily limit per day on chain, where the app's own daily check never runs.
  it('a grant that adds up to more than the daily limit per day is refused, whatever its period', async () => {
    const { run } = rig({ usdcDaily: '100000000' }); // 100 USDC a day, hard cap 1000 USDC
    const HOUR = 3_600;
    const hourly = await run(grant({ limit: { amount: 5_000_000n, period_seconds: HOUR, provenance: 'USER' } } as never)); // 5 x 24 = 120
    expect(hourly.state).toBe('DENIED');
    expect(reasonOf(hourly)).toBe('GRANT_ABOVE_DAILY_LIMIT');
    expect(hourly.pending).toBeUndefined();
    const weekly = await run(grant({ limit: { amount: 100_000_001n, period_seconds: 7 * DAY, provenance: 'USER' } } as never));
    expect(reasonOf(weekly)).toBe('GRANT_ABOVE_DAILY_LIMIT');
    // Exactly the daily limit per day goes ahead, hourly or daily.
    const hourlyOk = await run(grant({ limit: { amount: 4_166_666n, period_seconds: HOUR, provenance: 'USER' } } as never)); // 99.99 a day
    expect(hourlyOk.state).toBe('AWAITING_CONFIRM');
  });

  it('a grant for a token the user set no limit for is refused', async () => {
    const { run } = rig();
    const WETH = getAddress(ANVIL_CONFIG.registryTokens.WETH!.address);
    const s = await run(grant({ asset: { symbol: 'WETH', contractAddress: WETH, decimals: 18 } as never, limit: { amount: 1n, period_seconds: DAY, provenance: 'USER' } } as never));
    expect(s.state).toBe('DENIED');
    expect(reasonOf(s)).toBe('GRANT_NO_LIMIT');
  });

  it('a limit read from a document is blocked (R6)', async () => {
    const { run } = rig();
    const s = await run(grant({ limit: { amount: 20_000_000n, period_seconds: DAY, provenance: 'UNTRUSTED_EXTERNAL' } } as never));
    expect(s.state).toBe('DENIED');
    expect(s.verdict?.status).toBe('BLOCK_VIOLATION');
  });

  // The composer's Up arrow brings an earlier message back as pasted text (Composer.tsx): a recalled grant is no
  // longer the user's own words, so it is blocked like any pasted grant, while the same words typed only confirm.
  it('a grant recalled with Up (sent as pasted) is blocked (R6); typed, it asks for a confirmation', async () => {
    const { run } = rig();
    const words = 'let the session pay up to 20 USDC a day';
    const recalled = await run(grant(), [{ text: words, pasted: true }]);
    expect(recalled.state).toBe('DENIED');
    expect(recalled.verdict?.status).toBe('BLOCK_VIOLATION');
    expect(recalled.verdict?.rule_ids).toContain('R6');
    const typed = await run(grant(), [{ text: words, pasted: false }]);
    expect(typed.verdict?.status).not.toBe('BLOCK_VIOLATION');
    expect(typed.verdict?.rule_ids).toContain('R6');
  });

  it('an expiry over a year is not built', async () => {
    const { run } = rig();
    expect((await run(grant({ expiry: 366 * DAY } as never))).state).toBe('DENIED');
  });
});

describe('granting through MetaMask (ERC-7715)', () => {
  const MAGIC = `0x1626ba7e${'00'.repeat(28)}` as Hex;
  /** The delegation MetaMask would build for the approved scope, signed by the user. */
  async function walletDelegation(over: Partial<Parameters<typeof unsignedDelegation>[0]> = {}): Promise<Delegation> {
    const scope = { chain_id: 31337, delegator: user.address, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: DAY, start: NOW, expiry: NOW + 30 * DAY, recipient: null, ...over };
    return { ...unsignedDelegation(scope, 99n), signature: `0x${'ab'.repeat(65)}` };
  }
  const granted = (d: Delegation): SignerAdapter => signer(async () => ({ status: 'GRANTED', kind: 'PERMISSION', context: encodePermissionContext([d]), delegation_manager: DELEGATION_FRAMEWORK.contracts.DelegationManager }));

  it('asks MetaMask for the code-built request; keeps the delegation MetaMask built when it is inside the scope', async () => {
    const { o, vault, run } = rig({ via: 'ERC7715', ethCall: () => MAGIC });
    const s = await run(grant({ recipient: { value: MERCHANT, provenance: 'USER', selected_by: null, pasted: false } as never }));
    expect(s.pending?.payload).toMatchObject({ kind: 'PERMISSION_REQUEST', recipient: MERCHANT, request: { to: SESSION, permission: { type: 'erc20-token-periodic', isAdjustmentAllowed: false, data: { periodAmount: toHex(20_000_000n) } } } });
    expect(s.pending?.render_model.warnings.join(' ')).toMatch(/enforced by this app only/);
    const done = await o.confirm(s, granted(await walletDelegation()));
    expect(done.state).toBe('POST_VERIFIED');
    expect(vault.permissions.active(31337, user.address, NOW)).toMatchObject({ via: 'ERC7715', recipient_onchain: false, scope: { recipient: MERCHANT } });
  });

  it.each([
    ['a higher limit', { period_amount: 20_000_001n }],
    ['another session key', { delegate: MERCHANT }],
    ['a later expiry', { expiry: NOW + 31 * DAY }],
  ])('K6 refuses a granted delegation with %s, and keeps nothing', async (_, over) => {
    const { o, vault, run } = rig({ via: 'ERC7715', ethCall: () => MAGIC });
    const done = await o.confirm(await run(grant()), granted(await walletDelegation(over as never)));
    expect(done.state).toBe('FAILED');
    expect(vault.permissions.active(31337, user.address, NOW)).toBeNull();
  });

  it('K6 refuses a signature the account does not accept (ERC-1271)', async () => {
    const { o, vault, run } = rig({ via: 'ERC7715', ethCall: () => `0x${'00'.repeat(32)}` });
    expect((await o.confirm(await run(grant()), granted(await walletDelegation()))).state).toBe('FAILED');
    expect(vault.permissions.active(31337, user.address, NOW)).toBeNull();
  });
});

describe('revoking', () => {
  it('builds disableDelegation of the live delegation, from the user, shown with its scope', async () => {
    const { o, run } = rig();
    await o.confirm(await run(grant()), signTyped);
    const s = await run(revoke());
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.pending?.payload).toMatchObject({ kind: 'TX', from: user.address, calls: [{ to: DELEGATION_FRAMEWORK.contracts.DelegationManager, value: '0' }] });
    expect(fields(s)).toMatchObject({ action: 'revoke_permission', period_cap: '20 USDC (20000000 base units)' });
  });

  it('the Revoke button builds the same request with no text and no model', async () => {
    const { o, run } = rig();
    await o.confirm(await run(grant()), signTyped);
    const s = await o.submitAppRequest({ request_id: crypto.randomUUID(), kind: 'REVOKE_PERMISSION' });
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.intake.text).toBe('');
    expect(s.pending?.payload).toMatchObject({ kind: 'TX', from: user.address, calls: [{ to: DELEGATION_FRAMEWORK.contracts.DelegationManager }] });
  });

  it('the Revoke button can target a specific permission_id when multiple are live', async () => {
    const { o, run, vault } = rig();
    await o.confirm(await run(grant()), signTyped);
    await o.confirm(await run(grant({ asset: { symbol: 'ETH' }, limit: { amount: 500_000_000_000_000_000n, period_seconds: DAY } })), signTyped);
    const active = vault.permissions.activeAll(31337, user.address, NOW);
    expect(active).toHaveLength(2);
    const usdc = active.find((r) => r.scope.token !== 'ETH')!;
    const eth = active.find((r) => r.scope.token === 'ETH')!;

    const revUsdc = await o.submitAppRequest({ request_id: crypto.randomUUID(), kind: 'REVOKE_PERMISSION', permission_id: usdc.id });
    expect(revUsdc.state).toBe('AWAITING_CONFIRM');
    expect(revUsdc.permission_record?.id).toBe(usdc.id);
    expect(fields(revUsdc)).toMatchObject({ action: 'revoke_permission', period_cap: '20 USDC (20000000 base units)' });

    const revEth = await o.submitAppRequest({ request_id: crypto.randomUUID(), kind: 'REVOKE_PERMISSION', permission_id: eth.id });
    expect(revEth.state).toBe('AWAITING_CONFIRM');
    expect(revEth.permission_record?.id).toBe(eth.id);
    expect(fields(revEth)).toMatchObject({ action: 'revoke_permission', period_cap: '500000000000000000 base units' });
  });

  it('the Fund button sends ETH from the account to the session key, confirmed like any transfer (Decision 5)', async () => {
    const { o } = rig();
    const s = await o.submitAppRequest({ request_id: crypto.randomUUID(), kind: 'FUND_SESSION_KEY', amount_wei: 5n * 10n ** 15n });
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.pending?.payload).toMatchObject({ from: user.address, calls: [{ to: SESSION, value: '5000000000000000' }] });
    expect(fields(s).amount).toBe('0.005 ETH (5000000000000000 base units)');
  });

  it('there is no session key to fund without one', async () => {
    const { o } = rig({ session: null });
    await expect(o.submitAppRequest({ request_id: crypto.randomUUID(), kind: 'FUND_SESSION_KEY', amount_wei: 1n })).rejects.toThrow(/session key/);
  });

  it('with nothing live, there is nothing to revoke', async () => {
    const { run } = rig();
    const s = await run(revoke());
    expect(s.state).toBe('DENIED');
    expect(reasonOf(s)).toBe('NO_ACTIVE_PERMISSION');
  });
});
