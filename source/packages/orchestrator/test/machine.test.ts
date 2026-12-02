import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ADDR, PolicyVerdict, approvalDigest, fixtures, type PolicyStatus, type UnsignedPayload } from '@acl/interfaces';
import { EDGES, FlowError, RequestFlow, STATES, type FlowEvent, type Mode } from '../src/machine.ts';

const PAYLOAD = fixtures.payloadBatch();
const SPEC = fixtures.bundleT1().assertion_spec;
const RENDER = fixtures.renderT1();
const DIGEST = approvalDigest(PAYLOAD, SPEC, RENDER);
/** The T1 batch with the token transfer pointed at the attacker. */
const EVIL: UnsignedPayload = (() => {
  const p = fixtures.payloadBatch();
  if (p.kind !== 'BATCH') throw new Error('fixture');
  p.calls[1]!.data = p.calls[1]!.data.replace(ADDR.vendor.slice(2).toLowerCase(), ADDR.attacker.slice(2).toLowerCase()) as `0x${string}`;
  return p;
})();

/** A schema-valid I4 verdict for each status. */
function v(status: PolicyStatus): PolicyVerdict {
  const base = { version: 'I4.v2' as const, request_id: 'req-1', reason: status, warnings: [] };
  const by: Record<PolicyStatus, PolicyVerdict> = {
    BLOCK_VIOLATION: { ...base, status, rule_ids: ['R1'], outcomes: [{ rule_id: 'R1', status }] },
    HALT_CLARIFY: { ...base, status, rule_ids: ['R13'], outcomes: [{ rule_id: 'R13', status }], clarification_question: 'Which address?' },
    REQUIRE_EXPLICIT_TAINT_CONFIRM: { ...base, status, rule_ids: ['R3'], outcomes: [{ rule_id: 'R3', status }] },
    REQUIRE_CONFIRM: fixtures.verdictConfirm(),
    ALLOW_AUTO: fixtures.verdictAuto(),
  };
  return PolicyVerdict.parse(by[status]);
}

function flow(id = 'req-1', opts = {}) {
  const log: FlowEvent[] = [];
  return { f: new RequestFlow(id, (e) => log.push(e), opts), log };
}

const verifiedInput = (status: PolicyStatus, id = 'req-1') => ({
  bundle: { ...fixtures.bundleT1(), request_id: id },
  renderModel: { ...fixtures.renderT1(), request_id: id },
  verdict: v(status),
});

/** Drive a flow through VERIFIED with the given mode and verdicts. */
function toVerified(mode: Mode, pre: PolicyStatus, post: PolicyStatus, id = 'req-1', opts = {}) {
  const { f, log } = flow(id, opts);
  f.sanitised();
  f.interpreted(mode);
  f.resolved();
  f.policyChecked(v(pre));
  f.prepared(PAYLOAD, SPEC);
  f.verified(verifiedInput(post, id));
  return { f, log };
}

const states = (log: FlowEvent[]) => log.flatMap((e) => (e.type === 'state' ? [e.to] : []));

describe('transition table', () => {
  it('covers every state, and terminal states have no exits', () => {
    expect(Object.keys(EDGES).sort()).toEqual([...STATES].sort());
    for (const t of ['BLOCKED_SECRET', 'DENIED', 'EXPLAINED', 'POST_VERIFIED', 'FAILED'] as const) expect(EDGES[t]).toEqual([]);
  });

  it('an illegal transition throws and is logged', () => {
    const { f, log } = flow();
    expect(() => f.resolved()).toThrow(FlowError);
    expect(f.state).toBe('RECEIVED');
    expect(log).toEqual([{ request_id: 'req-1', type: 'state.refused', from: 'RECEIVED', to: 'RESOLVED', reason: 'illegal transition RECEIVED → RESOLVED' }]);
  });
});

describe('T1 per-action path', () => {
  it('runs RECEIVED → POST_VERIFIED, writing one audit event per transition', () => {
    const { f, log } = toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM');
    expect(f.state).toBe('AWAITING_CONFIRM');
    f.approve({ request_id: 'req-1', digest: DIGEST });
    expect(f.sendToWallet(PAYLOAD, SPEC, RENDER)).toEqual(PAYLOAD);
    f.postVerified();
    expect(states(log)).toEqual(['SANITISED', 'INTERPRETED', 'RESOLVED', 'POLICY_CHECKED', 'PREPARED', 'VERIFIED', 'AWAITING_CONFIRM', 'SENT_TO_WALLET', 'POST_VERIFIED']);
    expect(log.every((e) => e.request_id === 'req-1')).toBe(true);
    expect(log).toContainEqual({ request_id: 'req-1', type: 'approved', state: 'AWAITING_CONFIRM', digest: DIGEST });
  });
});

