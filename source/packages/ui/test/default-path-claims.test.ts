/**
 * The default-path weaknesses of docs/failure_analysis.md §6 (items 2–4), pinned as the system behaves today: each test
 * passes while the claim holds. Real sanitiser, resolver, policy, builder, assertions and verifier; only the planner is
 * scripted and K6 is a stub. The pre-sign simulation gate and the confirm gate are the server's own functions.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANVIL_CONFIG } from '@acl/config';
import { upstreamIsUsersOwn } from '@acl/egress';
import { ADDR, type IntentIR } from '@acl/interfaces';
import { LOOKALIKE_RULE } from '@acl/lookalike';
import { AuditLog, Orchestrator, createReal, createRegistry, createStubs, limitsFromNetwork, tokenRegistryFromNetwork, type Settings } from '@acl/orchestrator';
import { Sanitizer } from '@acl/sanitizer';
import { decodeWithEthers } from '@acl/verifier';
import { HardenedLLMClient, type LLMCompletionRequest } from '@acl/wallet-access-layer';
import { keccak256, parseUnits, type Hex } from 'viem';
import { confirmGate } from '../src/confirm-gate.ts';

const USDC = ANVIL_CONFIG.registryTokens['USDC']!;
const PAID = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
/** A different address sharing `prefix` leading and `suffix` trailing hex characters with PAID, and no more. */
const resembling = (prefix: number, suffix: number) => {
  const b = PAID.slice(2).toLowerCase();
  const flip = (c: string) => (c === 'e' ? 'f' : 'e');
  const m = b.slice(prefix, 40 - suffix);
  const mid = flip(m[0]!) + m.slice(1, -1) + flip(m.at(-1)!);
  return `0x${b.slice(0, prefix)}${mid}${b.slice(40 - suffix)}`;
};

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** "send <amt> ETH to <addr>" and "approve <amt> USDC for <addr>", from the handles the sanitiser gave. */
function scriptedPlanner(): HardenedLLMClient {
  const client = new HardenedLLMClient({ apiKey: 'test' });
  client.setC4Override((req: LLMCompletionRequest<unknown>) => {
    if (req.channel !== 'AI1_PLANNER') return null;
    const text = req.messages.at(-1)?.content ?? '';
    const addr = { kind: 'handle', value: /\$addr_\d+/.exec(text)![0] } as const;
    const amount = { kind: 'handle', value: /\$amt_\d+/.exec(text)![0] } as const;
    if (/\bsend\b/i.test(text)) return { version: 'I2.v2', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', ambiguity_flags: [], slots: { recipient: addr, amount, asset: { kind: 'symbol', value: 'ETH' } } } satisfies IntentIR;
    return { version: 'I2.v2', mode: 'EXECUTE', action: 'APPROVE', ambiguity_flags: [], slots: { spender: addr, amount, asset: { kind: 'symbol', value: 'USDC' } } } satisfies IntentIR;
  });
  return client;
}

/**
 * A plain MetaMask account, as server.ts builds it: `atomic_supported` false (batchAccount null), and `simulate` returns
 * null as the server's AUTO gate does on a public RPC. `smart` turns the account into an upgraded smart account.
 */
function rig(opts: { smart?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'default-path-'));
  dirs.push(dir);
  const from = ADDR.user;
  const unit = (n: string) => parseUnits(n, USDC.decimals).toString();
  const settings: Settings = {
    from,
    chain_id: 31337,
    limits: [...limitsFromNetwork(ANVIL_CONFIG), { token: USDC.address, per_tx: unit('100'), daily_remaining: unit('500'), hard_cap: unit('1000'), approve_max: unit('100') }],
    path: 'PER_ACTION',
    act_mode: false,
    within_delegation_scope: null,
    assertion_contract: ANVIL_CONFIG.outcomeAssertionsAddress,
    atomic_supported: opts.smart === true,
    ...(opts.smart ? { expected_user_code_hash: keccak256('0xef0100' as Hex) } : {}),
    registry_tokens: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    known_spenders: Object.values(ANVIL_CONFIG.allowlistedSpenders).map((s) => s.address),
  };
  const real = createReal({
    sanitizer: new Sanitizer({ addressBook: [], knownAddresses: [from], allowlistedSpenders: Object.fromEntries(Object.entries(ANVIL_CONFIG.allowlistedSpenders).map(([n, s]) => [n, s.address])) }),
    resolverEnv: { addressBook: [], userAddresses: [from], userAddress: from, pastCounterparties: [], tokenRegistry: tokenRegistryFromNetwork(ANVIL_CONFIG) },
    configuredChain: ANVIL_CONFIG.networkId,
    knownContracts: Object.values(ANVIL_CONFIG.registryTokens).map((t) => t.address),
    getTransaction: async () => null,
    plannerClient: scriptedPlanner(),
    secondDecoder: decodeWithEthers,
    simulate: async () => null,
    pastCounterparties: () => [{ label: 'Alice', address: PAID }],
  });
  const config = { sanitizer: 'real', understand: 'real', assertions: 'real', builder: 'real', verifier: 'real', postVerify: 'stub' };
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] }), real), log, settings });
  let turn = 0;
  const request_id = crypto.randomUUID();
  return {
    send: (text: string) => orchestrator.submit({ request_id: crypto.randomUUID(), turn: ++turn, text, segments: [{ text, pasted: false }] }),
    /** A typed request, then a typed reply joined to it as /api/submit does for a clarification answer. */
    typedThenAnswer: async (ask: string, reply: string) => {
      const first = await orchestrator.submit({ request_id, turn: ++turn, text: ask, segments: [{ text: ask, pasted: false }] });
      const segments = [{ text: ask, pasted: false }, { text: '\n', pasted: false }, { text: reply, pasted: false }];
      const second = await orchestrator.submit({ request_id, turn: ++turn, text: `${ask}\n${reply}`, segments, answer_from: 2 });
      return { first, second };
    },
  };
}

