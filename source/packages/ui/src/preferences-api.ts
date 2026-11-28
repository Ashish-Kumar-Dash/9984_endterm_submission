/**
 * The user's preferences as the UI server holds them (@acl/settings preferences.ts has the rules themselves).
 *
 * - Kept in `$ACL_PREFERENCES` or `preferences.json` next to the settings file, on this machine only.
 * - Adding one is two steps. `/compile` runs the local model once on the sentence and returns a draft in fixed plain
 *   words; nothing is enforced yet. `/accept` stores exactly that draft, by its id: the page cannot send a different
 *   rule than the one it showed. The model is never asked again; the stored rule is what the policy engine reads.
 * - Removing one loosens what the user set, so it needs `confirm: true`, which the panel sends only after asking, and it
 *   is refused while a request runs. Adding is always allowed: a new rule applies at once, including to a payment that
 *   is waiting on the confirmation screen (the orchestrator checks policy again when the user presses Sign).
 * - A file that does not validate is reported, never reset, and every request is refused until it is fixed: the
 *   blocks the user wrote are unknown, so the safe answer is to sign nothing.
 * - Without a model (`--stub`, or llama-server down) existing rules keep working; only adding a new one waits.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { UserPreference } from '@acl/interfaces';
import {
  PreferencesFile, compileGrammar, compileMessages, compileOptions, draftFrom, extractValues, plainWords, settingsPath, toEnforced,
  type Draft, type PreferenceContact, type PreferenceToken, type StoredPreference,
} from '@acl/settings';

export type Reply = { status: number; body: unknown };

export const preferencesPath = (env: Readonly<Record<string, string | undefined>> = process.env) => env.ACL_PREFERENCES || join(dirname(settingsPath(env)), 'preferences.json');

/** The model call: the messages and the output schema for this sentence. Resolves to the parsed answer. */
export type CompileModel = (req: { messages: Array<{ role: 'system' | 'user'; content: string }>; schema: z.ZodTypeAny; sensitiveTerms: readonly string[] }) => Promise<unknown>;

export interface PreferencesApiOptions {
  path: string;
  /** The active network's tokens, ETH included. */
  tokens: () => readonly PreferenceToken[];
  /** The address book as it is now. */
  contacts: () => readonly PreferenceContact[];
  isBusy: () => boolean;
  /** Absent: no model is running, so nothing new can be compiled. */
  model?: CompileModel | undefined;
  /**
   * True when the text holds a key, a seed phrase or anything shaped like part of one (the server wires
   * `holdsKeyMaterial` from @acl/sanitizer); such text never reaches the model or the file.
   */
  containsSecret: (text: string) => boolean;
  now?: () => Date;
}

type State = { kind: 'ok'; file: PreferencesFile } | { kind: 'invalid'; error: string };

const CompileBody = z.strictObject({ text: z.string().trim().min(1).max(300) });
const AcceptBody = z.strictObject({ draft_id: z.string().uuid() });
const RemoveBody = z.strictObject({ id: z.string().regex(/^[a-z0-9-]{1,24}$/), confirm: z.boolean().optional() });

const DRAFT_TTL_MS = 10 * 60_000;
const MAX_DRAFTS = 16;

export class PreferencesApi {
  private state: State;
  private snap: readonly UserPreference[] = Object.freeze([]);
  private readonly drafts = new Map<string, { draft: Draft; expires: number }>();
  private readonly opts: PreferencesApiOptions;

  constructor(opts: PreferencesApiOptions) {
    this.opts = opts;
    this.state = this.read();
    this.refresh();
  }

  private read(): State {
    try {
      if (!existsSync(this.opts.path)) return { kind: 'ok', file: { version: 'UP.v1', rules: [] } };
      return { kind: 'ok', file: PreferencesFile.parse(JSON.parse(readFileSync(this.opts.path, 'utf8'))) };
    } catch (e) {
      return { kind: 'invalid', error: e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : e instanceof Error ? e.message : String(e) };
    }
  }

  /** Recomputes what the engine enforces: the stored rules against the current network and address book. */
  private refresh(): void {
    if (this.state.kind !== 'ok') {
      this.snap = Object.freeze([]);
      return;
    }
    const tokens = this.opts.tokens();
    const contacts = this.opts.contacts();
    this.snap = Object.freeze(this.state.file.rules.flatMap((p) => {
      const e = toEnforced(p, tokens, contacts);
      return e ? [Object.freeze(e)] : [];
    }));
  }

  /** One line for the server log at start. */
  describe(): string {
    if (this.state.kind === 'invalid') return `${this.opts.path} is INVALID, requests are refused until it is fixed: ${this.state.error}`;
    return `${this.opts.path} (${this.state.file.rules.length} rule${this.state.file.rules.length === 1 ? '' : 's'})`;
  }

  /** Called before each request: refuses (423) while the file is invalid, otherwise takes the snapshot it runs with. */
  beginRequest(): Reply | null {
    if (this.state.kind === 'invalid') return { status: 423, body: { error: 'preferences_invalid' } };
    this.refresh();
    return null;
  }

  /**
   * What R18 enforces now, against the address book as it is at this moment (a contact re-pointed since the last
   * request is covered at once). Frozen. Read by the orchestrator on every policy check.
   */
  enforced(): readonly UserPreference[] {
    this.refresh();
    return this.snap;
  }

  /** False while the file is invalid: the caller must refuse to start anything. */
  usable(): boolean {
    return this.state.kind === 'ok';
  }

