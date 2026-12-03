import { describe, expect, it } from 'vitest';
import { describe as describeEvent, stageOf, stageStatuses, stepStageStatuses } from '../app/pipeline.ts';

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

  it('marks the step that was running when the user pressed Stop, not "explained"', () => {
    // T1.slice(0, 3) is running [2-5] (see the test above); Stop there.
    expect(stageStatuses(T1.slice(0, 3), 'STOPPED', false)).toMatchObject({ sanitise: 'done', understand: 'stopped', policy: 'idle' });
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

  it('names a model request as one, not as an RPC call', () => {
    expect(describeEvent(ev('egress', { kind: 'model', methods: ['model request'], tor: false }))).toBe('Model request');
  });
});

describe('ordered pipeline progression', () => {
  it('immediately marks sanitise done and understand active while LLM/RPC runs', () => {
    expect(stageStatuses(T1.slice(0, 2), null, true)).toMatchObject({
      sanitise: 'done',
      understand: 'active',
      policy: 'idle',
    });
  });

  it('advances active stage immediately after each completion milestone and never regresses at AWAITING_CONFIRM', () => {
    expect(stageStatuses(T1.slice(0, 5), null, true)).toMatchObject({
      understand: 'done',
      policy: 'active',
      build: 'idle',
    });

    expect(stageStatuses(T1.slice(0, 6), null, true)).toMatchObject({
      policy: 'done',
      build: 'active',
      verify: 'idle',
    });

    expect(stageStatuses(T1.slice(0, 8), null, true)).toMatchObject({
      build: 'done',
      verify: 'active',
      confirm: 'idle',
    });

    // Resume from VERIFIED -> PREPARED resets active stage back to Verify while re-verifying
    const resumed = [...T1.slice(0, 9), ev('built', { kind: 'TX' }), ev('state.transition', { from: 'VERIFIED', to: 'PREPARED' })];
    expect(stageStatuses(resumed, null, true)).toMatchObject({
      build: 'done',
      verify: 'active',
      confirm: 'idle',
    });
    // EXPLAIN mode stays in Policy while running, never enters Build
    const explainEvents = [
      ...T1.slice(0, 5),
      ev('policy.verdict', { from: 'RESOLVED', to: 'POLICY_CHECKED' }),
      ev('state.transition', { from: 'POLICY_CHECKED', to: 'EXPLAINED' }),
    ];
    expect(stageStatuses(explainEvents, 'EXPLAINED', true)).toMatchObject({
      understand: 'done',
      policy: 'active',
      build: 'idle',
    });

    // User clicks Sign at AWAITING_CONFIRM (running = true before approved event arrives): Verify stays done, Confirm is active
    expect(stageStatuses(T1, 'AWAITING_CONFIRM', true)).toMatchObject({
      verify: 'done',
      confirm: 'active',
      sign: 'idle',
    });

    // After approved / sent_to_wallet while running -> Sign is active
    const inWallet = [...T1, ev('approved'), ev('sent_to_wallet', { from: 'AWAITING_CONFIRM', to: 'SENT_TO_WALLET' })];
    expect(stageStatuses(inWallet, 'SENT_TO_WALLET', true)).toMatchObject({
      confirm: 'done',
      sign: 'active',
      chain: 'idle',
    });

    // After signed / broadcast while running -> On chain is active
    const mining = [...inWallet, ev('signed', { signer: 'MetaMask' }), ev('egress', { purpose: 'broadcast', tx_hash: '0x' + 'aa'.repeat(32) })];
    expect(stageStatuses(mining, 'SENT_TO_WALLET', true)).toMatchObject({
      sign: 'done',
      chain: 'active',
    });
  });

  it('stepStageStatuses advances strictly one stage at a time for normal and skipped turns', () => {
    const target = stageStatuses(T1, 'AWAITING_CONFIRM', false);
    const seen: string[] = [];
    let cur = stageStatuses([], null, true);
    const labelOf = (m: Record<string, string>) =>
      Object.entries(m).reverse().find(([, v]) => v !== 'idle' && v !== 'skipped')?.[0] ?? 'none';

    seen.push(labelOf(cur));
    for (let i = 0; i < 10; i++) {
      cur = stepStageStatuses(cur, target);
      seen.push(labelOf(cur));
      if (cur.confirm === 'waiting') break;
    }
    expect(seen).toEqual(['sanitise', 'understand', 'policy', 'build', 'verify', 'confirm']);
    expect(cur).toEqual(target);

    // EXPLAINED / HELP turn skips build..chain without animating them active
    const helpTarget = stageStatuses(
      [...T1.slice(0, 6), ev('state.transition', { from: 'POLICY_CHECKED', to: 'EXPLAINED' })],
      'EXPLAINED',
      false,
    );
    let helpCur = stageStatuses([], null, true);
    const helpSeen: string[] = [labelOf(helpCur)];
    for (let i = 0; i < 6; i++) {
      helpCur = stepStageStatuses(helpCur, helpTarget);
      helpSeen.push(labelOf(helpCur));
      if (helpCur.policy === 'done') break;
    }
    expect(helpSeen).toEqual(['sanitise', 'understand', 'policy']);
    expect(helpCur).toEqual(helpTarget);
  });
});
