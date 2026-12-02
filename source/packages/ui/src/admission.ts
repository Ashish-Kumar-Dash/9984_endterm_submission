// The one admission gate in front of every route that starts work (server.ts `withAdmission`).

export type Reply = { status: number; body: unknown };

export interface AdmissionDeps {
  /** A step is running, or the server is switching networks. */
  busy: () => boolean;
  /** Whether the node serves the configured chain. May wait seconds while it retries a node. */
  onConfiguredChain: () => Promise<boolean>;
  /** Settings and preferences snapshot for the request; a Reply when either cannot be read. */
  beginRequest: () => Reply | null;
  conflict: Reply;
  wrongChain: Reply;
}

export interface AdmissionOptions {
  checkChain?: boolean;
  /** The route's own precondition (the request is in the right state). Read again after the chain check. */
  stateOk?: () => boolean;
}

/**
 * Builds `withAdmission(run, opts)`. `run` is called only once every check has passed, and the checks after the chain
 * check run in the same tick as `run`: a route that changes state inside `run` (and sets `busy` there, as
 * `runInBackground` does) cannot be admitted twice, and a refused request has changed nothing.
 */
export function admissionGate(deps: AdmissionDeps) {
  return async function withAdmission<T = Reply>(run: () => T | Promise<T>, opts: AdmissionOptions = {}): Promise<Reply | T> {
    const admissible = () => !deps.busy() && (opts.stateOk?.() ?? true);
    if (!admissible()) return deps.conflict;
    if (opts.checkChain !== false && !(await deps.onConfiguredChain())) return deps.wrongChain;
    // The chain check can wait on a node retry. Another request may have been admitted, or this one's state moved on.
    if (!admissible()) return deps.conflict;
    const refused = deps.beginRequest();
    if (refused) return refused;
    return run();
  };
}