  /** The sentence and plain words of a stored rule, for the screen that says which preference fired. */
  describeRule(id: string): { id: string; text: string; plain: string } | null {
    if (this.state.kind !== 'ok') return null;
    const p = this.state.file.rules.find((r) => r.id === id);
    return p ? { id: p.id, text: p.text, plain: plainWords(p.rule) } : null;
  }

  private view() {
    if (this.state.kind === 'invalid') return { status: 'invalid' as const, error: this.state.error, path: this.opts.path, model_available: Boolean(this.opts.model) };
    const active = new Set(this.snap.map((p) => p.id));
    return {
      status: 'ok' as const,
      path: this.opts.path,
      model_available: Boolean(this.opts.model),
      rules: this.state.file.rules.map((p) => ({ id: p.id, text: p.text, plain: plainWords(p.rule), effect: p.rule.effect, active: active.has(p.id), added_at: p.added_at })),
    };
  }

  /** The `/api/preferences/*` routes; null for any other path. */
  async handle(path: string, body: string): Promise<Reply | null> {
    if (!path.startsWith('/api/preferences/')) return null;
    const route = path.slice('/api/preferences/'.length);
    if (route === 'get') {
      if (this.state.kind === 'invalid') this.state = this.read();
      this.refresh();
      return { status: 200, body: this.view() };
    }
    if (route === 'compile') return this.compile(body);
    if (route === 'accept') return this.accept(body);
    if (route === 'remove') return this.remove(body);
    return { status: 404, body: { error: 'not_found' } };
  }

  private parse<T>(schema: z.ZodType<T>, body: string): T | null {
    try {
      const r = schema.safeParse(JSON.parse(body));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  }

  private async compile(body: string): Promise<Reply> {
    const input = this.parse(CompileBody, body);
    if (!input) return { status: 400, body: { error: 'bad_request' } };
    if (this.state.kind !== 'ok') return { status: 409, body: { error: 'preferences_invalid' } };
    // A key or seed phrase typed here would otherwise reach the model and the file.
    if (this.opts.containsSecret(input.text)) return { status: 400, body: { error: 'secret', message: 'That looks like a private key or recovery phrase. It was not sent anywhere or saved.' } };
    if (!this.opts.model) return { status: 503, body: { error: 'no_model', message: 'Adding a preference needs the local model. Your existing preferences still apply.' } };

    const contacts = this.opts.contacts();
    const tokens = this.opts.tokens();
    const ex = extractValues(input.text, contacts);
    const options = compileOptions(ex, contacts, tokens);
    const schema = compileGrammar(options);
    let answer;
    try {
      answer = schema.parse(await this.opts.model({ messages: compileMessages(input.text, options, ex, contacts), schema, sensitiveTerms: contacts.map((c) => c.label) }));
    } catch {
      return { status: 502, body: { error: 'model_failed', message: 'The model could not read that sentence. Try again, or say it more simply.' } };
    }
    const draft = draftFrom(input.text, answer, options, ex, contacts, tokens);
    const now = Date.now();
    for (const [id, d] of this.drafts) if (d.expires < now) this.drafts.delete(id);
    while (this.drafts.size >= MAX_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!);
    const draft_id = randomUUID();
    if (draft.rules.length) this.drafts.set(draft_id, { draft, expires: now + DRAFT_TTL_MS });
    return {
      status: 200,
      body: { draft_id: draft.rules.length ? draft_id : null, text: draft.text, rules: draft.rules.map((r) => ({ plain: r.plain, effect: r.rule.effect, warnings: r.warnings })), problems: draft.problems },
    };
  }

  private accept(body: string): Reply {
    const input = this.parse(AcceptBody, body);
    if (!input) return { status: 400, body: { error: 'bad_request' } };
    if (this.state.kind !== 'ok') return { status: 409, body: { error: 'preferences_invalid' } };
    const held = this.drafts.get(input.draft_id);
    if (!held || held.expires < Date.now()) return { status: 404, body: { error: 'draft_expired', message: 'That check expired. Check the sentence again.' } };
    this.drafts.delete(input.draft_id);
    const at = (this.opts.now?.() ?? new Date()).toISOString();
    const added: StoredPreference[] = held.draft.rules.map((r) => ({ id: `p-${randomBytes(4).toString('hex')}`, text: held.draft.text, rule: r.rule, added_at: at }));
    const next = PreferencesFile.safeParse({ version: 'UP.v1', rules: [...this.state.file.rules, ...added] });
    if (!next.success) return { status: 409, body: { error: 'too_many', message: 'You have the most preferences this app keeps (64). Remove one first.' } };
    return this.write(next.data);
  }

  private remove(body: string): Reply {
    const input = this.parse(RemoveBody, body);
    if (!input) return { status: 400, body: { error: 'bad_request' } };
    if (this.state.kind !== 'ok') return { status: 409, body: { error: 'preferences_invalid' } };
    if (this.opts.isBusy()) return { status: 409, body: { error: 'busy' } };
    if (!this.state.file.rules.some((r) => r.id === input.id)) return { status: 404, body: { error: 'not_found' } };
    if (input.confirm !== true) return { status: 409, body: { error: 'confirm_remove' } };
    return this.write({ version: 'UP.v1', rules: this.state.file.rules.filter((r) => r.id !== input.id) });
  }

  private write(next: PreferencesFile): Reply {
    try {
      mkdirSync(dirname(this.opts.path), { recursive: true });
      const tmp = `${this.opts.path}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(PreferencesFile.parse(next), null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.opts.path);
    } catch {
      return { status: 500, body: { error: 'write_failed' } };
    }
    this.state = { kind: 'ok', file: next };
    // Applies at once, also to a payment already on the confirmation screen (re-checked at Sign).
    this.refresh();
    return { status: 200, body: this.view() };
  }
}
