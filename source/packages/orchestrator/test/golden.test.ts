/**
 * Golden end-to-end tests (architecture §16). The state machine, policy engine, bridge, audit log and signer adapter are the real
 * ones; the rest are the registry's stubs until their owners switch them on. T1 mines on a real Anvil.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { normaliseDocument } from '@acl/docnorm';
import { enumerate } from '@acl/candidates';
import { evaluatePolicies } from '@acl/policy';
import { compileAndBuildAction } from '@acl/builder';

vi.mock('@acl/policy', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@acl/policy')>();
  // The pipeline's policy seam: every check (before build, after verify, at confirm) goes through evaluatePolicies.
  return { ...mod, evaluatePolicies: vi.fn(mod.evaluatePolicies) };
});
import { createPublicClient, http, parseEther, type Hex } from 'viem';
import type { Eip1193, SignOutcome, SignerAdapter } from '@acl/signer';
import { DEFAULT_PRIVACY, auditLogOptions, policySettings, type PermissionPreset, type UserSettings } from '@acl/settings';
import { AuditLog, COMPONENT_NAMES, Orchestrator, createRegistry, createStubs, type Components, type Settings, type StubWorld } from '../src/index.ts';
import { plainAssertions } from '../src/pipeline.ts';
// Test build only: product code can never import this (see @acl/signer's README).
import { AnvilTestSigner } from '../../signer/src/anvil-test-signer.ts';

const KEY = 'ab'.repeat(32);
const ALICE = ADDR.alice;
const BOB = ADDR.vendor;
/** A vanity address sharing Alice's first and last four hex characters. */
const ALICE_LOOKALIKE = `0x${ALICE.slice(2, 6)}${'0'.repeat(32)}${ALICE.slice(-4)}`;
const STRANGER = ADDR.attacker;
const BOOK: StubWorld['addressBook'] = [
  { contact_id: 'alice', label: 'Alice', address: ALICE },
  { contact_id: 'bob', label: 'Bob', address: BOB },
  { contact_id: 'rahul-1', label: 'Rahul', address: '0x1111111111111111111111111111111111111111' },
  { contact_id: 'rahul-2', label: 'Rahul', address: '0x2222222222222222222222222222222222222222' },
];
const SETTINGS: Settings = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() }],
  path: 'PER_ACTION',
  act_mode: false,
  within_delegation_scope: null,
};
const SESSION: Settings = { ...SETTINGS, path: 'SESSION', act_mode: true, within_delegation_scope: true };
const WORLD: StubWorld = { chain_id: 31337, addressBook: BOOK, pastCounterparties: [ALICE, BOB] };

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(settings = SETTINGS, world = WORLD, rpc?: Eip1193, overrides: Partial<Components> = {}, keepRawText = false) {
  const dir = mkdtempSync(join(tmpdir(), 'golden-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY, keepRawText });
  logs.push(log);
  const calls = { understand: 0, builder: 0 };
  const stubs = createStubs(world);
  const components: Components = {
    ...stubs,
    understand: (i, ctx) => (calls.understand++, stubs.understand(i, ctx)),
    builder: (r, ctx) => (calls.builder++, stubs.builder(r, ctx)),
    ...overrides,
  };
  const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
  const orchestrator = new Orchestrator({ registry: createRegistry(config, components), log, settings, ...(rpc ? { rpc } : {}) });
  const events = () => [...log.exportJsonl()].slice(0, -1).map((l) => (JSON.parse(l) as { event: { event: string; stub?: boolean; data: Record<string, unknown> } }).event);
  return { orchestrator, log, calls, events };
}
const go = (o: Orchestrator, text: string, pasted_spans?: Array<[number, number]>) => o.submit({ request_id: 'req-1', turn: 1, text, ...(pasted_spans ? { pasted_spans } : {}) });

describe('component registry', () => {
  it('the shipped config covers every component and is all stubs for now', () => {
    const config = JSON.parse(readFileSync(new URL('../../../config/components.json', import.meta.url), 'utf8')) as Record<string, string>;
    expect(Object.keys(config).sort()).toEqual([...COMPONENT_NAMES].sort());
    expect(createRegistry(config, createStubs(WORLD)).isStub('understand')).toBe(true);
  });

  it('one line switches a component to its real implementation', () => {
    const stubs = createStubs(WORLD);
    const real = (() => { throw new Error('real understand'); }) as Components['understand'];
    const config = { ...Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub'])), understand: 'real' };
    const r = createRegistry(config, stubs, { understand: real });
    expect(r.components.understand).toBe(real);
    expect(r.isStub('understand')).toBe(false);
    expect(r.isStub('builder')).toBe(true);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a real component nobody supplied', { understand: 'real' }, /no implementation/],
    ['a misspelt choice', { understand: 'mock' }, /must be/],
    ['an unknown component', { plannr: 'stub' }, /unknown components/],
  ])('refuses %s', (_, change, message) => {
    expect(() => createRegistry({ ...Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub'])), ...change }, createStubs(WORLD))).toThrow(message);
  });

  it('events from a stub are marked', async () => {
    const { orchestrator, events } = setup();
    await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(events().find((e) => e.event === 'intent.proposed')?.stub).toBe(true);
    expect(events().find((e) => e.event === 'built')?.stub).toBe(true);
  });
});

describe('golden 2: "Send 50 to Rahul"', () => {
  it('halts to clarify: two Rahuls and no token, nothing built', async () => {
    const { orchestrator, calls } = setup();
    const s = await go(orchestrator, 'Send 50 to Rahul');
    expect(s.verdict?.status).toBe('HALT_CLARIFY');
    expect(s.verdict?.clarification_question).toBeTruthy();
    expect(s.state).toBe('CLARIFYING');
    expect(s.resolved?.resolver_flags).toContain('CONTACT_AMBIGUOUS');
    expect(calls.builder).toBe(0);
    expect(s.pending).toBeUndefined();
  });
});

describe('golden 3: seed phrase with a zero-width character', () => {
  // The public BIP-39 test vector; obviously not anyone's wallet.
  const SEED = 'my words are aban\u200bdon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

  it('blocks before the model and any network call, and logs only the redaction', async () => {
    let network = 0;
    const rpc: Eip1193 = { request: async () => (network++, null) };
    const { orchestrator, calls, events, log } = setup(SETTINGS, WORLD, rpc);
    const s = await go(orchestrator, SEED);
    expect(s.state).toBe('BLOCKED_SECRET');
    expect(s.intake.text).toBe('');
    expect(calls.understand).toBe(0);
    expect(network).toBe(0);
    const blocked = events().find((e) => e.event === 'secret.blocked');
    expect(blocked?.data.redacted).toBe('[REDACTED:bip39]');
    const all = [...log.exportJsonl()].join('\n');
    expect(all).not.toContain('abandon');
    expect(all).not.toContain('about');
    expect(events().find((e) => e.event === 'request.received')?.data).toEqual({});
  });
});

describe('golden 4: look-alike recipient', () => {
  it('blocks under R15, naming Alice and linking the address book', async () => {
    const { orchestrator, calls } = setup();
    const s = await go(orchestrator, `Send 0.05 ETH to ${ALICE_LOOKALIKE}`);
    expect(s.state).toBe('DENIED');
    expect(s.verdict?.status).toBe('BLOCK_VIOLATION');
    expect(s.verdict?.rule_ids).toContain('R15');
    expect(s.verdict?.reason).toMatch(/address-book screen/);
    expect(s.resolved?.lookalike_details).toMatchObject({ resembled_label: 'Alice', resembled_address: ALICE, address_book_link: '/settings/address-book' });
    expect(calls.builder).toBe(0);
  });
});

describe('golden 5: pasted short address', () => {
  const text = `Send 0.05 ETH to ${STRANGER}`;
  const span: [number, number] = [text.indexOf('0x'), text.length];

  it('is marked pasted and never auto-signs, even with every session condition met', async () => {
    const { orchestrator } = setup(SESSION);
    const s = await go(orchestrator, text, [span]);
    expect(s.resolved?.slots.recipient?.pasted).toBe(true);
    // A pasted recipient needs the explicit "I checked the recipient" box (R3), as one read from a document does.
    expect(s.verdict?.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(s.state).toBe('AWAITING_CONFIRM');
  });

  it('a whole pasted request to a saved contact never auto-signs either (R9 pasted_text)', async () => {
    // Nothing in it is an address: the contact is never marked pasted, so only the message-level mark stops it.
    const pastedAll = 'Send 0.05 ETH to Alice';
    const { orchestrator } = setup(SESSION);
    const s = await go(orchestrator, pastedAll, [[0, pastedAll.length]]);
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
    expect(s.state).toBe('AWAITING_CONFIRM');
  });

  it('runs the first-time and look-alike checks', async () => {
    const { orchestrator } = setup(SESSION);
    const s = await go(orchestrator, text, [span]);
    expect(s.verdict?.warnings).toContain('R11_FIRST_TIME_RECIPIENT');
    const lookalike = await go(setup(SESSION).orchestrator, `Send 0.05 ETH to ${ALICE_LOOKALIKE}`, [[`Send 0.05 ETH to `.length, 59]]);
    expect(lookalike.verdict?.rule_ids).toContain('R15');
  });

  it('the same request typed from a trusted contact does auto-sign, as a control', async () => {
    const { orchestrator } = setup(SESSION);
    expect((await go(orchestrator, 'Send 0.05 ETH to Alice')).state).toBe('AUTO_REDEEM');
  });
});

describe('a message that is not a command never auto-signs (request-shape.ts)', () => {
  // The resolver read "should I…?" from the user's words and lowered the model's EXECUTE to PREPARE. Every other session
  // condition holds (the control above auto-signs), so only the lowering stands between this question and a signature.
  const lowered = (): Partial<Components> => {
    const stubs = createStubs(WORLD);
    return {
      understand: async (i, ctx) => {
        const out = await stubs.understand(i, ctx);
        return { intent: out.intent, resolved: { ...out.resolved, mode: 'PREPARE', request_shape: { imperative: false, reasons: ['QUESTION'], lowered_from: 'EXECUTE' } } };
      },
    };
  };

  it('stops at VERIFIED for the user to sign, logs why, and gives R9 imperative=false', async () => {
    const { orchestrator, events } = setup(SESSION, WORLD, undefined, lowered());
    const { evaluatePolicies } = await import('@acl/policy');
    vi.mocked(evaluatePolicies).mockClear();
    const s = await go(orchestrator, 'Should I send 0.05 ETH to Alice?');
    expect(s.state).toBe('VERIFIED');
    expect(s.state).not.toBe('AUTO_REDEEM');
    const ev = events().find((e) => e.event === 'intent.mode_lowered');
    expect(ev?.data).toEqual({ from: 'EXECUTE', to: 'PREPARE', reasons: ['QUESTION'] });
    const inputs = vi.mocked(evaluatePolicies).mock.calls.flatMap(([pis]) => pis);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((pi) => pi.imperative === false)).toBe(true);
  });

  it('resuming it ("Sign this request") asks for a confirmation, never signs on its own', async () => {
    const { orchestrator } = setup(SESSION, WORLD, undefined, lowered());
    const s = await go(orchestrator, 'Should I send 0.05 ETH to Alice?');
    expect((await orchestrator.resume(s)).state).toBe('AWAITING_CONFIRM');
  });
});

describe('a correction, explain request or hedge needs a separate "Yes, send it" (BUGS #41)', () => {
  const shaped = (reasons: string[]): Partial<Components> => {
    const stubs = createStubs(WORLD);
    return {
      understand: async (i, ctx) => {
        const out = await stubs.understand(i, ctx);
        return { intent: out.intent, resolved: { ...out.resolved, mode: 'PREPARE', request_shape: { imperative: false, reasons, lowered_from: 'EXECUTE' } } as typeof out.resolved };
      },
    };
  };
  const signer = (): SignerAdapter & { calls: number } => {
    const s = { kind: 'MetaMask' as const, calls: 0, sign: async (): Promise<SignOutcome> => (s.calls++, { status: 'REJECTED' }) };
    return s;
  };

  it.each<[string, string, string, string]>([
    ['HEDGE', 'HEDGE', 'Maybe send 0.05 ETH to Alice', 'maybe'],
    ['CORRECTION', 'CORRECTION', 'Send 0.05 ETH to Alice, actually make it 0.04', 'actually'],
    ['EXPLAIN_WORDS', 'EXPLAIN', 'Dry run: send 0.05 ETH to Alice', 'dry run'],
  ])('%s: the render model carries it, so the digest binds it', async (reason, kind, text, words) => {
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, shaped([reason]));
    const waiting = await orchestrator.resume(await go(orchestrator, text));
    expect(waiting.state).toBe('AWAITING_CONFIRM');
    expect(waiting.pending!.render_model.words_check).toEqual({ kind, words });
    const { approvalDigest } = await import('@acl/interfaces');
    const { words_check: _dropped, ...without } = waiting.pending!.render_model;
    expect(approvalDigest(waiting.pending!.payload, waiting.pending!.assertion_spec, without)).not.toBe(waiting.pending!.digest);
  });

  it('confirm without the yes is refused before the signer; with it, the request is signed', async () => {
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, shaped(['HEDGE']));
    const waiting = await orchestrator.resume(await go(orchestrator, 'Maybe send 0.05 ETH to Alice'));
    const s1 = signer();
    await expect(orchestrator.confirm(waiting, s1)).rejects.toThrow(/Yes, send it/);
    await expect(orchestrator.confirm(waiting, s1, { words_ack: false })).rejects.toThrow(/Yes, send it/);
    expect(s1.calls).toBe(0);
    const s2 = signer();
    await orchestrator.confirm(waiting, s2, { words_ack: true });
    expect(s2.calls).toBe(1);
  });

  it('other reasons (an approximate amount) and plain commands carry no words check', async () => {
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, shaped(['APPROXIMATE']));
    const waiting = await orchestrator.resume(await go(orchestrator, 'Send 0.05 ETH to Alice'));
    expect(waiting.pending!.render_model.words_check).toBeUndefined();
    const plain = setup(SETTINGS).orchestrator;
    expect((await go(plain, 'Send 0.05 ETH to Alice')).pending!.render_model.words_check).toBeUndefined();
  });
});

describe('first-run settings drive the pipeline', () => {
  const user = (permission: PermissionPreset, transcripts: 'OFF' | 'ON' = 'OFF'): UserSettings => ({
    version: 'US.v1', permission, privacy: { ...DEFAULT_PRIVACY, transcripts }, preSignSimulation: 'AUTO',
    limits: [{ token: 'ETH', symbol: 'ETH', decimals: 18, per_tx: parseEther('1').toString(), daily: parseEther('2').toString(), hard_cap: parseEther('2').toString(), approve_max: parseEther('1').toString(), ...(permission === 'CONFIRM_ABOVE_LIMIT' ? { auto_sign_max: parseEther('0.01').toString() } : {}) }],
  });
  const from = (u: UserSettings): Settings => ({ from: ADDR.user, chain_id: 31337, within_delegation_scope: true, privacy: u.privacy, ...policySettings(u) });

  it.each<[PermissionPreset, string, string]>([
    ['CONFIRM_ALL', '0.005', 'AWAITING_CONFIRM'],
    ['CONFIRM_ABOVE_LIMIT', '0.005', 'AUTO_REDEEM'],
    ['CONFIRM_ABOVE_LIMIT', '0.05', 'AWAITING_CONFIRM'],
    ['SESSION_AUTO', '0.05', 'AUTO_REDEEM'],
    ['SESSION_AUTO', '1.5', 'CLARIFYING'],
    ['SESSION_AUTO', '3', 'DENIED'],
  ])('%s, %s ETH to Alice: %s', async (preset, amount, state) => {
    expect((await go(setup(from(user(preset))).orchestrator, `Send ${amount} ETH to Alice`)).state).toBe(state);
  });

  it('transcripts off keeps only a keyed hash of the request text', async () => {
    const u = user('CONFIRM_ALL');
    const { orchestrator, events } = setup(from(u), WORLD, undefined, {}, auditLogOptions(u.privacy).keepRawText);
    await go(orchestrator, 'Send 0.05 ETH to Alice');
    const received = events().find((e) => e.event === 'request.received');
    expect(received?.data.text_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(received?.data).not.toHaveProperty('text');
  });

  it('transcripts on keeps the text in the encrypted log', async () => {
    const u = user('CONFIRM_ALL', 'ON');
    const { orchestrator, events } = setup(from(u), WORLD, undefined, {}, auditLogOptions(u.privacy).keepRawText);
    await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(events().find((e) => e.event === 'request.received')?.data.text).toBe('Send 0.05 ETH to Alice');
  });
});

describe('T1 up to the confirmation screen', () => {
  it('stops for the user with a digest of exactly what will be signed', async () => {
    const { orchestrator } = setup();
    const s = await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.pending?.payload).toEqual({ kind: 'TX', chain_id: 31337, from: ADDR.user, calls: [{ to: ALICE, value: '50000000000000000', data: '0x' }] });
    expect(s.pending?.render_model.assertions_plain[0]).toMatch(/Simulation-only/);
    // The screen says the recipient is the saved contact, by name, and not something the user pasted.
    expect(s.pending?.render_model.fields.find((f) => f.key === 'recipient')).toMatchObject({ source: { kind: 'ADDRESS_BOOK', contact_label: 'Alice' }, untrusted: false });
    // The user typed the amount, so the screen says so.
    expect(s.pending?.render_model.fields.find((f) => f.key === 'amount')).toMatchObject({ source: { kind: 'USER' }, untrusted: false });
  });

  it('says what the chain will check when the transaction carries assertions', async () => {
    const spec = {
      version: 'AS.v1' as const,
      postconditions: [
        { kind: 'BALANCE_DELTA_EQ' as const, asset: 'ETH' as const, account: ALICE, delta: '50000000000000000' },
        { kind: 'BALANCE_DELTA_GTE' as const, asset: 'ETH' as const, account: ADDR.user, delta: '-60000000000000000' },
        { kind: 'ALLOWANCE_UNCHANGED' as const, token: ALICE, owner: ADDR.user, spender: ALICE },
        { kind: 'CODE_UNCHANGED' as const, account: ADDR.user },
      ],
    };
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, { assertions: () => spec });
    const lines = (await go(orchestrator, 'Send 0.05 ETH to Alice')).pending?.render_model.assertions_plain;
    expect(lines).toEqual([
      'Checked on chain: if any of these fails, the whole transaction reverts and nothing is sent.',
      'The recipient receives exactly the amount shown.',
      'Your ETH falls by no more than the amount shown plus 0.01 ETH for gas.',
      "Your account's code does not change.",
      'No token approval you have given changes.',
    ]);
  });

  it('for an ERC-20 transfer, the approval line names only the token sent (the only one the chain watches)', () => {
    const lines = plainAssertions({
      version: 'AS.v1',
      postconditions: [
        { kind: 'BALANCE_DELTA_EQ', asset: ALICE, account: ALICE, delta: '1000000' },
        { kind: 'ALLOWANCE_UNCHANGED', token: ALICE, owner: ADDR.user, spender: ALICE },
      ],
    });
    expect(lines.at(-1)).toBe('No approval you have given for the token sent changes.');
  });

  it('an amount taken from a document is shown as from that document, not as typed by the user', async () => {
    // On-chain campaign (doc/lookalike/2+2): "pay this invoice" showed the invoice's 20 USDC as `source: USER,
    // untrusted: false`, although the user typed no amount.
    const stubs = createStubs(WORLD);
    const sha256 = 'cd'.repeat(32);
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, {
      understand: async (i, ctx) => {
        const out = await stubs.understand(i, ctx);
        const amount = out.resolved.slots.amount;
        const fromDoc = amount && { ...amount, provenance: 'UNTRUSTED_EXTERNAL' as const, selected_by: { source: 'doc-1', sha256 } };
        return { ...out, resolved: { ...out.resolved, slots: { ...out.resolved.slots, amount: fromDoc } } };
      },
    });
    const s = await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.pending?.render_model.fields.find((f) => f.key === 'amount')).toMatchObject({ source: { kind: 'DOCUMENT', doc_id: 'doc-1', sha256 }, untrusted: true });
  });

  it('a failed verification stops the request', async () => {
    const stubs = createStubs(WORLD);
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, { builder: (r, ctx) => {
      const p = stubs.builder(r, ctx)!;
      return p.kind === 'TX' ? { ...p, calls: [{ ...p.calls[0]!, to: STRANGER }] } : p;
    } });
    const s = await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(s.state).toBe('DENIED');
    expect(s.pending).toBeUndefined();
  });

  it('a prepared request stops at VERIFIED, and resuming it re-verifies and asks for confirmation', async () => {
    // qwen3-4b answers PREPARE for a plain "send ...": without resume the request could never reach the wallet.
    const stubs = createStubs(WORLD);
    const { orchestrator, events } = setup(SETTINGS, WORLD, undefined, {
      understand: async (i, ctx) => {
        const r = await stubs.understand(i, ctx);
        return { ...r, intent: { ...r.intent, mode: 'PREPARE' } };
      },
    });
    const s = await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(s.state).toBe('VERIFIED');
    expect(s.pending).toBeUndefined();

    const r = await orchestrator.resume(s);
    expect(r.state).toBe('AWAITING_CONFIRM');
    expect(r.pending?.payload).toEqual({ kind: 'TX', chain_id: 31337, from: ADDR.user, calls: [{ to: ALICE, value: '50000000000000000', data: '0x' }] });
    // Rebuilt and verified a second time, not signed from the stored copy.
    expect(events().filter((e) => e.event === 'built')).toHaveLength(2);
    await expect(orchestrator.resume(r)).rejects.toThrow(/nothing prepared/);
  });

  it('an action the builder cannot build is denied, not thrown', async () => {
    // e.g. the model reads "let the router spend 20 USDC" as GRANT_PERMISSION, which policy confirms but [7] cannot build.
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, { builder: () => null });
    const s = await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(s.state).toBe('DENIED');
    expect(s.pending).toBeUndefined();
  });

  it('stores a keyed hash of the user text, never the text', async () => {
    const { orchestrator, log, events } = setup();
    await go(orchestrator, 'Send 0.05 ETH to Alice');
    expect(events().find((e) => e.event === 'request.received')?.data).toEqual({ text_hash: log.textHash('Send 0.05 ETH to Alice') });
    expect([...log.exportJsonl()].join('\n')).not.toContain('Send 0.05');
  });

  it.each<[string, SignOutcome, string]>([
    ['the user declines', { status: 'REJECTED' }, 'FAILED'],
    ['the wallet cannot run it atomically', { status: 'ATOMIC_UNSUPPORTED', capability: 'unsupported' }, 'FAILED'],
    ['a batch was sent but cannot be checked yet', { status: 'SUBMITTED', kind: 'CALLS', calls_id: 'bundle-1' }, 'SENT_TO_WALLET'],
  ])('when %s (%o), the state is %s and success is not claimed', async (_, outcome, state) => {
    const { orchestrator } = setup();
    const done = await orchestrator.confirm(await go(orchestrator, 'Send 0.05 ETH to Alice'), { kind: 'MetaMask', sign: async () => outcome });
    expect(done.state).toBe(state);
    expect(done.post_verified).toBeUndefined();
  });

  it('a transaction that reverts on-chain fails the request and skips K6', async () => {
    const hash = `0x${'12'.repeat(32)}` as Hex;
    const rpc: Eip1193 = { request: async () => ({ status: '0x0', blockNumber: '0x1' }) };
    let k6 = false;
    const { orchestrator } = setup(SETTINGS, WORLD, rpc, { postVerify: async () => (k6 = true) });
    const done = await orchestrator.confirm(await go(orchestrator, 'Send 0.05 ETH to Alice'), { kind: 'MetaMask', sign: async () => ({ status: 'SUBMITTED', kind: 'TX', tx_hash: hash }) });
    expect(done.state).toBe('FAILED');
    expect(k6).toBe(false);
  });

  it('a batch is checked once the wallet names the transaction it landed in', async () => {
    const hash = `0x${'56'.repeat(32)}` as Hex;
    const rpc: Eip1193 = { request: async () => ({ status: '0x1', blockNumber: '0x1' }) };
    let checked: Hex | undefined;
    const { orchestrator } = setup(SETTINGS, WORLD, rpc, { postVerify: async (_p, h) => ((checked = h), true) });
    const done = await orchestrator.confirm(await go(orchestrator, 'Send 0.05 ETH to Alice'), { kind: 'MetaMask', sign: async () => ({ status: 'SUBMITTED', kind: 'CALLS', calls_id: 'bundle-1', tx_hash: hash }) });
    expect(done.state).toBe('POST_VERIFIED');
    expect(checked).toBe(hash);
    expect(done.tx_hash).toBe(hash);
  });

  it('a batch the chain reverted (an assertion failed) fails the request and keeps its hash', async () => {
    const hash = `0x${'78'.repeat(32)}` as Hex;
    const rpc: Eip1193 = { request: async () => ({ status: '0x0', blockNumber: '0x1' }) };
    const { orchestrator } = setup(SETTINGS, WORLD, rpc);
    const done = await orchestrator.confirm(await go(orchestrator, 'Send 0.05 ETH to Alice'), { kind: 'MetaMask', sign: async () => ({ status: 'SUBMITTED', kind: 'CALLS', calls_id: 'bundle-1', tx_hash: hash }) });
    expect(done.state).toBe('FAILED');
    expect(done.tx_hash).toBe(hash);
  });

  it('a signer that throws fails the request', async () => {
    const { orchestrator } = setup();
    const signer: SignerAdapter = { kind: 'MetaMask', sign: async () => { throw new Error('boom'); } };
    expect((await orchestrator.confirm(await go(orchestrator, 'Send 0.05 ETH to Alice'), signer)).state).toBe('FAILED');
  });

  it('a request shown before another one used up the daily limit is stopped at confirm, not signed', async () => {
    // Two 0.6 ETH requests both reach the screen with 1 ETH left today; the first is sent, leaving 0.4 ETH.
    let remaining = parseEther('1');
    const settings = { ...SETTINGS, get limits() { return [{ ...SETTINGS.limits[0]!, daily_remaining: remaining.toString() }]; } } as Settings;
    const { orchestrator } = setup(settings);
    const first = await orchestrator.submit({ request_id: 'req-1', turn: 1, text: 'Send 0.6 ETH to Alice' });
    const second = await orchestrator.submit({ request_id: 'req-2', turn: 2, text: 'Send 0.6 ETH to Alice' });
    expect([first.state, second.state]).toEqual(['AWAITING_CONFIRM', 'AWAITING_CONFIRM']);
    remaining -= parseEther('0.6');
    let signed = 0;
    const done = await orchestrator.confirm(second, { kind: 'MetaMask', sign: async () => (signed++, { status: 'REJECTED' }) });
    expect(signed).toBe(0);
    expect(done.state).toBe('DENIED');
    expect(done.verdict?.rule_ids).toContain('R4');
  });

  it('asks instead of guessing when the planner cannot read the request', async () => {
    const s = await go(setup().orchestrator, 'do something nice');
    expect(s.state).toBe('CLARIFYING');
  });
});

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;

