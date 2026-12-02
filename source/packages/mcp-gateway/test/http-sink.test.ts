import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { parseEther } from 'viem';
import { AuditLog, COMPONENT_NAMES, Orchestrator, createRegistry, createStubs, type Settings, type StubWorld } from '../../orchestrator/src/index.ts';
import { AclWalletGateway } from '../src/gateway.ts';
import { GATEWAY_TOKEN_HEADER, HttpProposalSink, startProposalBridgeServer } from '../src/http-sink.ts';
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
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const call = async (g: AclWalletGateway, tool: string, args: Record<string, unknown>) => {
  const r = await (g.server as any)._registeredTools[tool].handler(args);
  return { isError: Boolean(r.isError), body: JSON.parse(r.content[0].text) as Record<string, any> };
};

describe('HttpProposalSink + startProposalBridgeServer', () => {
  it('routes prepare_transfer over loopback HTTP into Orchestrator.submitProposal()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-http-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
    logs.push(log);
    const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
    const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings: SETTINGS });
    const orchSink = new OrchestratorProposalSink({ orchestrator });

    const bridge = await startProposalBridgeServer({ sink: orchSink });
    closers.push(bridge.close);

    const httpSink = new HttpProposalSink({ url: bridge.url, token: bridge.token });
    const gateway = new AclWalletGateway({
      sink: httpSink,
      contacts: [{ label: 'Alice', address: ADDR.alice }],
      configuredChainId: 31337,
    });

    const res = await call(gateway, 'prepare_transfer', {
      to: ADDR.vendor,
      amount: '0.05',
      token: 'ETH',
      chain_id: 31337,
    });
    expect(res.isError).toBe(false);
    expect(res.body.status).toBe('AWAITING_CONFIRM');
    expect(res.body.provenance).toBe('AGENT_PROPOSED');

    const status = await call(gateway, 'get_request_status', { request_id: res.body.request_id });
    expect(status.body.status).toBe('AWAITING_CONFIRM');

    // User rejects on the wallet side -> agent sees REJECTED over HTTP
    expect(orchSink.reject(res.body.request_id)).toBe(true);
    const afterReject = await call(gateway, 'get_request_status', { request_id: res.body.request_id });
    expect(afterReject.body.status).toBe('REJECTED');
  });

  it('rejects unauthenticated requests and refuses non-loopback URLs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-http-auth-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
    logs.push(log);
    const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
    const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings: SETTINGS });
    const bridge = await startProposalBridgeServer({ sink: new OrchestratorProposalSink({ orchestrator }) });
    closers.push(bridge.close);

    const unauth = await fetch(`${bridge.url}/proposals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [GATEWAY_TOKEN_HEADER]: 'wrong-token' },
      body: JSON.stringify({}),
    });
    expect(unauth.status).toBe(401);

    expect(() => new HttpProposalSink({ url: 'https://evil.example.com', token: 'abc' })).toThrow();
    expect(() => new HttpProposalSink({ url: 'http://192.168.1.50:8080', token: 'abc' })).toThrow();
  });

  it('rate-limits repeated prepare_transfer calls to block limit probing', async () => {
    let t = 10_000;
    const dir = mkdtempSync(join(tmpdir(), 'mcp-rate-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
    logs.push(log);
    const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
    const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings: SETTINGS });
    const gateway = new AclWalletGateway({
      sink: new OrchestratorProposalSink({ orchestrator }),
      maxProposalsPerWindow: 2,
      rateLimitWindowMs: 60_000,
      now: () => t,
    });

    const r1 = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 });
    const r2 = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 });
    const r3 = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 });
    expect(r1.isError).toBe(false);
    expect(r2.isError).toBe(false);
    expect(r3.isError).toBe(true);
    expect(r3.body.status).toBe('RATE_LIMITED');

    // Window expires -> proposals work again
    t += 60_001;
    const r4 = await call(gateway, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 });
    expect(r4.isError).toBe(false);
  });

  it('enforces rate limiting on the bridge server even if the gateway process restarts', async () => {
    let t = 50_000;
    const dir = mkdtempSync(join(tmpdir(), 'mcp-bridge-rate-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
    logs.push(log);
    const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
    const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings: SETTINGS });
    const bridge = await startProposalBridgeServer({
      sink: new OrchestratorProposalSink({ orchestrator }),
      maxProposalsPerWindow: 2,
      rateLimitWindowMs: 60_000,
      now: () => t,
    });
    closers.push(bridge.close);

    // Two separate gateway instances (simulating stdio process restart by agent host)
    const g1 = new AclWalletGateway({ sink: new HttpProposalSink({ url: bridge.url, token: bridge.token }) });
    const g2 = new AclWalletGateway({ sink: new HttpProposalSink({ url: bridge.url, token: bridge.token }) });

    expect((await call(g1, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 })).isError).toBe(false);
    expect((await call(g1, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 })).isError).toBe(false);
    const blocked = await call(g2, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 });
    expect(blocked.isError).toBe(true);
    expect(blocked.body.status).toBe('RATE_LIMITED');

    t += 60_001;
    expect((await call(g2, 'prepare_transfer', { to: ADDR.vendor, amount: '0.01', token: 'ETH', chain_id: 31337 })).isError).toBe(false);
  });
});

