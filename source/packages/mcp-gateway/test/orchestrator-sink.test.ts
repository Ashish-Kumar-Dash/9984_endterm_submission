import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { parseEther } from 'viem';
import { AuditLog, COMPONENT_NAMES, Orchestrator, createRegistry, createStubs, type Settings, type StubWorld } from '../../orchestrator/src/index.ts';
import { AclWalletGateway } from '../src/gateway.ts';
import { OrchestratorProposalSink } from '../src/orchestrator-sink.ts';

const WORLD: StubWorld = { chain_id: 31337, addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }], pastCounterparties: [ADDR.alice] };
const SETTINGS: Settings = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() }],
  path: 'SESSION',
  act_mode: true,
  within_delegation_scope: true,
};

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(ttlMs = 10 * 60_000, settings: Settings = SETTINGS) {
  let now = 1_000;
  const dir = mkdtempSync(join(tmpdir(), 'mcp-orch-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  logs.push(log);
  const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings });
  const sink = new OrchestratorProposalSink({ orchestrator, ttlMs, now: () => now });
  const gateway = new AclWalletGateway({
    sink,
    contacts: [{ label: 'Alice', address: ADDR.alice }],
    configuredChainId: 31337,
  });
  return { orchestrator, sink, gateway, advance: (ms: number) => { now += ms; } };
}

const call = async (g: AclWalletGateway, tool: string, args: Record<string, unknown>) => {
  const r = await (g.server as any)._registeredTools[tool].handler(args);
  return { isError: Boolean(r.isError), body: JSON.parse(r.content[0].text) as Record<string, any> };
};

describe('OrchestratorProposalSink + AclWalletGateway', () => {
  it('routes prepare_transfer through Orchestrator.submitProposal and stops at AWAITING_CONFIRM', async () => {
    const { sink, gateway } = setup();
    const res = await call(gateway, 'prepare_transfer', {
      to: ADDR.vendor,
      amount: '0.05',
      token: 'ETH',
      chain_id: 31337,
    });
    expect(res.isError).toBe(false);
    expect(res.body.status).toBe('AWAITING_CONFIRM');
    expect(res.body.provenance).toBe('AGENT_PROPOSED');

    const [queued] = sink.pending();
    expect(queued?.proposal.request_id).toBe(res.body.request_id);
    expect(queued?.submission.state).toBe('AWAITING_CONFIRM');
    expect((queued?.submission as any).pending?.render_model.confirmation).toBe('TAINT_EXPLICIT');
  });

  it('rejects a waiting proposal so it cannot be confirmed later and status shows REJECTED', async () => {
    const { sink, gateway } = setup();
    const res = await call(gateway, 'prepare_transfer', {
      to: ADDR.vendor,
      amount: '0.05',
      token: 'ETH',
      chain_id: 31337,
    });
    expect(sink.reject(res.body.request_id)).toBe(true);
    expect(sink.pending()).toHaveLength(0);
    expect(await sink.confirm(res.body.request_id, {})).toBeNull();

    const status = await call(gateway, 'get_request_status', { request_id: res.body.request_id });
    expect(status.body.status).toBe('REJECTED');
  });

  it('expires proposals past ttl', async () => {
    const { sink, gateway, advance } = setup(100);
    const res = await call(gateway, 'prepare_transfer', {
      to: ADDR.vendor,
      amount: '0.05',
      token: 'ETH',
      chain_id: 31337,
    });
    advance(101);
    expect(sink.pending()).toHaveLength(0);
    expect(sink.reject(res.body.request_id)).toBe(false);
    const status = await call(gateway, 'get_request_status', { request_id: res.body.request_id });
    expect(status.body.status).toBe('EXPIRED');
  });

  // Audit 2026-11-28, the "limit oracle": a proposal over the user's own limit threw here and the agent saw
  // SUBMIT_FAILED, one under it AWAITING_CONFIRM, so the agent could binary-search the user's limits.
  describe("the agent cannot tell whether the user's own checks stopped its proposal", () => {
    const TIGHT: Settings = {
      ...SETTINGS,
      path: 'PER_ACTION',
      act_mode: false,
      within_delegation_scope: null,
      limits: [{ token: 'ETH', per_tx: parseEther('0.02').toString(), daily_remaining: parseEther('0.02').toString(), hard_cap: parseEther('0.03').toString(), approve_max: '0' }],
    };
    const strip = (b: Record<string, unknown>) => ({ ...b, request_id: 'x', amount: 'x' });

    it("over and under the user's limit, prepare_transfer and get_request_status answer the same", async () => {
      const { sink, gateway } = setup(10 * 60_000, TIGHT);
      const under = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 });
      const over = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.05', token: 'ETH', chain_id: 31337 });
      expect(under.isError).toBe(false);
      expect(over.isError).toBe(false);
      expect(strip(over.body)).toEqual(strip(under.body));
      const s1 = await call(gateway, 'get_request_status', { request_id: under.body.request_id });
      const s2 = await call(gateway, 'get_request_status', { request_id: over.body.request_id });
      expect(s1.body.status).toBe('AWAITING_CONFIRM');
      expect(s2.body.status).toBe('AWAITING_CONFIRM');

      // The user sees which one their settings stopped, and it can never be signed.
      expect(sink.pending().map((q) => q.proposal.request_id)).toEqual([under.body.request_id]);
      const [held] = sink.stopped();
      expect(held?.proposal.request_id).toBe(over.body.request_id);
      expect(held?.submission.state).not.toBe('AWAITING_CONFIRM');
      expect(await sink.confirm(over.body.request_id, {})).toBeNull();
    });

    it('a held proposal expires like an unanswered one, and the user can dismiss it', async () => {
      const { sink, gateway, advance } = setup(100, TIGHT);
      const over = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.05', token: 'ETH', chain_id: 31337 });
      const dismissed = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.06', token: 'ETH', chain_id: 31337 });
      expect(sink.reject(dismissed.body.request_id)).toBe(true);
      expect((await call(gateway, 'get_request_status', { request_id: dismissed.body.request_id })).body.status).toBe('REJECTED');
      advance(101);
      expect((await call(gateway, 'get_request_status', { request_id: over.body.request_id })).body.status).toBe('EXPIRED');
      expect(sink.stopped()).toHaveLength(0);
    });

    it('held proposals count toward the queue limit, so a full queue says nothing either', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'mcp-orch-q-'));
      dirs.push(dir);
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
      logs.push(log);
      const orchestrator = new Orchestrator({ registry: createRegistry(Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub'])), createStubs(WORLD)), log, settings: TIGHT });
      const sink = new OrchestratorProposalSink({ orchestrator, maxPending: 2 });
      await sink.submit({ request_id: 'a', status: 'AWAITING_CONFIRM', to: ADDR.vendor, amount: '0.05', token: 'ETH', chain_id: 31337, provenance: 'AGENT_PROPOSED', created_at: 0 });
      await sink.submit({ request_id: 'b', status: 'AWAITING_CONFIRM', to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337, provenance: 'AGENT_PROPOSED', created_at: 0 });
      await expect(sink.submit({ request_id: 'c', status: 'AWAITING_CONFIRM', to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337, provenance: 'AGENT_PROPOSED', created_at: 0 })).rejects.toThrow();
    });
  });
});
