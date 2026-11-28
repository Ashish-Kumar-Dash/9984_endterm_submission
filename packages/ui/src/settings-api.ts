/**
 * The user's settings as the UI server holds them (docs/user-settings.md): signing preset, per-token limits, privacy.
 *
 * - Loaded once at start from `$ACL_SETTINGS` or `~/.acl/settings.json`. A missing file gives the safe defaults, unsaved
 *   until the user saves from the Settings panel. A file that does not validate is reported, never reset: every request
 *   is refused until the user fixes it by hand or resets it from the panel (the bad file is kept next to the new one).
 * - The only writers are `save` and `reset` here, reached only through `/api/settings/*` behind the launch-token check.
 *   The orchestrator gets a read-only view (`liveSettings`), so neither the model nor a pipeline step can change a
 *   setting.
 * - A saved change applies from the next request: `beginRequest` takes a snapshot, and the view serves it until the next
 *   one. The snapshot also recomputes `daily_remaining` from what was sent today.
 * - Lowering a limit always saves. Raising one (or setting a limit for a token that had none) is refused until the
 *   request says `confirm_raise`, which the panel sends only after showing the old and new values.
 * - Options that cannot work yet are refused even when posted directly (`NOT_AVAILABLE`). A value already in the file
 *   (set with `pnpm settings`) is kept as it is, so saving limits does not silently change the preset.
 * - The automatic presets (CONFIRM_ABOVE_LIMIT, SESSION_AUTO) are offered only while a session delegation is live
 *   (`delegation`, docs/session-permissions.md). Without one, a saved automatic preset stays in the file but acts as
 *   CONFIRM_ALL, and the panel says why: it fails closed and never rewrites the user's file.
 */
import { renameSync } from 'node:fs';
import { formatUnits } from 'viem';
import { z } from 'zod';
import type { Settings } from '@acl/orchestrator';
import {
  DEFAULT_PRIVACY, PERMISSION_PRESETS, PRE_SIGN_SIMULATION, Privacy, TRAFFIC_JITTER, UserSettings, WALLET_ROUTE, loadSettings, policySettings, saveSettings, toBaseUnits,
  type PermissionPreset, type PreSignSimulation, type TokenChoice, type TokenLimitSetting, type TrafficJitter, type WalletRoute,
} from '@acl/settings';

export type Reply = { status: number; body: unknown };

const NO_DELEGATION = 'Automatic signing needs a live session permission. Grant one in the chat, for example "let the session spend up to 20 USDC a day for 30 days".';
const TOR_FOR_ACCOUNT_PROOFS = 'Tor stays enabled in Settings while Tier 2 + account proofs is active. Switch the header layer to Tier 2 or Tier 1 to send directly.';

/** Options shown in the panel but not offered, with the reason. The API refuses a change to any of them. */
export const NOT_AVAILABLE = {
  permission: { CONFIRM_ABOVE_LIMIT: NO_DELEGATION, SESSION_AUTO: NO_DELEGATION } as Partial<Record<PermissionPreset, string>>,
  model: { REMOTE_WITH_PREVIEW: 'The app only runs the model on this computer; there is no remote provider with a preview step yet.' } as Partial<Record<Privacy['model'], string>>,
  broadcast: {} as Partial<Record<Privacy['broadcast'], string>>,
};

/** Why `daily_remaining` may be higher than the user expects. Shown in the panel. */
export const SPENT_TODAY_NOTE = 'Counted from what this account sent or approved in the last 24 hours with this app (pending included, failed not), from the encrypted history on this computer. It survives restarts; sends made outside this app are not counted.';

type State = { kind: 'ok'; settings: UserSettings; saved: boolean } | { kind: 'invalid'; error: string };

/** What the orchestrator reads per request. Frozen, so a holder of the view cannot change it. */
interface Snapshot {
  path: Settings['path'];
  act_mode: boolean;
  limits: Settings['limits'];
  privacy: NonNullable<Settings['privacy']>;
}

/** Fails closed: no limits (R4 halts every amount), confirm everything, nothing kept. Used only while the file is invalid. */
const CLOSED: Snapshot = Object.freeze({ path: 'PER_ACTION', act_mode: false, limits: Object.freeze([]), privacy: Object.freeze({ transcripts: 'OFF', broadcast: 'DIRECT' }) });

