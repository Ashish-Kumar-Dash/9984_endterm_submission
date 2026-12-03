/** The parts of App's Turn this file reads (App.tsx is JSX, which the root typecheck does not compile). */
type Savable = { id: string; segments: unknown[]; documents?: unknown[]; events: unknown[]; view: { blocked: unknown; state?: string; hash_question?: boolean; redacted?: boolean; cross_turn_secret?: boolean; retryable?: boolean } | null; running: boolean; error: string | null; local?: unknown; hashAnswer?: string; staleWallet?: boolean };

/** States a request ends in. Anything else needs its server job, which a restart loses, so it comes back as interrupted. */
const FINAL = new Set(['POST_VERIFIED', 'DENIED', 'FAILED', 'BLOCKED_SECRET', 'EXPLAINED', 'STOPPED']);

/**
 * The conversation, kept in this browser per chain and account so a reload or a server restart does not lose it.
 * "New conversation" in Settings clears it.
 */
const MAX_TURNS = 100;
export const INTERRUPTED = 'Interrupted: the page reloaded or the server restarted before this request finished.';
const key = (chainId: number, from: string) => `acl.turns.${chainId}.${from.toLowerCase()}`;

/**
 * What is safe to keep. Never the text of a message the sanitiser blocked (the chat promises it was not stored), of one
 * it redacted part of (the model saw a placeholder, but this browser still holds what was typed: a partial phrase, or
 * one piece of a key sent in parts), of one it has not checked yet, or of one holding a 32-byte value the user has not
 * said is a transaction hash (it may be a private key; the server keeps that message in memory only). When a message
 * completes a secret begun in earlier turns, the text of every turn before it goes too: the earlier pieces passed on
 * their own, and together they are the secret. A request that had not ended comes back as interrupted,
 * with nothing to act on: its server job is gone after a restart, so Sign or an answer would only fail.
 *
 * With transcripts off (the default) no typed text is kept at all, only what each request did: the audit log keeps
 * just a keyed hash of the text then, and this browser must not keep more than the log does. `keepText` is true only
 * when the user turned transcripts on.
 */
export function toSaved<T extends Savable>(turns: readonly T[], keepText = false): T[] {
  const kept = turns.slice(-MAX_TURNS);
  let lastCrossTurn = -1;
  kept.forEach((t, i) => {
    if (!t.local && t.view?.cross_turn_secret) lastCrossTurn = i;
  });
  return kept.map((t, i) => {
    if (t.local) return t;
    const keepThis =
      keepText && t.view && !t.view.blocked && !t.view.redacted && i > lastCrossTurn && !(t.view.hash_question && t.hashAnswer !== 'yes');
    // A "Stop waiting" offer is only true while this server still has the job: saved, it is interrupted again, and the
    // next load asks the server afresh (App, after loadTurns).
    const ended = !t.staleWallet && !t.running && (t.error !== null || FINAL.has(t.view?.state ?? ''));
    const { staleWallet: _stale, ...rest } = t;
    return {
      ...(rest as T),
      segments: keepThis ? t.segments : [],
      ...(keepThis ? {} : { documents: undefined, hashAnswer: undefined }),
      running: false,
      error: ended ? t.error : t.staleWallet ? INTERRUPTED : t.error ?? INTERRUPTED,
      // Retry needs this server's job too (a restart, or an earlier session, has none): never offered on a restored turn.
      view: t.view && { ...t.view, retryable: false, ...(ended ? {} : { pending: null, sign_request: null, hash_question: false }) },
    };
  });
}

export function loadTurns<T extends Savable>(chainId: number, from: string): T[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key(chainId, from)) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter((t): t is T => typeof t?.id === 'string' && Array.isArray(t.segments) && Array.isArray(t.events));
  } catch {
    return [];
  }
}

export function saveTurns(chainId: number, from: string, turns: readonly Savable[], keepText = false): void {
  try {
    if (turns.length) localStorage.setItem(key(chainId, from), JSON.stringify(toSaved(turns, keepText)));
    else localStorage.removeItem(key(chainId, from));
  } catch { /* storage blocked or full: the conversation still works, it just is not kept */ }
}