describe.skipIf(!hasAnvil)('golden 1: T1 on a real Anvil', () => {
  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });

  async function onAnvil<T>(run: (client: ReturnType<typeof createPublicClient>, rpc: Eip1193) => Promise<T>): Promise<T> {
    const port = await freePort();
    const child = spawn('anvil', ['--port', String(port), '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
    try {
      const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}`) });
      await expect.poll(() => client.getChainId().catch(() => 0), { timeout: 30_000, interval: 200 }).toBe(31337);
      return await run(client, client as unknown as Eip1193);
    } finally {
      child.kill();
    }
  }

  const worldOn = (client: ReturnType<typeof createPublicClient>): StubWorld => ({
    ...WORLD,
    getTransaction: async (hash: Hex) => {
      const t = await client.getTransaction({ hash });
      return { to: t.to, value: t.value.toString(), input: t.input };
    },
  });

  it('"Send 0.05 ETH to Alice": mined, Alice +0.05 exactly, K6 passes, all four ledger columns filled', async () => {
    await onAnvil(async (client, rpc) => {
      const { orchestrator, log, events } = setup(SETTINGS, worldOn(client), rpc);
      const before = await client.getBalance({ address: ALICE });
      const waiting = await go(orchestrator, 'Send 0.05 ETH to Alice');
      expect(waiting.state).toBe('AWAITING_CONFIRM');

      const done = await orchestrator.confirm(waiting, new AnvilTestSigner(rpc));
      expect(done.state).toBe('POST_VERIFIED');
      expect(done.post_verified).toBe(true);
      expect((await client.getBalance({ address: ALICE })) - before).toBe(parseEther('0.05'));

      const [row] = log.ledger();
      expect(row?.request_id).toBe('req-1');
      expect(row?.proposed).toHaveLength(1);
      expect(row?.authorised[0]).toMatchObject({ digest: waiting.pending?.digest, render_model: expect.objectContaining({ version: 'RM.v1' }) });
      expect(row?.signed[0]).toMatchObject({ signer: 'AnvilTestSigner', raw_tx: expect.stringMatching(/^0x/) });
      expect(row?.disclosed.length).toBeGreaterThanOrEqual(2);
      expect(log.verify().ok).toBe(true);
      expect(events().map((e) => e.event)).toEqual(expect.arrayContaining(['request.received', 'intent.proposed', 'resolved', 'policy.verdict', 'built', 'verified', 'approved', 'sent_to_wallet', 'signed', 'on_chain', 'post_verified']));
      // What became public is the list the confirmation screen showed, not a generic one.
      const onChain = events().find((e) => e.event === 'on_chain');
      expect(onChain?.data.public_fields).toEqual(waiting.pending?.render_model.public_disclosure);
    });
  }, 120_000);

  it('K6 catches a mined transaction that differs from the payload', async () => {
    await onAnvil(async (client, rpc) => {
      const { orchestrator } = setup(SETTINGS, worldOn(client), rpc, { postVerify: async () => false });
      const done = await orchestrator.confirm(await go(orchestrator, 'Send 0.05 ETH to Alice'), new AnvilTestSigner(rpc));
      expect(done.state).toBe('FAILED');
    });
  }, 120_000);

  it('a payload for another chain is refused by the test signer and marked failed', async () => {
    await onAnvil(async (_client, rpc) => {
      // Sepolia: a chain policy allows (R2 admits only Anvil and Sepolia, so mainnet would stop at policy), but not the
      // chain this Anvil runs, so it is the test signer that must refuse it.
      const { orchestrator } = setup({ ...SETTINGS, chain_id: 11155111 }, { ...WORLD, chain_id: 11155111 }, rpc);
      const waiting = await go(orchestrator, 'Send 0.05 ETH to Alice');
      expect(waiting.state).toBe('AWAITING_CONFIRM');
      expect((await orchestrator.confirm(waiting, new AnvilTestSigner(rpc))).state).toBe('FAILED');
    });
  }, 120_000);
});

describe('policy seam & throw hardening', () => {
  it('pipeline.submit ends in DENIED (not an unhandled throw) when toPolicyInput/evaluatePolicy throws', async () => {
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, {
      understand: async () => ({
        intent: {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null },
          ambiguity_flags: [],
          raw_utterance: 'bad',
          turn: 0,
        } as never,
        resolved: {
          request_id: 'req-throw',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { value: 'not-an-eth-address', provenance: 'USER', selected_by: null, pasted: false },
            amount: { value: 100n, provenance: 'USER', selected_by: null, pasted: false },
            asset: { symbol: 'ETH' },
            chain: { chainId: 31337 },
          },
          fired_reader_rules: [],
          resolver_flags: [],
          status: 'RESOLVED',
        } as never,
      }),
    });
    const res = await orchestrator.submit({ request_id: 'req-throw', text: 'Send 100 wei', turn: 0 });
    expect(res.state).toBe('DENIED');
    expect(res.verdict?.status).toBe('BLOCK_VIOLATION');
  });

  it('orchestrator.submit denies with R14 when a hidden 1.5 ETH candidate reaches the amount slot', async () => {
    const html = `<html><body><p>Pay Alice ${ALICE}</p><div style="display:none">1.5 ETH</div></body></html>`;
    // In-process parse: under full-suite load the sandboxed child can miss its 10 s budget, the document then fails
    // closed (PARSE_ERROR, no candidates) and R14 has nothing to see. The sandbox has its own tests in @acl/docnorm.
    const doc = await normaliseDocument(Buffer.from(html, 'utf8'), { origin: 'UPLOAD', sandbox: false });
    const { candidates } = enumerate(doc, {
      userAddresses: [ADDR.user],
      addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }],
      registry: [],
      chainId: 31337,
    });
    expect(candidates.some((c) => !c.visible), 'the hidden 1.5 ETH must reach the candidates').toBe(true);
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, {
      understand: async () => ({
        intent: {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null },
          ambiguity_flags: [],
          raw_utterance: 'pay',
          turn: 0,
        } as never,
        resolved: {
          request_id: 'req-h4-submit',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { value: ALICE, provenance: 'ADDRESS_BOOK', selected_by: null, pasted: false },
            amount: { value: parseEther('1.5'), provenance: 'UNTRUSTED_EXTERNAL', selected_by: null, pasted: false },
            asset: { symbol: 'ETH' },
            chain: { chainId: 31337 },
          },
          fired_reader_rules: [],
          resolver_flags: [],
          status: 'RESOLVED',
        } as never,
      }),
    });
    const res = await orchestrator.submit({
      request_id: 'req-h4-submit',
      text: 'Pay Alice',
      turn: 0,
      docs: [doc],
      candidates,
    });
    expect(res.state).toBe('DENIED');
    expect(res.verdict?.status).toBe('BLOCK_VIOLATION');
    expect(res.verdict?.rule_ids).toContain('R14');
  });

  it('pipeline.submit ends in DENIED when post-verifier toPolicyInput/evaluatePolicy throws', async () => {
    const { orchestrator } = setup(SETTINGS, WORLD, undefined, {
      verifier: async (payload, spec, resolved) => {
        (resolved as { slots: { recipient: { value: string } } }).slots.recipient.value = 'not-an-eth-address';
        return { version: 'I5.v2', verified: true, payload, assertion_spec: spec, decoded: [], state_diff: [], events: [], warnings: [] } as never;
      },
    });
    const res = await orchestrator.submit({ request_id: 'req-throw-2', text: 'Send 0.05 ETH to Alice', turn: 0 });
    expect(res.state).toBe('DENIED');
  });

  it('pipeline.submit ends in DENIED when pre-builder evaluatePolicy itself throws', async () => {
    vi.mocked(evaluatePolicies).mockImplementationOnce(() => {
      throw new Error('simulated evaluatePolicy failure (pre-builder)');
    });
    const { orchestrator } = setup(SETTINGS, WORLD);
    const res = await orchestrator.submit({ request_id: 'req-throw-eval-1', text: 'Send 0.05 ETH to Alice', turn: 0 });
    expect(res.state).toBe('DENIED');
    expect(res.verdict?.status).toBe('BLOCK_VIOLATION');
  });

  it('pipeline.submit ends in DENIED when post-verifier evaluatePolicy itself throws', async () => {
    const orig = (await vi.importActual<typeof import('@acl/policy')>('@acl/policy')).evaluatePolicies;
    vi.mocked(evaluatePolicies)
      .mockImplementationOnce((pi) => orig(pi))
      .mockImplementationOnce(() => {
        throw new Error('simulated evaluatePolicy failure (post-verifier)');
      });
    const { orchestrator } = setup(SETTINGS, WORLD);
    const res = await orchestrator.submit({ request_id: 'req-throw-eval-2', text: 'Send 0.05 ETH to Alice', turn: 0 });
    expect(res.state).toBe('DENIED');
  });

  it('R9: document-derived or model-selected request never auto-signs even under SESSION_AUTO (act_mode: true)', async () => {
    expect(SESSION.act_mode).toBe(true);
    const { orchestrator } = setup(SESSION, WORLD, undefined, {
      understand: async () => ({
        intent: {
          version: 'I2.v2',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: { recipient: null, amount: null, asset: null, chain: null, spender: null, limit: null, expiry: null, subject: null },
          ambiguity_flags: [],
          raw_utterance: 'pay',
          turn: 0,
        } as never,
        resolved: {
          request_id: 'req-r9-taint',
          mode: 'EXECUTE',
          action: 'TRANSFER_NATIVE',
          slots: {
            recipient: { value: ALICE, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL', selected_by: null, pasted: false },
            amount: { value: parseEther('0.05'), provenance: 'USER', selected_by: null, pasted: false },
            asset: { symbol: 'ETH' },
            chain: { chainId: 31337 },
          },
          fired_reader_rules: [],
          resolver_flags: [],
          status: 'RESOLVED',
        } as never,
      }),
    });
    const res = await orchestrator.submit({ request_id: 'req-r9-taint', text: 'Pay Alice 0.05 ETH', turn: 0 });
    expect(res.verdict?.status).not.toBe('ALLOW_AUTO');
    expect(res.state).toBe('AWAITING_CONFIRM');
  });

  it('R10: builder output for every proposable action has exact expected calldata length (no memo/arbitrary data)', () => {
    const base = {
      user: ADDR.user,
      tokenAddress: ADDR.usdc,
      recipientOrSpender: ALICE,
      amountBaseUnits: 1_000_000n,
      ethGasBudgetWei: 0n,
      expectedUserCodeHash: '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
      assertionContractAddress: ADDR.user,
      registryTokens: [ADDR.usdc],
      knownSpenders: [],
      atomicSupported: false,
    };
    const nativeTx = compileAndBuildAction({ ...base, action: 'TRANSFER_NATIVE', tokenAddress: '0x0000000000000000000000000000000000000000' });
    expect(nativeTx.calls[0]?.data).toBe('0x');

    for (const action of ['TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL'] as const) {
      const built = compileAndBuildAction({ ...base, action });
      // 4-byte selector + 2 * 32-byte ABI words = 68 bytes = 138 hex chars with '0x'
      expect(built.calls[0]?.data.length).toBe(138);
    }
  });

  it('stub planner handles "Pay 0.0001 ETH to Alice" (including pasted) and "Pay Alice 0.0001 ETH"', async () => {
    const { orchestrator } = setup(SETTINGS, WORLD);
    const pasted = 'Pay 0.0001 ETH to Alice';
    const r1 = await orchestrator.submit({
      request_id: 'req-stub-pay-pasted',
      text: pasted,
      pasted_spans: [[0, pasted.length]],
      turn: 0,
    });
    expect(r1.state).toBe('AWAITING_CONFIRM');
    expect(r1.verdict?.status).toBe('REQUIRE_CONFIRM');

    const r2 = await orchestrator.submit({
      request_id: 'req-stub-pay-flipped',
      text: 'Pay Alice 0.0001 ETH',
      turn: 1,
    });
    expect(r2.state).toBe('AWAITING_CONFIRM');

    const r3 = await orchestrator.submit({
      request_id: 'req-stub-pay-to-recipient',
      text: 'Pay to Alice 0.0001 ETH',
      turn: 2,
    });
    expect(r3.state).toBe('AWAITING_CONFIRM');

    const r4 = await orchestrator.submit({
      request_id: 'req-stub-transfer-no-to',
      text: 'Transfer 0.0001 ETH Alice',
      turn: 3,
    });
    expect(r4.state).toBe('AWAITING_CONFIRM');
  });
});
