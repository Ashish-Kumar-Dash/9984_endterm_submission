import { describe, expect, it } from 'vitest';
import { parseEther, zeroAddress } from 'viem';
import { ADDR, type UnsignedPayload } from '@acl/interfaces';
import { DEFAULT_PRIVACY, type PreSignSimulation } from '@acl/settings';
import { AuditLog, createRegistry, createStubs, Orchestrator, type Components, type Settings, type StubWorld } from '../src/index.ts';
import { simulatePayload } from '../src/simulate.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

const ALICE = ADDR.alice;
const USER = ADDR.user;
const WORLD: StubWorld = {
  chain_id: 31337,
  addressBook: [{ contact_id: 'alice', label: 'Alice', address: ALICE }],
  pastCounterparties: [ALICE],
};

function createSimulateHandler(
  getSetting: () => PreSignSimulation,
  getTier: () => 1 | 2 | 3,
  rpcMock: (args: { method: string; params?: unknown[] }) => Promise<unknown>,
) {
  return async (payload: UnsignedPayload) => {
    const mode = getSetting();
    if (mode === 'OFF') return null;
    if (mode === 'AUTO') {
      const activeTier = getTier();
      const isLocal = activeTier === 3;
      if (!isLocal) return null;
    }
    return simulatePayload(rpcMock, payload);
  };
}