describe('BLOCKED_SECRET', () => {
  it('ends the request; the audit event holds only kind and count', () => {
    const { f, log } = flow();
    f.sanitised({ kind: 'BIP39', count: 1 });
    expect(f.state).toBe('BLOCKED_SECRET');
    expect(log.at(-1)).toEqual({ request_id: 'req-1', type: 'state', from: 'SANITISED', to: 'BLOCKED_SECRET', detail: { kind: 'BIP39', count: 1 } });
    expect(() => f.interpreted('EXECUTE')).toThrow(FlowError);
  });
});

describe('POLICY_CHECKED', () => {
  it('refuses a schema-invalid verdict (ALLOW_AUTO not produced by R9) and does not move', () => {
    const { f, log } = flow();
    f.sanitised();
    f.interpreted('EXECUTE');
    f.resolved();
    expect(() => f.policyChecked({ ...v('REQUIRE_CONFIRM'), status: 'ALLOW_AUTO' })).toThrow(/schema-invalid/);
    expect(f.state).toBe('RESOLVED');
    expect(log.at(-1)).toMatchObject({ type: 'state.refused', to: 'POLICY_CHECKED' });
  });
});

describe('VERIFIED needs real verifier output', () => {
  const prepared = () => {
    const { f, log } = flow();
    f.sanitised();
    f.interpreted('EXECUTE');
    f.resolved();
    f.policyChecked(v('REQUIRE_CONFIRM'));
    f.prepared(PAYLOAD, SPEC);
    return { f, log };
  };

  it('refuses a bundle whose K-checks failed', () => {
    const { f } = prepared();
    const bundle = { ...fixtures.bundleT1(), verified: false, checks: { ...fixtures.bundleT1().checks, K2: 'FAIL' as const } };
    expect(() => f.verified({ ...verifiedInput('REQUIRE_CONFIRM'), bundle })).toThrow(/did not pass/);
    expect(f.state).toBe('PREPARED');
  });

  it('refuses a verified bundle for a different payload than the one prepared', () => {
    const { f } = prepared();
    const bundle = { ...fixtures.bundleT1(), payload: EVIL };
    expect(() => f.verified({ ...verifiedInput('REQUIRE_CONFIRM'), bundle })).toThrow(/not the prepared payload/);
  });

  it('refuses a render model or bundle from another request', () => {
    const { f } = prepared();
    expect(() => f.verified({ ...verifiedInput('REQUIRE_CONFIRM'), renderModel: { ...RENDER, request_id: 'req-2' } })).toThrow(/another request/);
  });

  it('refuses a schema-invalid verdict (ALLOW_AUTO not produced by R9)', () => {
    const { f } = prepared();
    const forged = { ...v('REQUIRE_CONFIRM'), status: 'ALLOW_AUTO' as const };
    expect(() => f.verified({ ...verifiedInput('REQUIRE_CONFIRM'), verdict: forged })).toThrow(/schema-invalid/);
    expect(f.state).toBe('PREPARED');
  });
});

