import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { approvalDigest, type Payload } from '../src/digest.ts';
import { EDGES, FlowError, RequestFlow, STATES, type FlowEvent, type Mode, type Verdict, type VerdictStatus } from '../src/machine.ts';

const FROM = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const ALICE = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const MALLORY = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const PAYLOAD: Payload = { kind: 'calls', chainId: 31337, from: FROM, calls: [{ to: ALICE, value: 50_000_000_000_000_000n, data: '0x' }] };
const SPEC = { mode: 'simulation-only' };
const RENDER = { action: 'TRANSFER_NATIVE', recipient: ALICE, amount: '0.05 ETH' };
const v = (status: VerdictStatus): Verdict => ({ status, rule_ids: [], reason: status });

function flow(id = 'req-1', opts = {}) {
  const log: FlowEvent[] = [];
  return { f: new RequestFlow(id, (e) => log.push(e), opts), log };
}

/** Drive a flow to VERIFIED's successor with the given mode and verdicts. */
function toVerified(mode: Mode, pre: VerdictStatus, post: VerdictStatus, id = 'req-1', opts = {}) {
  const { f, log } = flow(id, opts);
  f.sanitised();
  f.interpreted(mode);
  f.resolved();
  f.policyChecked(v(pre));
  f.prepared(PAYLOAD, SPEC);
  f.verified(RENDER, v(post));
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
    const digest = approvalDigest(PAYLOAD, SPEC, RENDER);
    f.approve({ request_id: 'req-1', digest });
    expect(f.sendToWallet(PAYLOAD, SPEC, RENDER)).toEqual(PAYLOAD);
    f.postVerified();
    expect(states(log)).toEqual(['SANITISED', 'INTERPRETED', 'RESOLVED', 'POLICY_CHECKED', 'PREPARED', 'VERIFIED', 'AWAITING_CONFIRM', 'SENT_TO_WALLET', 'POST_VERIFIED']);
    expect(log.every((e) => e.request_id === 'req-1')).toBe(true);
    expect(log).toContainEqual({ request_id: 'req-1', type: 'approved', state: 'AWAITING_CONFIRM', digest });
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

describe('approval binding (TOCTOU guard)', () => {
  const ready = () => {
    const r = toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM');
    return { ...r, digest: approvalDigest(PAYLOAD, SPEC, RENDER) };
  };

  it('no SENT_TO_WALLET without an approval', () => {
    const { f } = ready();
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(/no approval/);
    expect(f.state).toBe('AWAITING_CONFIRM');
  });

  it('refuses an approval for a different digest', () => {
    const { f } = ready();
    expect(() => f.approve({ request_id: 'req-1', digest: approvalDigest(PAYLOAD, SPEC, { ...RENDER, amount: '5 ETH' }) })).toThrow(/does not match/);
  });

  it.each([
    ['recipient', { ...PAYLOAD, calls: [{ to: MALLORY, value: 50_000_000_000_000_000n, data: '0x' as const }] }, SPEC, RENDER],
    ['assertion spec', PAYLOAD, { mode: 'none' }, RENDER],
    ['render model', PAYLOAD, SPEC, { ...RENDER, recipient: MALLORY }],
  ])('a changed %s after approval is refused and invalidates the approval', (_, p, s, r) => {
    const { f, digest } = ready();
    f.approve({ request_id: 'req-1', digest });
    expect(() => f.sendToWallet(p as Payload, s, r)).toThrow(/approval invalidated/);
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(/no approval/);
    expect(f.state).toBe('AWAITING_CONFIRM');
  });

  it('mutating the caller-held payload after prepare does not change what was verified', () => {
    const payload = structuredClone(PAYLOAD) as Extract<Payload, { kind: 'calls' }>;
    const { f } = flow();
    f.sanitised();
    f.interpreted('EXECUTE');
    f.resolved();
    f.policyChecked(v('REQUIRE_CONFIRM'));
    f.prepared(payload, SPEC);
    payload.calls[0]!.to = MALLORY;
    f.verified(RENDER, v('REQUIRE_CONFIRM'));
    f.approve({ request_id: 'req-1', digest: approvalDigest(PAYLOAD, SPEC, RENDER) });
    expect(() => f.sendToWallet(payload, SPEC, RENDER)).toThrow(/approval invalidated/);
  });

  it('an approval never crosses requests, even for an identical payload', () => {
    const a = ready();
    const b = toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'REQUIRE_CONFIRM', 'req-2');
    expect(() => b.f.approve({ request_id: 'req-1', digest: a.digest })).toThrow(/another request/);
    a.f.approve({ request_id: 'req-1', digest: a.digest });
    expect(() => b.f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(/no approval/);
  });

  it('an approval is used once', () => {
    const { f, digest } = ready();
    f.approve({ request_id: 'req-1', digest });
    f.sendToWallet(PAYLOAD, SPEC, RENDER);
    expect(() => f.sendToWallet(PAYLOAD, SPEC, RENDER)).toThrow(FlowError);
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
    expect(() => f.approve({ request_id: 'req-1', digest: approvalDigest(PAYLOAD, SPEC, RENDER) })).toThrow(FlowError);
    expect(() => f.prepared(PAYLOAD, SPEC)).toThrow(/use resume/);
    f.resume(PAYLOAD, SPEC);
    expect(f.state).toBe('PREPARED');
    f.verified(RENDER, v('REQUIRE_CONFIRM'));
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

  it('a post-verification verdict that is not signable denies the request', () => {
    expect(toVerified('EXECUTE', 'ALLOW_AUTO', 'BLOCK_VIOLATION').f.state).toBe('DENIED');
    expect(toVerified('EXECUTE', 'REQUIRE_CONFIRM', 'HALT_CLARIFY').f.state).toBe('DENIED');
  });

  it('hands the session signer the verified digest', () => {
    const { f } = toVerified('EXECUTE', 'ALLOW_AUTO', 'ALLOW_AUTO');
    expect(f.redemptionDigest()).toBe(approvalDigest(PAYLOAD, SPEC, RENDER));
    f.postVerified();
    expect(f.state).toBe('POST_VERIFIED');
  });
});

describe('property: no signing without the required gate', () => {
  const statuses = ['BLOCK_VIOLATION', 'HALT_CLARIFY', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'REQUIRE_CONFIRM', 'ALLOW_AUTO'] as const;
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
  const EVIL: Payload = { ...PAYLOAD, calls: [{ to: MALLORY, value: 1n, data: '0x' }] };
  /** A random-length start of the happy path, then random ops, so runs actually reach the signing states. */
  const run = fc
    .record({
      n: fc.integer({ min: 0, max: 8 }),
      wrong: fc.boolean(),
      evilSend: fc.boolean(),
      mode: fc.constantFrom<Mode>('EXPLAIN', 'CLARIFY', 'PREPARE', 'EXECUTE'),
      pre: fc.constantFrom(...statuses),
      evil: fc.boolean(),
      post: fc.constantFrom(...statuses),
      tail: fc.array(op, { maxLength: 12 }),
    })
    .map(({ n, wrong, evilSend, mode, pre, evil, post, tail }) => [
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
            else if (o.k === 'policyChecked') f.policyChecked(v(o.s));
            else if (o.k === 'prepared') f.prepared(o.evil ? EVIL : PAYLOAD, SPEC);
            else if (o.k === 'verified') f.verified(RENDER, v(o.s));
            else if (o.k === 'resume') f.resume(PAYLOAD, SPEC);
            else if (o.k === 'approve') f.approve({ request_id: o.wrong ? 'req-x' : 'req-1', digest: approvalDigest(PAYLOAD, SPEC, RENDER) });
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
          }
          if (e.to === 'AUTO_REDEEM') {
            for (const s of ['POLICY_CHECKED', 'VERIFIED']) {
              const last = before.findLast((x) => x.type === 'state' && x.to === s);
              expect(last?.type === 'state' ? last.detail?.status : undefined).toBe('ALLOW_AUTO');
            }
          }
        }
      }),
      { numRuns: 3000, seed: 42 },
    );
    // The property is only meaningful if the gated states were actually reached.
    for (const s of ['SENT_TO_WALLET', 'AUTO_REDEEM', 'POST_VERIFIED', 'FAILED', 'DENIED', 'BLOCKED_SECRET', 'EXPLAINED']) expect(reached).toContain(s);
  }, 30_000);
});
