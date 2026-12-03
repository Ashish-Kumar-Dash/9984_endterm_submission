/**
 * Stop for a chat request still being worked out (the square button, or Esc), used by server.ts. The step cannot be cut
 * off part-way: it finishes in the background and what it returns is dropped. Stop frees the one-step lock at once, so
 * the corrected request starts straight away, and a stopped request never reaches [S].
 */
export interface StoppableJob {
  running: boolean;
  /** Stop is allowed now: set when a chat request starts, cleared once [S] starts signing or the step ends. */
  stoppable?: boolean;
  /** The user pressed Stop. */
  stopped?: boolean;
  /** Runs the request again from the start (Continue). Only on a fresh chat request. */
  restart?: () => string;
  continued?: boolean;
}

/**
 * Runs one step. `ok` or `fail` gets its outcome and `release` frees the lock, unless the user stopped it: Stop already
 * freed the lock, and another request may hold it by the time this step ends.
 */
export function runStep<T>(
  job: StoppableJob,
  step: () => Promise<T>,
  on: { ok: (v: T) => void; fail: (e: unknown) => void; release: () => void },
): Promise<void> {
  job.running = true;
  return step()
    // `.catch` after `.then`: it also gets an exception from `ok`, as server.ts always had it.
    .then((v) => { if (!job.stopped) on.ok(v); })
    .catch((e: unknown) => { if (!job.stopped) on.fail(e); })
    .finally(() => {
      job.stoppable = false;
      if (job.stopped) return;
      job.running = false;
      on.release();
    });
}

/** Stop. False when there is nothing left to stop (finished, or [S] already signing): the route answers 409. */
export function stopJob(job: StoppableJob): boolean {
  if (!job.running || !job.stoppable) return false;
  job.stopped = true;
  job.stoppable = false;
  job.running = false;
  return true;
}

/**
 * R9 allowed an automatic payment: [S] signs it with the session key, unless the user stopped the request. Checked and
 * closed in the same tick, so a Stop either lands before this (nothing is signed) or is refused after it.
 */
export function signUnlessStopped<S>(job: StoppableJob, s: S, sign: (s: S) => Promise<S>): S | Promise<S> {
  if (job.stopped) return s;
  job.stoppable = false;
  return sign(s);
}

/** Continue is offered, and allowed, once per stopped fresh chat request. */
export function continuable(job: StoppableJob): boolean {
  return Boolean(job.stopped && job.restart && !job.continued);
}
