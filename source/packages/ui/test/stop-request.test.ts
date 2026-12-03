// Stop for a running chat request (src/stop-request.ts, as server.ts runs it: runInBackground, the AUTO_REDEEM branch
// of startRequest, /api/stop, /api/continue). A step is a promise the test settles by hand, so a Stop can land at any
// point of it; `busy` stands for server.ts's one-step lock.
import { describe, expect, it, vi } from 'vitest';
import { continuable, runStep, signUnlessStopped, stopJob, type StoppableJob } from '../src/stop-request.ts';

type Sub = { state: string };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** One chat request as startRequest + runInBackground start it: the lock taken, Stop allowed, Continue wired. */
function start(lock: { busy: boolean }, sign: (s: Sub) => Promise<Sub>) {
  const job: StoppableJob & { submission?: Sub; error?: string } = { running: false, stoppable: true, restart: () => 'next-id' };
  const model = deferred<Sub>();
  lock.busy = true;
  const done = runStep(job, async () => {
    const s = await model.promise;
    return s.state === 'AUTO_REDEEM' ? signUnlessStopped(job, s, sign) : s;
  }, {
    ok: (s) => { job.submission = s; },
    fail: () => { job.error = 'internal error'; },
    release: () => { lock.busy = false; },
  });
  return { job, model, done };
}

const signed = (s: Sub) => Promise.resolve({ state: 'POST_VERIFIED' });

describe('Stop a running request', () => {
  it('stops while running, and a second Stop is refused (the route answers 409)', () => {
    const lock = { busy: false };
    const { job } = start(lock, signed);
    expect(job.running).toBe(true);
    expect(stopJob(job)).toBe(true);
    expect(job).toMatchObject({ running: false, stopped: true, stoppable: false });
    expect(stopJob(job)).toBe(false);
  });

  it('drops the late result: nothing pending, nothing to confirm, and the next request keeps the lock', async () => {
    const lock = { busy: false };
    const { job, model, done } = start(lock, signed);
    stopJob(job);
    lock.busy = false; // /api/stop frees the lock
    lock.busy = true; // the corrected request is admitted and takes it
    model.resolve({ state: 'AWAITING_CONFIRM' });
    await done;
    expect(job.submission).toBeUndefined();
    expect(job.running).toBe(false);
    expect(lock.busy).toBe(true); // the stopped step did not free the new request's lock
  });

  it('drops a late error too', async () => {
    const lock = { busy: false };
    const { job, model, done } = start(lock, signed);
    stopJob(job);
    model.reject(new Error('model timed out'));
    await done;
    expect(job.error).toBeUndefined();
  });

  it('never hands a request that reaches AUTO_REDEEM after Stop to the signer', async () => {
    const lock = { busy: false };
    const sign = vi.fn(signed);
    const { job, model, done } = start(lock, sign);
    stopJob(job);
    model.resolve({ state: 'AUTO_REDEEM' });
    await done;
    expect(sign).not.toHaveBeenCalled();
    expect(job.submission).toBeUndefined();
  });

  it('refuses Stop once [S] has started signing an automatic payment', async () => {
    const lock = { busy: false };
    const signing = deferred<Sub>();
    const sign = vi.fn(() => signing.promise);
    const { job, model, done } = start(lock, sign);
    model.resolve({ state: 'AUTO_REDEEM' });
    await vi.waitFor(() => expect(sign).toHaveBeenCalledTimes(1));
    expect(stopJob(job)).toBe(false);
    signing.resolve({ state: 'POST_VERIFIED' });
    await done;
    expect(job.submission).toEqual({ state: 'POST_VERIFIED' });
    expect(lock.busy).toBe(false);
  });

  it('a step that ends without a Stop keeps the old behaviour: result kept, lock freed, Stop refused', async () => {
    const lock = { busy: false };
    const { job, model, done } = start(lock, signed);
    model.resolve({ state: 'AWAITING_CONFIRM' });
    await done;
    expect(job.submission).toEqual({ state: 'AWAITING_CONFIRM' });
    expect(lock.busy).toBe(false);
    expect(stopJob(job)).toBe(false);
  });

  it('an exception in the result handler is still reported as a failure', async () => {
    const job: StoppableJob = { running: false, stoppable: true };
    const fail = vi.fn();
    await runStep(job, () => Promise.resolve(1), { ok: () => { throw new Error('vault write failed'); }, fail, release: () => {} });
    expect(fail).toHaveBeenCalledTimes(1);
  });
});

describe('Continue after Stop', () => {
  it('is offered once, for a stopped fresh chat request only', () => {
    const lock = { busy: false };
    const { job } = start(lock, signed);
    expect(continuable(job)).toBe(false); // still running
    stopJob(job);
    expect(continuable(job)).toBe(true);
    job.continued = true; // what /api/continue sets as it restarts the request
    expect(continuable(job)).toBe(false); // a second Continue answers 409
    expect(continuable({ running: false, stopped: true })).toBe(false); // a reply to a question, a list, a reminder: no restart
  });
});