export interface SettingsApiOptions {
  /** The settings file (`settingsPath()` in @acl/settings). */
  path: string;
  /** The active network's tokens (`tokenChoices(network)`); the panel shows limits for these. */
  tokens: readonly TokenChoice[];
  /** True while a request runs; settings are not changed under it. */
  isBusy: () => boolean;
  /** Spent today per token in base units, keyed `'eth'` or lower-cased address (`spentToday(log)`). */
  spentToday?: () => ReadonlyMap<string, bigint>;
  /** Called after every successful write, so the server can apply what the view cannot (the audit log's options). */
  onSaved?: (next: UserSettings) => void;
  /**
   * Whether a session delegation is live for the connected account (granted, not revoked, not expired, the session
   * key open). Absent: never, so the automatic presets stay unavailable.
   */
  delegation?: () => { live: boolean; reason: string | null };
  /** Active when the chosen layer (such as Tier 2 + account proofs) requires Tor without overwriting the saved choice for other layers. */
  torRequired?: () => { required: boolean; reason: string | null };
}

/** The safe defaults: confirm everything, the suggested limits per token, local model, direct broadcast, no transcripts. */
export function defaultSettings(tokens: readonly TokenChoice[]): UserSettings {
  return UserSettings.parse({
    version: 'US.v1',
    permission: 'CONFIRM_ALL',
    limits: tokens.map((t): TokenLimitSetting => {
      const per = toBaseUnits(t.default_per_tx, t.decimals)!.toString();
      const daily = toBaseUnits(t.default_daily, t.decimals)!.toString();
      return { token: t.token, symbol: t.symbol, decimals: t.decimals, per_tx: per, daily, hard_cap: daily, approve_max: per };
    }),
    privacy: DEFAULT_PRIVACY,
    preSignSimulation: 'AUTO',
    trafficJitter: 'OFF',
  });
}

