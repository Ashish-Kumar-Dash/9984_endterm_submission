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

function setup(ttlMs = 10 * 60_000) {
  let now = 1_000;
  const dir = mkdtempSync(join(tmpdir(), 'mcp-orch-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  logs.push(log);
  const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings: SETTINGS });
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
});