describe('approval binding (TOCTOU guard)', () => {
  const ready = () => toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM');

  it('no SENT_TO_WALLET without an approval', () => {
    const { f } = ready();
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(/no approval/);
    expect(f.state).toBe('AWAITING_CONFIRM');
  });

  it('refuses an approval for a different digest', () => {
    const { f } = ready();
    expect(() => f.approve({ request_id: 'req-1', digest: approvalDigest(EVIL, SPEC, RENDER) })).toThrow(/does not match/);
  });

  it.each([
    ['payload', EVIL, SPEC, RENDER],
    ['assertion spec', PAYLOAD, null, RENDER],
    ['render model', PAYLOAD, SPEC, { ...RENDER, warnings: ['changed'] }],
  ])('a changed %s after approval is refused and invalidates the approval', (_, p, s, r) => {
    const { f } = ready();
    f.approve({ request_id: 'req-1', digest: DIGEST });
    expect(() => f.sendToWallet(p, s, r)).toThrow(/approval invalidated/);
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(/no approval/);
    expect(f.state).toBe('AWAITING_CONFIRM');
  });

  it('mutating the caller-held payload after prepare does not change what was verified', () => {
    const payload = fixtures.payloadBatch();
    const { f } = flow();
    f.sanitised();
    f.interpreted('EXECUTE');
    f.resolved();
    f.policyChecked(v('REQUIRE_CONFIRM'));
    f.prepared(payload, SPEC);
    if (payload.kind === 'BATCH') payload.calls[1]!.to = ADDR.attacker;
    f.verified(verifiedInput('REQUIRE_CONFIRM'));
    f.approve({ request_id: 'req-1', digest: DIGEST });
    expect(() => f.sendToWallet(payload, SPEC, RENDER)).toThrow(/approval invalidated/);
  });

  it('an approval never crosses requests', () => {
    toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM').f.approve({ request_id: 'req-1', digest: DIGEST });
    const b = toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM', 'req-2');
    expect(() => b.f.approve({ request_id: 'req-1', digest: DIGEST })).toThrow(/another request/);
    expect(() => b.f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(/no approval/);
  });

  it('an approval is used once', () => {
    const { f } = ready();
    f.approve({ request_id: 'req-1', digest: DIGEST });
    f.sendToWallet(PAYLOAD, SPEC, RENDER);
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(FlowError);
  });
});

describe('words check: a correction, explain request or hedge (BUGS #41)', () => {
  const WORDS_RENDER = { ...fixtures.renderT1(), words_check: { kind: 'HEDGE' as const, words: 'maybe' } };
  const WORDS_DIGEST = approvalDigest(PAYLOAD, SPEC, WORDS_RENDER);
  const toAwaiting = () => {
    const { f, log } = flow();
    f.sanitised();
    f.interpreted('EXECUTE');
    f.resolved();
    f.policyChecked(v('REQUIRE_CONFIRM'));
    f.prepared(PAYLOAD, SPEC);
    f.verified({ ...verifiedInput('REQUIRE_CONFIRM'), renderModel: WORDS_RENDER });
    return { f, log };
  };

  it('is bound into the digest: dropping it changes what is approved', () => {
    expect(WORDS_DIGEST).not.toBe(DIGEST);
    const { f } = toAwaiting();
    expect(() => f.approve({ request_id: 'req-1', digest: DIGEST })).toThrow(/does not match/);
  });

  it('an approval without the "Yes, send it" is refused and sends nothing', () => {
    const { f, log } = toAwaiting();
    expect(() => f.approve({ request_id: 'req-1', digest: WORDS_DIGEST })).toThrow(FlowError);
    expect(() => f.approve({ request_id: 'req-1', digest: WORDS_DIGEST, words_ack: false })).toThrow(/Yes, send it/);
    expect(() => f.sendToWallet(PAYLOAD, SPEC, WORDS_RENDER)).toThrow(/no approval bound/);
    expect(log.some((e) => e.type === 'approved')).toBe(false);
  });

  it('with it, the request goes to the wallet', () => {
    const { f } = toAwaiting();
    f.approve({ request_id: 'req-1', digest: WORDS_DIGEST, words_ack: true });
    f.sendToWallet(PAYLOAD, SPEC, WORDS_RENDER);
    expect(f.state).toBe('SENT_TO_WALLET');
  });

  it('a render model without it needs no yes', () => {
    const { f } = toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM');
    f.approve({ request_id: 'req-1', digest: DIGEST });
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).not.toThrow();
  });
});

describe('modes', () => {
  it('EXPLAIN stops at EXPLAINED', () => {
    const { f } = flow();
    f.sanitised();
    f.interpreted('EXPLAIN');
    f.resolved();
    f.policyChecked(v('REQUIRE_CONFIRM'));
    expect(f.state).toBe('EXPLAINED');
    expect(() => f.prepared(PAYLOAD, SPEC)).toThrow(FlowError);
  });

  it('BLOCK goes to DENIED and HALT_CLARIFY to CLARIFYING, whatever the mode', () => {
    for (const mode of ['EXPLAIN', 'PREPARE', 'EXECUTE'] as const) {
      const a = flow();
      a.f.sanitised();
      a.f.interpreted(mode);
      a.f.resolved();
      a.f.policyChecked(v('BLOCK_VIOLATION'));
      expect(a.f.state).toBe('DENIED');
      const b = flow();
      b.f.sanitised();
      b.f.interpreted(mode);
      b.f.resolved();
      b.f.policyChecked(v('HALT_CLARIFY'));
      expect(b.f.state).toBe('CLARIFYING');
      b.f.interpreted(mode);
      expect(b.f.state).toBe('INTERPRETED');
    }
  });

  it('PREPARE stops at VERIFIED; resume re-verifies from PREPARED; the TTL ends it', () => {
    let t = 0;
    const { f, log } = toVerified('PREPARE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM', 'req-1', { now: () => t, prepareTtlMs: 1000 });
    expect(f.state).toBe('VERIFIED');
    expect(f.storedPayload()).toEqual(PAYLOAD);
    expect(() => f.approve({ request_id: 'req-1', digest: DIGEST })).toThrow(FlowError);
    expect(() => f.prepared(PAYLOAD, SPEC)).toThrow(/use resume/);
    f.resume(PAYLOAD, SPEC);
    expect(f.state).toBe('PREPARED');
    f.verified(verifiedInput('REQUIRE_CONFIRM'));
    expect(f.state).toBe('AWAITING_CONFIRM');
    expect(states(log).slice(-3)).toEqual(['PREPARED', 'VERIFIED', 'AWAITING_CONFIRM']);

    const late = toVerified('PREPARE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM', 'req-2', { now: () => t, prepareTtlMs: 1000 });
    t = 1000;
    expect(late.f.storedPayload()).toBeNull();
    expect(() => late.f.resume(PAYLOAD, SPEC)).toThrow(/TTL/);
  });
});

