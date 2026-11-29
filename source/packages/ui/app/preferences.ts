/**
 * The user's preferences, as the page sees them. The page never decides anything here: the server compiles a sentence
 * with the local model, shows the result back in fixed plain words, stores it only when the user accepts, and the
 * policy engine enforces the stored rule on every transaction (R18; src/preferences-api.ts). This file is the client.
 */

export interface PreferenceItem {
  id: string;
  /** The sentence the user wrote. */
  text: string;
  /** What the rule does, in fixed words written by the server. */
  plain: string;
  effect: 'BLOCK' | 'CONFIRM_TWICE';
  /** False when the rule names a token this network does not have. */
  active: boolean;
  added_at: string;
}

export type PreferencesView =
  | { status: 'ok'; path: string; model_available: boolean; rules: PreferenceItem[] }
  | { status: 'invalid'; path: string; error: string; model_available: boolean };

export interface CompiledDraft {
  /** Null when nothing usable came out; then `problems` says why. */
  draft_id: string | null;
  text: string;
  rules: Array<{ plain: string; effect: 'BLOCK' | 'CONFIRM_TWICE'; warnings: string[] }>;
  problems: string[];
}

/** A preference that fired on a request, as the chat and the Sign screen show it. */
export interface FiredPreference {
  id: string;
  text: string;
  plain: string;
  effect: 'BLOCK' | 'CONFIRM_TWICE';
}

type Reply<T> = { ok: true; body: T } | { ok: false; status: number; error: string; message: string | null };

async function call<T>(token: string, route: string, body: unknown, timeoutMs = 15_000): Promise<Reply<T>> {
  const res = await fetch(`/api/preferences/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ef-token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return { ok: true, body: json as T };
  return { ok: false, status: res.status, error: typeof json.error === 'string' ? json.error : 'error', message: typeof json.message === 'string' ? json.message : null };
}

export const preferencesApi = (token: string) => ({
  get: () => call<PreferencesView>(token, 'get', {}),
  /** The model runs on this computer's CPU or GPU; a 4B model can take a while on a laptop. */
  compile: (text: string) => call<CompiledDraft>(token, 'compile', { text }, 180_000),
  accept: (draft_id: string) => call<PreferencesView>(token, 'accept', { draft_id }),
  remove: (id: string) => call<PreferencesView>(token, 'remove', { id, confirm: true }),
});

/** Sentences an earlier version of this page kept in this browser only, never enforced by the server. */
const LEGACY_KEY = 'acl.preferences';
export function legacyPreferences(): string {
  try { return localStorage.getItem(LEGACY_KEY)?.trim() ?? ''; } catch { return ''; }
}
export function forgetLegacyPreferences(): void {
  try { localStorage.removeItem(LEGACY_KEY); } catch { /* storage blocked */ }
}
