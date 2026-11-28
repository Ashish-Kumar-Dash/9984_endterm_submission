import { describe, expect, it } from 'vitest';
import { describe as describeEvent, stageOf, stageStatuses } from '../app/pipeline.ts';

const ev = (event: string, data: Record<string, unknown> = {}) => ({ event, data });

// The event sequence the orchestrator writes for T1 (runOrchestratedDemo.ts output), up to the confirmation screen.
const T1 = [
  ev('request.received'),
  ev('sanitised', { from: 'RECEIVED', to: 'SANITISED' }),
  ev('intent.proposed', { action: 'TRANSFER_NATIVE', mode: 'EXECUTE' }),
  ev('state.transition', { from: 'SANITISED', to: 'INTERPRETED' }),
  ev('resolved', { from: 'INTERPRETED', to: 'RESOLVED' }),
  ev('policy.verdict', { from: 'RESOLVED', to: 'POLICY_CHECKED' }),
  ev('built', { kind: 'TX' }),
  ev('state.transition', { from: 'POLICY_CHECKED', to: 'PREPARED' }),
  ev('verified', { from: 'PREPARED', to: 'VERIFIED' }),
  ev('state.transition', { from: 'VERIFIED', to: 'AWAITING_CONFIRM' }),
];

describe('trace stages', () => {
  it('waits on the approval once the bundle is verified', () => {
    const s = stageStatuses(T1, 'AWAITING_CONFIRM', false);
    expect(s).toMatchObject({ sanitise: 'done', policy: 'done', verify: 'done', confirm: 'waiting', sign: 'idle', chain: 'idle' });
  });

  it('shows the action the resolver settled on, not only the planner guess', () => {
    expect(describeEvent(ev('intent.proposed', { action: 'TRANSFER_ERC20', resolved_action: 'TRANSFER_NATIVE', mode: 'EXECUTE' }))).toBe('Intent: TRANSFER_NATIVE, mode EXECUTE');
  });

  it('marks the running stage active', () => {
    expect(stageStatuses(T1.slice(0, 3), null, true)).toMatchObject({ sanitise: 'done', understand: 'active', policy: 'idle' });
  });

  it('puts a stop on the step that was running', () => {
    expect(stageOf(ev('state.transition', { from: 'PREPARED', to: 'DENIED', detail: { reason: 'VERIFIER_FAILED' } }))).toBe('verify');
    expect(stageOf(ev('state.transition', { from: 'AWAITING_CONFIRM', to: 'DENIED', detail: { reason: 'USER_REJECTED' } }))).toBe('confirm');
    expect(stageOf(ev('state.transition', { from: 'SENT_TO_WALLET', to: 'FAILED', detail: { reason: 'REJECTED' } }))).toBe('sign');
    expect(stageOf(ev('state.transition', { from: 'SENT_TO_WALLET', to: 'FAILED', detail: { reason: 'K6_MISMATCH' } }))).toBe('chain');
    const denied = [...T1, ev('state.transition', { from: 'AWAITING_CONFIRM', to: 'DENIED' })];
    expect(stageStatuses(denied, 'DENIED', false)).toMatchObject({ verify: 'done', confirm: 'stopped', sign: 'idle' });
  });

  it('stops at sanitise for a blocked secret', () => {
    const blocked = [ev('request.received'), ev('secret.blocked', { from: 'SANITISED', to: 'BLOCKED_SECRET' })];
    expect(stageStatuses(blocked, 'BLOCKED_SECRET', false)).toMatchObject({ sanitise: 'stopped', understand: 'idle' });
  });

  it('asks for input where the planner gave up', () => {
    const clarify = [...T1.slice(0, 4), ev('clarify.asked', { from: 'INTERPRETED', to: 'CLARIFYING' })];
    expect(stageStatuses(clarify, 'CLARIFYING', false)).toMatchObject({ sanitise: 'done', understand: 'waiting', policy: 'idle' });
  });

  it('marks the stages a help answer never needs as skipped, and network reads move no stage', () => {
    const help = [...T1.slice(0, 6), ev('egress', { methods: ['eth_call'], dest: 'x' }), ev('state.transition', { from: 'POLICY_CHECKED', to: 'EXPLAINED' })];
    expect(stageStatuses(help, 'EXPLAINED', false)).toMatchObject({ policy: 'done', build: 'skipped', confirm: 'skipped', sign: 'skipped', chain: 'skipped' });
    const prepared = [...T1.slice(0, 9), ev('egress', { methods: ['eth_getBalance'] })];
    expect(stageStatuses(prepared, 'VERIFIED', false)).toMatchObject({ verify: 'done', confirm: 'idle', sign: 'idle' });
    expect(describeEvent(ev('egress', { methods: ['eth_call'] }))).toBe('RPC eth_call');
    expect(describeEvent(ev('egress', {}))).not.toContain('undefined');
  });
});

describe('event lines', () => {
  it('names an RPC read by its methods, not as a broadcast of an undefined hash', () => {
    expect(describeEvent(ev('egress', { kind: 'request', methods: ['eth_getBalance', 'eth_call'], tor: false }))).toBe('RPC eth_getBalance, eth_call');
    expect(describeEvent(ev('egress', { kind: 'request', methods: ['eth_call'], tor: true }))).toBe('RPC eth_call via Tor');
    expect(describeEvent(ev('egress', { purpose: 'broadcast', tx_hash: '0x' + 'ab'.repeat(32) }))).toBe('Broadcast 0xabababab…abab');
  });
});
