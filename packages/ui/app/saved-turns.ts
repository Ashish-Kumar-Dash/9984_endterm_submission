/** The parts of App's Turn this file reads (App.tsx is JSX, which the root typecheck does not compile). */
type Savable = { id: string; segments: unknown[]; events: unknown[]; view: { blocked: unknown } | null; running: boolean; error: string | null; local?: unknown };

/**
 * The conversation, kept in this browser per chain and account so a reload or a server restart does not lose it.
 * "New conversation" in Settings clears it.
 */
const MAX_TURNS = 100;
const INTERRUPTED = 'Interrupted: the page reloaded or the server restarted before this request finished.';
const key = (chainId: number, from: string) => `acl.turns.${chainId}.${from.toLowerCase()}`;

/**
 * What is safe to keep. Never the text of a message the sanitiser blocked (the chat promises it was not stored), nor of
 * one it has not checked yet. A running request's job lives in the server and is gone after a restart, so it is kept
 * as interrupted.
 */
export function toSaved<T extends Savable>(turns: readonly T[]): T[] {
  return turns.slice(-MAX_TURNS).map((t) => ({
    ...t,
    segments: t.local || (t.view && !t.view.blocked) ? t.segments : [],
    running: false,
    error: t.running ? INTERRUPTED : t.error,
  }));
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

export function saveTurns(chainId: number, from: string, turns: readonly Savable[]): void {
  try {
    if (turns.length) localStorage.setItem(key(chainId, from), JSON.stringify(toSaved(turns)));
    else localStorage.removeItem(key(chainId, from));
  } catch { /* storage blocked or full: the conversation still works, it just is not kept */ }
}
