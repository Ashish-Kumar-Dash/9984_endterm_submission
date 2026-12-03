import { describe, expect, it } from 'vitest';
import { INVARIANTS } from '@acl/interfaces';
import { diagnose, stagesOf, type DevMeta, type DevTrace } from '../app/dev/diagnose.ts';

const meta: DevMeta = {
  invariants: INVARIANTS as unknown as DevMeta['invariants'],
  resolver_flag_severity: { CONFLICTING_VALUES: 'CLARIFY' },
  reader_rule_severity: { P5_VENDOR_MISMATCH: 'BLOCK' },
};

const state = (i: number, from: string, to: string, detail?: object) => ({ i, t_ms: i, stage: 'state', data: { type: 'state', from, to, ...(detail ? { detail } : {}) } });

/** The Morgan invoice run, as the server recorded it (trimmed). */
const trace: DevTrace = {
  request_id: 'r1',
  kind: 'submit',
  started_at: '2026-11-16T00:00:00.000Z',
  steps: [
    { i: 0, t_ms: 0, stage: 'run', data: { kind: 'submit' } },
    { i: 1, t_ms: 5, stage: 'sanitiser', data: { intake: { text: 'pay using this invoice', handles: [{ id: '$doc_1', kind: 'DOC' }], flags: [] }, quarantine: [], component: 'real' } },
    state(2, 'RECEIVED', 'SANITISED'),
    { i: 3, t_ms: 900, stage: 'model', data: { channel: 'AI1_PLANNER', ms: 880, raw_output: '{}', messages: [] } },
    { i: 4, t_ms: 901, stage: 'planner', data: { intent: { mode: 'EXECUTE', action: 'TRANSFER_ERC20', slots: { asset: { kind: 'doc_role', value: '$doc_1.TOKEN' } }, ambiguity_flags: [] } } },
    { i: 5, t_ms: 910, stage: 'resolver', data: { resolved: {} } },
    { i: 6, t_ms: 911, stage: 'access_layer.final', data: { status: 'HALT_CLARIFY', action: 'TRANSFER_ERC20', slots: { asset: { symbol: 'ETH', decimals: 18, provenance: 'UNTRUSTED_EXTERNAL' } }, resolver_flags: ['CONFLICTING_VALUES'], fired_reader_rules: [] } },
    state(7, 'SANITISED', 'INTERPRETED', { mode: 'EXECUTE' }),
    state(8, 'INTERPRETED', 'RESOLVED'),
    { i: 9, t_ms: 920, stage: 'policy.input', data: { at: 'before build (assumes the verifier will pass)', policy_input: { action: 'TRANSFER_ERC20', ambiguity_flags: ['RESOLVER_HALT'], conflict_flags: ['CONFLICTING_VALUES'], recipient: { value: '0x1' }, amount: { value: '1' }, token: { address: 'ETH' }, spender: null, reader_rules_fired: [] } } },
    { i: 10, t_ms: 921, stage: 'policy.verdict', data: { at: 'before build', verdict: { status: 'HALT_CLARIFY', rule_ids: ['R3', 'R4', 'R8'], outcomes: [{ rule_id: 'R3', status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM' }, { rule_id: 'R8', status: 'HALT_CLARIFY' }], reason: 'R8 Ambiguity and conflict', warnings: [], clarification_question: 'Some details are missing or conflicting. Please provide them.' } } },
    state(11, 'RESOLVED', 'POLICY_CHECKED', { status: 'HALT_CLARIFY' }),
    state(12, 'POLICY_CHECKED', 'CLARIFYING', { reason: 'POLICY' }),
  ],
  origins: [{ kind: 'resolver_flag', name: 'CONFLICTING_VALUES', where: 'packages/wallet-access-layer/src/resolver.ts:629', line: 629, code: "resolverFlags.add('CONFLICTING_VALUES');", comment: 'Check action vs asset conflict', during_step: 5 }],
  errors: [],
};

describe('dev page diagnosis', () => {
  it('names the stage, the deciding rule, the flag behind it and the line that raised it', () => {
    const d = diagnose(trace, meta, null);
    expect(d.outcome).toBe('clarify');
    expect(d.headline).toBe('Halted for clarification at Policy [6]');
    expect(d.question).toBe('Some details are missing or conflicting. Please provide them.');
    const r8 = d.causes.find((c) => c.title.startsWith('R8'))!;
    expect(r8.reads).toEqual(expect.arrayContaining([['conflict_flags', '["CONFLICTING_VALUES"]']]));
    const flag = r8.flags!.find((f) => f.name === 'CONFLICTING_VALUES')!;
    expect(flag.severity).toBe('CLARIFY');
    expect(flag.origins[0]!.where).toBe('packages/wallet-access-layer/src/resolver.ts:629');
    // A transfer has no spender: it must not be reported as missing.
    expect(r8.body).toBeUndefined();
    expect(d.hints.join(' ')).toMatch(/planner chose TRANSFER_ERC20, but the asset resolved to native ETH/);
  });

  it('puts every step in its stage and marks where it stopped', () => {
    const s = Object.fromEntries(stagesOf(trace, null).map((v) => [v.id, v]));
    expect(s.sanitiser!.status).toBe('ok');
    expect(s.planner!.steps.map((x) => x.stage)).toEqual(['model', 'planner']);
    expect(s.resolver!.status).toBe('warn');
    expect(s.resolver!.origins.map((o) => o.name)).toEqual(['CONFLICTING_VALUES']);
    expect(s.policy!.status).toBe('stopped');
    expect(s.policy!.states.map((x) => x.to)).toEqual(['POLICY_CHECKED', 'CLARIFYING']);
    expect(s.build!.status).toBe('not_reached');
  });

  it('reports an internal error with its stack', () => {
    const d = diagnose({ ...trace, errors: [{ at: 'submit', name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (a.ts:1:1)', t_ms: 3 }] }, meta, null);
    expect(d.outcome).toBe('error');
    expect(d.causes[0]!.title).toBe('Internal error during submit: TypeError');
    expect(d.causes[0]!.stack).toContain('a.ts:1:1');
  });
});