function describe(e: unknown): string {
  if (e instanceof z.ZodError) return e.issues.map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`).join('; ');
  if (e instanceof SyntaxError) return `not valid JSON (${e.message})`;
  return e instanceof Error ? e.message : String(e);
}

const SaveBody = z.strictObject({
  permission: z.enum(PERMISSION_PRESETS),
  /** Whole units as typed ("100", "0.25"); stored in base units. Tokens not listed keep what the file has. */
  limits: z.array(z.strictObject({ token: z.string().min(1).max(64), per_tx: z.string().max(40), daily: z.string().max(40) })).max(32),
  privacy: Privacy,
  preSignSimulation: z.enum(PRE_SIGN_SIMULATION).optional(),
  trafficJitter: z.enum(TRAFFIC_JITTER).optional(),
  walletRoute: z.enum(WALLET_ROUTE).optional(),
  confirm_raise: z.boolean().optional(),
});

const LIMIT_FIELDS = ['per_tx', 'daily', 'hard_cap', 'approve_max'] as const;

export class SettingsApi {
  private state: State;
  private snap: Snapshot = CLOSED;
  private readonly opts: SettingsApiOptions;

  constructor(opts: SettingsApiOptions) {
    this.opts = opts;
    this.state = this.read();
    // Nothing sent yet, and the caller's log may not exist yet; `beginRequest` reads spentToday before every request.
    // Nor does the caller know the account yet, so this first snapshot has no live delegation (confirm everything).
    this.refresh(new Map());
    this.started = true;
  }

  private read(): State {
    try {
      const s = loadSettings(this.opts.path);
      return s ? { kind: 'ok', settings: s, saved: true } : { kind: 'ok', settings: defaultSettings(this.opts.tokens), saved: false };
    } catch (e) {
      return { kind: 'invalid', error: describe(e) };
    }
  }

  private spent(): ReadonlyMap<string, bigint> {
    return this.opts.spentToday?.() ?? new Map();
  }

  private refresh(spent: ReadonlyMap<string, bigint> = this.spent()): void {
    if (this.state.kind !== 'ok') {
      this.snap = CLOSED;
      return;
    }
    const s = this.state.settings;
    // An automatic preset with no live delegation runs as CONFIRM_ALL: nothing goes to the session path.
    const effective = s.permission !== 'CONFIRM_ALL' && !this.delegationLive() ? { ...s, permission: 'CONFIRM_ALL' as const } : s;
    const p = policySettings(effective, (token) => spent.get(token.toLowerCase()) ?? 0n);
    const tor = this.torEnforcement();
    const broadcast = tor.required ? 'TOR' : s.privacy.broadcast;
    this.snap = Object.freeze({
      path: p.path,
      act_mode: p.act_mode,
      limits: Object.freeze(p.limits.map((l) => Object.freeze({ ...l }))),
      privacy: Object.freeze({ transcripts: s.privacy.transcripts, broadcast }),
    });
  }

  /** Set once the constructor is done: the first snapshot is taken before the caller can answer `delegation`. */
  private started = false;

  /** Fails closed: not live while starting, or when the caller cannot answer. */
  private delegationLive(): boolean {
    if (!this.started) return false;
    try {
      return this.opts.delegation?.().live === true;
    } catch {
      return false;
    }
  }

  private torEnforcement(): { required: boolean; reason: string | null } {
    if (!this.started) return { required: false, reason: null };
    try {
      const res = this.opts.torRequired?.();
      return res?.required ? { required: true, reason: res.reason } : { required: false, reason: null };
    } catch {
      return { required: false, reason: null };
    }
  }

  /** Recomputes the read-only request snapshot after an external layer change toggles runtime Tor enforcement. */
  syncEffective(): void {
    this.refresh();
  }

  /** NOT_AVAILABLE, with the automatic presets offered while a delegation is live. */
  private notAvailable() {
    let d: { live: boolean; reason: string | null } = { live: false, reason: null };
    if (this.started) {
      try {
        d = this.opts.delegation?.() ?? d;
      } catch {
        // fails closed, as delegationLive
      }
    }
    const reason = d.reason ?? NO_DELEGATION;
    const tor = this.torEnforcement();
    return {
      ...NOT_AVAILABLE,
      permission: d.live ? {} : { CONFIRM_ABOVE_LIMIT: reason, SESSION_AUTO: reason },
      broadcast: tor.required ? { DIRECT: tor.reason ?? TOR_FOR_ACCOUNT_PROOFS } : {},
    } as typeof NOT_AVAILABLE;
  }

  /** The saved settings, or null while the file is invalid. */
  current(): UserSettings | null {
    return this.state.kind === 'ok' ? this.state.settings : null;
  }

  /** Where MetaMask's traffic may go. The default (its own provider) while the file is invalid: requests are refused then. */
  walletRoute(): WalletRoute {
    return this.state.kind === 'ok' ? this.state.settings.walletRoute ?? 'WALLET_DEFAULT' : 'WALLET_DEFAULT';
  }

  /** The privacy level to open the audit log and runtime Tor checks with. The default (nothing kept) while the file is invalid. */
  privacy(): Privacy {
    const base = this.state.kind === 'ok' ? this.state.settings.privacy : DEFAULT_PRIVACY;
    return this.torEnforcement().required ? { ...base, broadcast: 'TOR' } : base;
  }

  /** One line for the server log at start. */
  describe(): string {
    if (this.state.kind === 'invalid') return `${this.opts.path} is INVALID, requests are refused until it is fixed or reset: ${this.state.error}`;
    return `${this.opts.path} (${this.state.saved ? 'saved' : 'not saved yet, using the defaults'})`;
  }

  /**
   * Called before each request. Refuses (423) while the file is invalid. Otherwise takes the snapshot this request runs
   * with. (Tor itself fails closed in the egress gateway: an unreachable proxy refuses the request, never sends direct.)
   */
  beginRequest(): Reply | null {
    if (this.state.kind === 'invalid') return { status: 423, body: { error: 'settings_invalid' } };
    this.refresh();
    return null;
  }

  /**
   * Settings for the orchestrator with `path`, `act_mode`, `limits` and `privacy` read from the current snapshot. The
   * object is frozen and those four are getters only: assigning to them throws.
   */
  liveSettings(base: Omit<Settings, 'path' | 'act_mode' | 'limits' | 'privacy' | 'preferences'>, live: { preferences?: () => NonNullable<Settings['preferences']> } = {}): Settings {
    const view = { ...base };
    Object.defineProperties(view, {
      path: { get: () => this.snap.path, enumerable: true },
      act_mode: { get: () => this.snap.act_mode, enumerable: true },
      limits: { get: () => this.snap.limits, enumerable: true },
      privacy: { get: () => this.snap.privacy, enumerable: true },
      // The user's preferences (preferences-api.ts), read on every policy check: one added while a payment waits on
      // the confirmation screen applies when Sign is pressed.
      ...(live.preferences ? { preferences: { get: live.preferences, enumerable: true } } : {}),
    });
    return Object.freeze(view) as Settings;
  }

  /** The `/api/settings/*` routes; null for any other path. */
  handle(path: string, body: string): Reply | null {
    if (path === '/api/settings/get') {
      // A file the user is fixing by hand is read again, so the panel picks the fix up.
      if (this.state.kind === 'invalid') {
        this.state = this.read();
        this.refresh();
      }
      return { status: 200, body: this.view() };
    }
    if (path === '/api/settings/save') return this.save(body);
    if (path === '/api/settings/reset') return this.reset();
    return null;
  }

  private view() {
    const notAvailable = this.notAvailable();
    const common = { path: this.opts.path, not_available: notAvailable, spent_today_note: SPENT_TODAY_NOTE };
    if (this.state.kind === 'invalid') return { status: 'invalid' as const, error: this.state.error, ...common };
    const s = this.state.settings;
    const spent = this.spent();
    const tor = this.torEnforcement();
    return {
      status: 'ok' as const,
      saved: this.state.saved,
      permission: s.permission,
      // What requests run with now, and why it differs from the saved preset.
      effective_permission: s.permission !== 'CONFIRM_ALL' && !this.delegationLive() ? 'CONFIRM_ALL' : s.permission,
      permission_note: s.permission !== 'CONFIRM_ALL' && !this.delegationLive() ? (notAvailable.permission as Partial<Record<string, string>>)[s.permission] ?? null : null,
      privacy: tor.required ? { ...s.privacy, broadcast: 'TOR' as const } : s.privacy,
      broadcast_note: tor.required
        ? `Enabled automatically while Tier 2 + account proofs is active (saved choice for other layers: ${s.privacy.broadcast === 'TOR' ? 'Through Tor' : 'Directly to the network node'}).`
        : null,
      preSignSimulation: s.preSignSimulation ?? 'AUTO',
      trafficJitter: s.trafficJitter ?? 'OFF',
      walletRoute: s.walletRoute ?? 'WALLET_DEFAULT',
      tor_proxy: s.tor_proxy ?? 'socks5h://127.0.0.1:9050',
      tokens: this.opts.tokens.map((t) => {
        const l = s.limits.find((x) => x.token.toLowerCase() === t.token.toLowerCase());
        const used = spent.get(t.token.toLowerCase()) ?? 0n;
        const human = (v: string | bigint) => formatUnits(BigInt(v), t.decimals);
        return {
          token: t.token,
          symbol: t.symbol,
          decimals: t.decimals,
          // Null when the file sets no limit for this token: every amount in it halts at R4 until one is set.
          per_tx: l ? human(l.per_tx) : null,
          daily: l ? human(l.daily) : null,
          per_tx_base: l?.per_tx ?? null,
          daily_base: l?.daily ?? null,
          spent_today: human(used),
          spent_today_base: used.toString(),
        };
      }),
      ...common,
    };
  }

  private save(raw: string): Reply {
    let input: z.infer<typeof SaveBody>;
    try {
      const r = SaveBody.safeParse(JSON.parse(raw));
      if (!r.success) return { status: 400, body: { error: 'bad_request', issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) } };
      input = r.data;
    } catch {
      return { status: 400, body: { error: 'bad_request' } };
    }
    if (this.opts.isBusy()) return { status: 409, body: { error: 'busy' } };
    if (this.state.kind !== 'ok') return { status: 409, body: { error: 'settings_invalid' } };
    const prev = this.state.settings;
    const tor = this.torEnforcement();
    const effectiveBroadcastBefore = tor.required ? 'TOR' : prev.privacy.broadcast;

    for (const [field, value, before] of [
      ['permission', input.permission, prev.permission],
      ['model', input.privacy.model, prev.privacy.model],
      ['broadcast', input.privacy.broadcast, effectiveBroadcastBefore],
    ] as const) {
      const reason = (this.notAvailable()[field] as Partial<Record<string, string>>)[value];
      if (reason && value !== before) return { status: 400, body: { error: 'not_available', field, value, reason } };
    }

    const limits = prev.limits.map((l) => ({ ...l }));
    const seen = new Set<string>();
    for (const posted of input.limits) {
      const t = this.opts.tokens.find((x) => x.token.toLowerCase() === posted.token.toLowerCase());
      if (!t) return { status: 400, body: { error: 'unknown_token', token: posted.token } };
      if (seen.has(t.token.toLowerCase())) return { status: 400, body: { error: 'duplicate_token', token: t.token } };
      seen.add(t.token.toLowerCase());
      const per = toBaseUnits(posted.per_tx, t.decimals);
      const daily = toBaseUnits(posted.daily, t.decimals);
      if (per === null) return { status: 400, body: { error: 'invalid_amount', token: t.token, field: 'per_tx' } };
      if (daily === null) return { status: 400, body: { error: 'invalid_amount', token: t.token, field: 'daily' } };
      const at = limits.findIndex((l) => l.token.toLowerCase() === t.token.toLowerCase());
      const old = at >= 0 ? limits[at] : undefined;
      // Derived as in the first-run step: hard cap = daily, approval maximum = per transaction.
      const entry: TokenLimitSetting = { token: t.token, symbol: t.symbol, decimals: t.decimals, per_tx: per.toString(), daily: daily.toString(), hard_cap: daily.toString(), approve_max: per.toString() };
      // Kept only for the preset that reads it; lowered with the per-transaction limit, never raised.
      if (input.permission === 'CONFIRM_ABOVE_LIMIT' && old?.auto_sign_max !== undefined) entry.auto_sign_max = (BigInt(old.auto_sign_max) < per ? BigInt(old.auto_sign_max) : per).toString();
      if (at >= 0) limits[at] = entry;
      else limits.push(entry);
    }

    // While a layer keeps Tor active automatically, saving unrelated fields preserves the user's saved broadcast choice for other layers.
    const persistBroadcast = tor.required ? prev.privacy.broadcast : input.privacy.broadcast;
    const parsed = UserSettings.safeParse({
      version: 'US.v1',
      permission: input.permission,
      limits,
      privacy: { ...input.privacy, broadcast: persistBroadcast },
      preSignSimulation: input.preSignSimulation ?? prev.preSignSimulation ?? 'AUTO',
      trafficJitter: input.trafficJitter ?? prev.trafficJitter ?? 'OFF',
      // Written only when strict: the default is the field's absence, so a default user's file is what older versions
      // of the app (strict schema) also read.
      ...((input.walletRoute ?? prev.walletRoute) === 'GATEWAY_ONLY' ? { walletRoute: 'GATEWAY_ONLY' as const } : {}),
      ...(persistBroadcast === 'TOR' ? { tor_proxy: prev.tor_proxy ?? 'socks5h://127.0.0.1:9050' } : prev.tor_proxy ? { tor_proxy: prev.tor_proxy } : {}),
    });
    if (!parsed.success) return { status: 400, body: { error: 'invalid', issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } };
    const next = parsed.data;

    const raises = raisesBetween(prev, next);
    if (raises.length > 0 && input.confirm_raise !== true) return { status: 409, body: { error: 'confirm_raise', raises } };

    return this.write(next);
  }

  /** Only for an invalid file: keeps it as `<file>.invalid-<time>` and writes the defaults. */
  private reset(): Reply {
    if (this.opts.isBusy()) return { status: 409, body: { error: 'busy' } };
    if (this.state.kind !== 'invalid') return { status: 409, body: { error: 'not_invalid' } };
    const kept = `${this.opts.path}.invalid-${Date.now()}`;
    try {
      renameSync(this.opts.path, kept);
    } catch {
      return { status: 500, body: { error: 'write_failed' } };
    }
    const reply = this.write(defaultSettings(this.opts.tokens));
    return reply.status === 200 ? { status: 200, body: { ...(reply.body as object), kept } } : reply;
  }

  private write(next: UserSettings): Reply {
    try {
      saveSettings(this.opts.path, next);
    } catch {
      return { status: 500, body: { error: 'write_failed' } };
    }
    this.state = { kind: 'ok', settings: next, saved: true };
    this.refresh();
    this.opts.onSaved?.(next);
    return { status: 200, body: { ok: true, settings: this.view() } };
  }
}

/** Every limit that goes up, including a token that had none. Shown to the user before the save goes through. */
export function raisesBetween(prev: UserSettings, next: UserSettings) {
  const out: Array<{ token: string; symbol: string; field: (typeof LIMIT_FIELDS)[number]; old: string | null; new: string; old_base: string | null; new_base: string }> = [];
  for (const l of next.limits) {
    const before = prev.limits.find((p) => p.token.toLowerCase() === l.token.toLowerCase());
    for (const field of LIMIT_FIELDS) {
      const was = before ? BigInt(before[field]) : null;
      const now = BigInt(l[field]);
      if (was === null || now > was) {
        out.push({ token: l.token, symbol: l.symbol, field, old: was === null ? null : formatUnits(was, l.decimals), new: formatUnits(now, l.decimals), old_base: was?.toString() ?? null, new_base: now.toString() });
      }
    }
  }
  return out;
}