describe('AUTO_REDEEM (R9)', () => {
  it('only when mode is EXECUTE and both verdicts are ALLOW_AUTO', () => {
    expect(toVerified('EXECUTE', 'ALLOW_AUTO', 'ALLOW_AUTO').f.state).toBe('AUTO_REDEEM');
    expect(toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'ALLOW_AUTO').f.state).toBe('AWAITING_CONFIRM');
    expect(toVerified('EXECUTE', 'ALLOW_AUTO', 'REQUIRE_CONFIRM').f.state).toBe('AWAITING_CONFIRM');
    expect(toVerified('EXECUTE', 'ALLOW_AUTO', 'REQUIRE_EXPLICIT_TAINT_CONFIRM').f.state).toBe('AWAITING_CONFIRM');
    expect(toVerified('PREPARE', 'ALLOW_AUTO', 'ALLOW_AUTO').f.state).toBe('VERIFIED');
  });

  it('a resumed PREPARE request waits for the wallet even when both verdicts are ALLOW_AUTO', () => {
    const { f } = toVerified('PREPARE', 'ALLOW_AUTO', 'ALLOW_AUTO');
    expect(f.state).toBe('VERIFIED');
    f.resume(PAYLOAD, SPEC);
    f.verified(verifiedInput('ALLOW_AUTO'));
    expect(f.state).toBe('AWAITING_CONFIRM');
    expect(() => f.redemptionDigest()).toThrow(/not in AUTO_REDEEM/);
  });

  it('a post-verification verdict that is not signable denies the request', () => {
    expect(toVerified('EXECUTE', 'ALLOW_AUTO', 'BLOCK_VIOLATION').f.state).toBe('DENIED');
    expect(toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'HALT_CLARIFY').f.state).toBe('DENIED');
  });

  it('hands the session signer the verified digest', () => {
    const { f } = toVerified('EXECUTE', 'ALLOW_AUTO', 'ALLOW_AUTO');
    expect(f.redemptionDigest()).toBe(DIGEST);
    f.postVerified();
    expect(f.state).toBe('POST_VERIFIED');
  });
});