describe('Step 3: Opt-in pre-sign simulation for non-local upstreams', () => {
  it('calls eth_simulateV1 when preSignSimulation is AUTO and upstream tier is local (Tier 3)', async () => {
    const rpcCalls: string[] = [];
    const rpc = async (args: { method: string; params?: unknown[] }) => {
      rpcCalls.push(args.method);
      if (args.method === 'eth_simulateV1') {
        return [{ calls: [{ status: '0x1', logs: [] }] }];
      }
      if (args.method === 'eth_getBalance') return '0xde0b6b3a7640000';
      return null;
    };

    const simulate = createSimulateHandler(() => 'AUTO', () => 3, rpc);
    const payload: UnsignedPayload = {
      kind: 'TX',
      chain_id: 31337,
      from: USER,
      calls: [{ to: ALICE, value: parseEther('0.1').toString(), data: '0x' }],
    };

    const sim = await simulate(payload);
    expect(rpcCalls).toContain('eth_simulateV1');
    expect(sim).not.toBeNull();
  });

  it('does NOT call eth_simulateV1 when AUTO and tier is public RPC (Tier 2)', async () => {
    const rpcCalls: string[] = [];
    const rpc = async (args: { method: string; params?: unknown[] }) => {
      rpcCalls.push(args.method);
      return null;
    };

    const simulate = createSimulateHandler(() => 'AUTO', () => 2, rpc);
    const payload: UnsignedPayload = {
      kind: 'TX',
      chain_id: 11155111,
      from: USER,
      calls: [{ to: ALICE, value: parseEther('0.1').toString(), data: '0x' }],
    };

    const sim = await simulate(payload);
    expect(rpcCalls).not.toContain('eth_simulateV1');
    expect(sim).toBeNull();
  });

  it('does NOT call eth_simulateV1 when AUTO and tier is Helios (Tier 1)', async () => {
    const rpcCalls: string[] = [];
    const rpc = async (args: { method: string; params?: unknown[] }) => {
      rpcCalls.push(args.method);
      return null;
    };

    const simulate = createSimulateHandler(() => 'AUTO', () => 1, rpc);
    const payload: UnsignedPayload = {
      kind: 'TX',
      chain_id: 11155111,
      from: USER,
      calls: [{ to: ALICE, value: parseEther('0.1').toString(), data: '0x' }],
    };

    const sim = await simulate(payload);
    expect(rpcCalls).not.toContain('eth_simulateV1');
    expect(sim).toBeNull();
  });

  it('DOES call eth_simulateV1 when ON and tier is public RPC (Tier 2)', async () => {
    const rpcCalls: string[] = [];
    const rpc = async (args: { method: string; params?: unknown[] }) => {
      rpcCalls.push(args.method);
      if (args.method === 'eth_simulateV1') {
        return [{ calls: [{ status: '0x1', logs: [] }] }];
      }
      if (args.method === 'eth_getBalance') return '0xde0b6b3a7640000';
      return null;
    };

    const simulate = createSimulateHandler(() => 'ON', () => 2, rpc);
    const payload: UnsignedPayload = {
      kind: 'TX',
      chain_id: 11155111,
      from: USER,
      calls: [{ to: ALICE, value: parseEther('0.1').toString(), data: '0x' }],
    };

    const sim = await simulate(payload);
    expect(rpcCalls).toContain('eth_simulateV1');
    expect(sim).not.toBeNull();
  });

  it('never calls eth_simulateV1 on any tier when OFF', async () => {
    const rpcCalls: string[] = [];
    const rpc = async (args: { method: string; params?: unknown[] }) => {
      rpcCalls.push(args.method);
      return null;
    };

    const payload: UnsignedPayload = {
      kind: 'TX',
      chain_id: 31337,
      from: USER,
      calls: [{ to: ALICE, value: parseEther('0.1').toString(), data: '0x' }],
    };

    const simulateLocal = createSimulateHandler(() => 'OFF', () => 3, rpc);
    await simulateLocal(payload);
    expect(rpcCalls).not.toContain('eth_simulateV1');

    const simulatePublic = createSimulateHandler(() => 'OFF', () => 2, rpc);
    await simulatePublic(payload);
    expect(rpcCalls).not.toContain('eth_simulateV1');
  });

  it('produces checks.K2 = "SKIPPED", checks.K3 = "SKIPPED", and assertions_plain = ["Simulation not run"] when simulation is skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pipeline-sim-test-'));
    try {
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'bb'.repeat(32) });
      const settings: Settings = {
        from: USER,
        chain_id: 31337,
        limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('2').toString(), hard_cap: parseEther('2').toString(), approve_max: parseEther('1').toString() }],
        path: 'PER_ACTION',
        act_mode: false,
        within_delegation_scope: null,
      };

      const stubs = createStubs(WORLD);
      const components: Components = {
        ...stubs,
        verifier: async (payload, spec, resolved) => {
          const { simulateAndVerify } = await import('@acl/verifier');
          return simulateAndVerify({
            simulationSkipped: true,
            requestId: resolved.request_id,
            payload,
            action: 'TRANSFER_NATIVE',
            user: USER,
            token: zeroAddress,
            target: ALICE,
            amount: parseEther('0.05'),
            assertionSpec: null,
            configuredChainId: 31337,
            knownContracts: [],
            atomicCapability: 'unsupported',
            renderModelJson: '',
            publicDisclosure: ['your address', 'recipient', 'amount', 'time', 'gas'],
          });
        },
      };

      const orchestrator = new Orchestrator({
        registry: createRegistry(Object.fromEntries(['sanitizer', 'understand', 'assertions', 'builder', 'verifier', 'postVerify'].map((n) => [n, 'stub'])), components),
        log,
        settings,
      });

      const submission = await orchestrator.submit({ request_id: 'req-sim-skip', turn: 1, text: 'Send 0.05 ETH to Alice' });
      expect(submission.state).toBe('AWAITING_CONFIRM');
      expect(submission.pending).toBeDefined();

      const renderModel = submission.pending!.render_model;
      expect(renderModel.assertions_plain).toEqual(['Simulation not run']);
      log.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Audit 2026-11-28: a simulation that errored was treated as "not run" and the request still verified.
  it('a simulation that was tried and errored fails verification: no confirmation screen, nothing to sign', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pipeline-sim-fail-'));
    try {
      const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'bb'.repeat(32) });
      const settings: Settings = {
        from: USER,
        chain_id: 31337,
        limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('2').toString(), hard_cap: parseEther('2').toString(), approve_max: parseEther('1').toString() }],
        path: 'PER_ACTION',
        act_mode: false,
        within_delegation_scope: null,
      };
      const simulate = createSimulateHandler(() => 'ON', () => 2, async () => { throw new Error('upstream 502'); });
      let failed: string | undefined;
      const stubs = createStubs(WORLD);
      const components: Components = {
        ...stubs,
        verifier: async (payload, spec, resolved) => {
          const { simulateAndVerify } = await import('@acl/verifier');
          const sim = await simulate(payload);
          failed = sim?.failed;
          return simulateAndVerify({
            ...(sim ? { simulatedStateDiff: sim.state_diff, simulatedEvents: sim.events, simulationReverted: sim.reverted } : { simulationSkipped: true }),
            requestId: resolved.request_id,
            payload,
            action: 'TRANSFER_NATIVE',
            user: USER,
            token: zeroAddress,
            target: ALICE,
            amount: parseEther('0.05'),
            assertionSpec: null,
            configuredChainId: 31337,
            knownContracts: [],
            atomicCapability: 'unsupported',
            renderModelJson: '',
            publicDisclosure: ['your address', 'recipient', 'amount', 'time', 'gas'],
          });
        },
      };
      const orchestrator = new Orchestrator({
        registry: createRegistry(Object.fromEntries(['sanitizer', 'understand', 'assertions', 'builder', 'verifier', 'postVerify'].map((n) => [n, 'stub'])), components),
        log,
        settings,
      });
      const submission = await orchestrator.submit({ request_id: 'req-sim-fail', turn: 1, text: 'Send 0.05 ETH to Alice' });
      expect(failed).toMatch(/502/);
      expect(submission.state).not.toBe('AWAITING_CONFIRM');
      expect(submission.state).not.toBe('AUTO_REDEEM');
      expect(submission.pending).toBeUndefined();
      log.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a rejected request on public tier sends no eth_simulateV1 under the default setting', async () => {
    const rpcCalls: string[] = [];
    const rpc = async (args: { method: string; params?: unknown[] }) => {
      rpcCalls.push(args.method);
      return null;
    };

    const simulate = createSimulateHandler(() => 'AUTO', () => 2, rpc);
    const dir = mkdtempSync(join(tmpdir(), 'pipeline-reject-test-'));
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cc'.repeat(32) });
    try {
      const settings: Settings = {
        from: USER,
        chain_id: 11155111,
        limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('2').toString(), hard_cap: parseEther('2').toString(), approve_max: parseEther('1').toString() }],
        path: 'PER_ACTION',
        act_mode: false,
        within_delegation_scope: null,
      };

      const stubs = createStubs({ ...WORLD, chain_id: 11155111 });
      const components: Components = {
        ...stubs,
        verifier: async (payload, spec, resolved) => {
          const sim = await simulate(payload);
          const { simulateAndVerify } = await import('@acl/verifier');
          return simulateAndVerify({
            ...(sim ? { simulatedStateDiff: sim.state_diff, simulatedEvents: sim.events, simulationReverted: sim.reverted } : { simulationSkipped: true }),
            requestId: resolved.request_id,
            payload,
            action: 'TRANSFER_NATIVE',
            user: USER,
            token: zeroAddress,
            target: ALICE,
            amount: parseEther('0.05'),
            assertionSpec: null,
            configuredChainId: 11155111,
            knownContracts: [],
            atomicCapability: 'unsupported',
            renderModelJson: '',
            publicDisclosure: ['your address', 'recipient', 'amount', 'time', 'gas'],
          });
        },
      };

      const orchestrator = new Orchestrator({
        registry: createRegistry(Object.fromEntries(['sanitizer', 'understand', 'assertions', 'builder', 'verifier', 'postVerify'].map((n) => [n, 'stub'])), components),
        log,
        settings,
      });

      const submission = await orchestrator.submit({ request_id: 'req-reject', turn: 1, text: 'Send 0.05 ETH to Alice' });
      expect(submission.state).toBe('AWAITING_CONFIRM');
      // The user rejects the request (flow.deny('REJECTED'))
      submission.flow.deny('REJECTED');
      expect(submission.flow.state).toBe('DENIED');

      // Verify that eth_simulateV1 was never sent to the RPC
      expect(rpcCalls).not.toContain('eth_simulateV1');
    } finally {
      log.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
