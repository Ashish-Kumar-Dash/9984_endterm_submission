// The admission gate in front of every route that starts work (src/admission.ts, used by server.ts `withAdmission`).
import { describe, expect, it, vi } from 'vitest';
import { retryRefusal, type Submission } from '@acl/orchestrator';
import { admissionGate, type Reply } from '../src/admission.ts';

const conflict: Reply = { status: 409, body: { error: 'busy_or_wrong_state' } };
const wrongChain: Reply = { status: 503, body: { error: 'wrong_chain' } };
const ok: Reply = { status: 200, body: { ok: true } };

/** A chain check that waits until `release()`, like `onConfiguredChain` while it retries a node. */
function slowChain(answer = true) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return { onConfiguredChain: vi.fn(async () => { await gate; return answer; }), release: () => release() };
}

function rig(over: { chain?: () => Promise<boolean>; begin?: () => Reply | null } = {}) {
  const state = { busy: false };
  const onConfiguredChain = vi.fn(over.chain ?? (async () => true));
  const beginRequest = vi.fn(over.begin ?? (() => null));
  const withAdmission = admissionGate({ busy: () => state.busy, onConfiguredChain, beginRequest, conflict, wrongChain });
  return { state, onConfiguredChain, beginRequest, withAdmission };
}

describe('admissionGate', () => {
  it('runs the step and returns its reply when every check passes', async () => {
    const { withAdmission, beginRequest } = rig();
    const run = vi.fn(() => ok);
    expect(await withAdmission(run)).toBe(ok);
    expect(run).toHaveBeenCalledOnce();
    expect(beginRequest).toHaveBeenCalledOnce();
  });

  it('refuses while busy without asking the node', async () => {
    const { withAdmission, state, onConfiguredChain } = rig();
    state.busy = true;
    const run = vi.fn(() => ok);
    expect(await withAdmission(run)).toBe(conflict);
    expect(run).not.toHaveBeenCalled();
    expect(onConfiguredChain).not.toHaveBeenCalled();
  });

  it('refuses a route whose state is wrong', async () => {
    const { withAdmission } = rig();
    const run = vi.fn(() => ok);
    expect(await withAdmission(run, { stateOk: () => false })).toBe(conflict);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses on the wrong chain, and skips the check only when asked', async () => {
    const { withAdmission, onConfiguredChain } = rig({ chain: async () => false });
    const run = vi.fn(() => ok);
    expect(await withAdmission(run)).toBe(wrongChain);
    expect(run).not.toHaveBeenCalled();
    expect(await withAdmission(run, { checkChain: false })).toBe(ok);
    expect(onConfiguredChain).toHaveBeenCalledOnce();
  });

  it('returns the settings refusal and does not run the step', async () => {
    const locked: Reply = { status: 423, body: { error: 'settings_invalid' } };
    const { withAdmission } = rig({ begin: () => locked });
    const run = vi.fn(() => ok);
    expect(await withAdmission(run)).toBe(locked);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses when another request was admitted while the chain check waited', async () => {
    const chain = slowChain();
    const { withAdmission, state } = rig({ chain: chain.onConfiguredChain });
    const run = vi.fn(() => ok);
    const pending = withAdmission(run);
    state.busy = true; // admitted elsewhere in the meantime
    chain.release();
    expect(await pending).toBe(conflict);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses when the route's state moved on while the chain check waited", async () => {
    const chain = slowChain();
    const { withAdmission } = rig({ chain: chain.onConfiguredChain });
    let open = true;
    const run = vi.fn(() => ok);
    const pending = withAdmission(run, { stateOk: () => open });
    open = false; // e.g. the question was answered, or the queue was stopped
    chain.release();
    expect(await pending).toBe(conflict);
    expect(run).not.toHaveBeenCalled();
  });

  // The /api/queue-next shape: state moves only inside the admitted step, which also sets busy (runInBackground).
  it('admits exactly one of two identical requests sent during a slow chain check', async () => {
    const chain = slowChain();
    const { withAdmission, state } = rig({ chain: chain.onConfiguredChain });
    const queue = { current: 0, started: 0 };
    const next = () =>
      withAdmission(
        () => {
          queue.current += 1;
          queue.started += 1;
          state.busy = true;
          return ok;
        },
        { stateOk: () => queue.current === 0 },
      );
    const a = next();
    const b = next();
    chain.release();
    const replies = await Promise.all([a, b]);
    expect(replies.filter((r) => r === ok)).toHaveLength(1);
    expect(replies.filter((r) => r === conflict)).toHaveLength(1);
    expect(queue).toEqual({ current: 1, started: 1 });
  });

  // The /api/retry shape: the orchestrator marks the original retried inside the admitted step (Orchestrator.retry).
  it('starts one retry for two clicks, and none after it, even once the first has finished', async () => {
    const chain = slowChain();
    const { withAdmission, state } = rig({ chain: chain.onConfiguredChain });
    const failed = { flow: { state: 'FAILED', reason: 'WALLET_ERROR' }, resolved: { mode: 'EXECUTE' } } as unknown as Submission;
    let started = 0;
    const retry = () =>
      withAdmission(
        () => {
          failed.retried = true;
          started += 1;
          state.busy = true;
          return ok;
        },
        { stateOk: () => retryRefusal(failed) === null },
      );
    const a = retry();
    const b = retry();
    chain.release();
    expect((await Promise.all([a, b])).filter((r) => r === ok)).toHaveLength(1);
    state.busy = false;
    expect(await retry()).toBe(conflict);
    expect(started).toBe(1);
  });

  it('leaves state untouched when a request is refused', async () => {
    const { withAdmission } = rig({ chain: async () => false });
    const queue = { current: 0, stopped: false };
    const reply = await withAdmission(() => {
      queue.stopped = true;
      queue.current = 1;
      return ok;
    });
    expect(reply).toBe(wrongChain);
    expect(queue).toEqual({ current: 0, stopped: false });
  });
});