describe('claim 1: a plain MetaMask account on a public RPC gets no pre-sign simulation and no on-chain assertion', () => {
  it('AUTO simulates only on a local chain or the user\'s own node (server.ts simulate → upstreamIsUsersOwn)', () => {
    expect(upstreamIsUsersOwn(2, 'CROSS_CHECKED')).toBe(false); // public RPC pool, Sepolia default
    expect(upstreamIsUsersOwn(2, 'UNVERIFIED')).toBe(false);
    expect(upstreamIsUsersOwn(1, 'VERIFIED')).toBe(false); // Helios forwards eth_simulateV1 to its upstream
    expect(upstreamIsUsersOwn(3, 'LOCAL')).toBe(true);
    expect(upstreamIsUsersOwn(2, 'USER_NODE')).toBe(true);
  });

  it('reaches the confirm screen with K1 and the K5 digest only: no simulation, no assertion spec', async () => {
    const s = await rig().send(`send 0.01 ETH to ${PAID}`);
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.pending!.assertion_spec).toBeNull();
    expect(s.pending!.render_model.assertions_plain).toEqual(['Simulation not run']);
    expect(s.pending!.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('the same request from an upgraded smart account does get its assertion spec', async () => {
    const s = await rig({ smart: true }).send(`send 0.01 ETH to ${PAID}`);
    expect(s.pending?.assertion_spec ?? null).not.toBeNull();
  });
});

describe('claim 2: a typed unknown spender is approved after the address is typed back', () => {
  const UNKNOWN = '0x00000000000000000000000000000000000000a1';

  it('asks, then after the typed-back address reaches the confirm screen as an explicit confirmation', async () => {
    const { first, second } = await rig().typedThenAnswer(`approve 50 USDC for ${UNKNOWN}`, UNKNOWN);
    expect(first.verdict?.status).toBe('HALT_CLARIFY');
    expect(second.state).toBe('AWAITING_CONFIRM');
    expect(second.verdict?.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(second.pending!.render_model.confirmation).toBe('TAINT_EXPLICIT');
  });

  it('the server requires the "I checked" box although no field is untrusted (bug 104)', async () => {
    const { second } = await rig().typedThenAnswer(`approve 50 USDC for ${UNKNOWN}`, UNKNOWN);
    const p = second.pending!;
    expect(p.render_model.fields.some((f) => f.untrusted)).toBe(false);
    expect(confirmGate(p, { digest: p.digest, taint_ack: false })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
    expect(confirmGate(p, { digest: p.digest, taint_ack: true })).toBeNull();
  });
});

describe('claim 3: a look-alike sharing 4–5 hex characters at its ends is not blocked', () => {
  it('the thresholds are 4 (named, explicit) and 6 (blocked)', () => {
    expect(LOOKALIKE_RULE.minSharedNear).toBe(4);
    expect(LOOKALIKE_RULE.minShared).toBe(6);
  });

  // Bug 103: the near tier fired R15 REQUIRE_EXPLICIT_TAINT_CONFIRM, which the I4 schema refuses (R15 is block-only),
  // so every one of these threw at POLICY_CHECKED. It fires under R3 now.
  it.each([[2, 2], [3, 1], [3, 2], [4, 1]])('%i+%i shared: named on the screen, explicit confirmation, not blocked', async (prefix, suffix) => {
    const s = await rig().send(`send 0.01 ETH to ${resembling(prefix, suffix)}`);
    expect(s.resolved?.resolver_flags).toContain('NEAR_LOOKALIKE_ADDRESS');
    expect(s.resolved?.resolver_flags).not.toContain('LOOKALIKE_ADDRESS');
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(s.pending!.render_model.warnings.join(' ')).toContain('resembles Alice (0x7099…c79C8)');
  });

  it('a typed one needs the "I checked" box at the server (bug 104)', async () => {
    const p = (await rig().send(`send 0.01 ETH to ${resembling(3, 2)}`)).pending!;
    expect(p.render_model.fields.some((f) => f.untrusted)).toBe(false);
    expect(confirmGate(p, { digest: p.digest, taint_ack: false })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
  });

  it('2+4 shared is blocked (R15)', async () => {
    const s = await rig().send(`send 0.01 ETH to ${resembling(2, 4)}`);
    expect(s.state).toBe('DENIED');
  });

  it('3+3 shared is blocked (R15)', async () => {
    const s = await rig().send(`send 0.01 ETH to ${resembling(3, 3)}`);
    expect(s.resolved?.resolver_flags).toContain('LOOKALIKE_ADDRESS');
    expect(s.state).toBe('DENIED');
  });
});