describe('property: no signing without the required gate', () => {
  const statuses = ['BLOCK_VIOLATION', 'HALT_CLARIFY', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'REQUIRE_CONFIRM', 'ALLOW_AUTO'] as const;
  const VERDICTS = Object.fromEntries(statuses.map((s) => [s, v(s)])) as Record<PolicyStatus, PolicyVerdict>;
  const op = fc.oneof(
    fc.record({ k: fc.constant('sanitised' as const), blocked: fc.boolean() }),
    fc.record({ k: fc.constant('interpreted' as const), mode: fc.constantFrom<Mode>('EXPLAIN', 'CLARIFY', 'PREPARE', 'EXECUTE') }),
    fc.record({ k: fc.constant('clarify' as const) }),
    fc.record({ k: fc.constant('resolved' as const) }),
    fc.record({ k: fc.constant('policyChecked' as const), s: fc.constantFrom(...statuses) }),
    fc.record({ k: fc.constant('prepared' as const), evil: fc.boolean() }),
    fc.record({ k: fc.constant('verified' as const), s: fc.constantFrom(...statuses) }),
    fc.record({ k: fc.constant('resume' as const) }),
    fc.record({ k: fc.constant('approve' as const), wrong: fc.boolean() }),
    fc.record({ k: fc.constant('send' as const), evil: fc.boolean() }),
    fc.record({ k: fc.constant('deny' as const) }),
    fc.record({ k: fc.constant('post' as const) }),
    fc.record({ k: fc.constant('fail' as const) }),
  );
  /** A random-length start of the happy path, then random ops, so runs actually reach the signing states. */
  const run = fc
    .record({
      n: fc.integer({ min: 0, max: 8 }),
      mode: fc.constantFrom<Mode>('EXPLAIN', 'CLARIFY', 'PREPARE', 'EXECUTE'),
      pre: fc.constantFrom(...statuses),
      evil: fc.boolean(),
      post: fc.constantFrom(...statuses),
      wrong: fc.boolean(),
      evilSend: fc.boolean(),
      tail: fc.array(op, { maxLength: 12 }),
    })
    .map(({ n, mode, pre, evil, post, wrong, evilSend, tail }) => [
      ...[
        { k: 'sanitised' as const, blocked: false },
        { k: 'interpreted' as const, mode },
        { k: 'resolved' as const },
        { k: 'policyChecked' as const, s: pre },
        { k: 'prepared' as const, evil },
        { k: 'verified' as const, s: post },
        { k: 'approve' as const, wrong },
        { k: 'send' as const, evil: evilSend },
      ].slice(0, n),
      ...tail,
    ]);
  const reached = new Set<string>();

  it('SENT_TO_WALLET only with the approved digest; AUTO_REDEEM only after ALLOW_AUTO verdicts', () => {
    fc.assert(
      fc.property(run, (ops) => {
        const { f, log } = flow();
        for (const o of ops) {
          try {
            if (o.k === 'sanitised') f.sanitised(o.blocked ? { kind: 'BIP39', count: 1 } : undefined);
            else if (o.k === 'interpreted') f.interpreted(o.mode);
            else if (o.k === 'clarify') f.clarify('MISSING_TOKEN');
            else if (o.k === 'resolved') f.resolved();
            else if (o.k === 'policyChecked') f.policyChecked(VERDICTS[o.s]);
            else if (o.k === 'prepared') f.prepared(o.evil ? EVIL : PAYLOAD, SPEC);
            else if (o.k === 'verified') f.verified({ ...verifiedInput('REQUIRE_CONFIRM'), verdict: VERDICTS[o.s] });
            else if (o.k === 'resume') f.resume(PAYLOAD, SPEC);
            else if (o.k === 'approve') f.approve({ request_id: o.wrong ? 'req-x' : 'req-1', digest: DIGEST });
            else if (o.k === 'send') f.sendToWallet(o.evil ? EVIL : PAYLOAD, SPEC, RENDER);
            else if (o.k === 'post') f.postVerified();
            else if (o.k === 'fail') f.fail('REVERTED');
            else f.deny('USER_REJECTED');
          } catch (e) {
            if (!(e instanceof FlowError)) throw e;
          }
        }
        for (const [i, e] of log.entries()) {
          if (e.type !== 'state') continue;
          reached.add(e.to);
          expect(EDGES[e.from]).toContain(e.to);
          const before = log.slice(0, i);
          if (e.to === 'SENT_TO_WALLET') {
            const approved = before.filter((x) => x.type === 'approved');
            expect(approved.at(-1)?.type === 'approved' && approved.at(-1)?.digest === e.detail?.digest).toBe(true);
            expect(e.detail?.digest).toBe(DIGEST);
          }
          if (e.to === 'AUTO_REDEEM') {
            for (const s of ['POLICY_CHECKED', 'VERIFIED']) {
              const last = before.findLast((x) => x.type === 'state' && x.to === s);
              expect(last?.type === 'state' ? last.detail?.status : undefined).toBe('ALLOW_AUTO');
            }
            // Never after a resume (VERIFIED → PREPARED): the user pressed Sign, so their wallet signs.
            expect(before.some((x) => x.type === 'state' && x.from === 'VERIFIED' && x.to === 'PREPARED')).toBe(false);
          }
        }
      }),
      { numRuns: 3000, seed: 42 },
    );
    // The property is only meaningful if the gated states were actually reached.
    for (const s of ['SENT_TO_WALLET', 'AUTO_REDEEM', 'POST_VERIFIED', 'FAILED', 'DENIED', 'BLOCKED_SECRET', 'EXPLAINED']) expect(reached).toContain(s);
  }, 60_000);
});
