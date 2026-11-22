/**
 * User settings (owner: H2). What the user chose in the first-run step, and how each choice maps onto inputs the policy
 * engine already reads. No rule changes here: a preset only picks `path`, `act_mode` and the per-token limits, and R4 / R9
 * still decide every request.
 *
 *   CONFIRM_ALL          every transaction opens the wallet for confirmation (default)
 *   CONFIRM_ABOVE_LIMIT  amounts up to `auto_sign_max` are signed by the session key; anything above goes to the wallet
 *   SESSION_AUTO         everything within the delegation and the per-transaction limit is signed by the session key
 *
 * The session presets only auto-sign when R9 holds: an active delegation, trusted and typed (not pasted) addresses, a
 * passed verifier, and act mode. Without a delegation they behave like CONFIRM_ALL.
 */
import { z } from 'zod';
import { Address, Uint256Str } from '@acl/interfaces';
import type { PolicyInput } from '@acl/interfaces';
import type { TokenLimits } from '@acl/resolver-bridge';

export const PERMISSION_PRESETS = ['CONFIRM_ALL', 'CONFIRM_ABOVE_LIMIT', 'SESSION_AUTO'] as const;
export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

/** One token's limits, in its base units. `symbol` and `decimals` are for display only. */
export const TokenLimitSetting = z.strictObject({
  token: z.union([Address, z.literal('ETH')]),
  symbol: z.string().min(1).max(16),
  decimals: z.number().int().min(0).max(36),
  per_tx: Uint256Str,
  daily: Uint256Str,
  hard_cap: Uint256Str,
  approve_max: Uint256Str,
  /** CONFIRM_ABOVE_LIMIT only: the largest amount the session key may sign without the wallet. */
  auto_sign_max: Uint256Str.optional(),
});
export type TokenLimitSetting = z.infer<typeof TokenLimitSetting>;

export const Privacy = z.strictObject({
  /** LOCAL_ONLY refuses any model provider that sends the prompt off this machine. */
  model: z.enum(['LOCAL_ONLY', 'REMOTE_WITH_PREVIEW']),
  /** TOR sends the signed transaction through a local Tor SOCKS proxy, so the RPC provider does not see the user's IP. */
  broadcast: z.enum(['DIRECT', 'TOR']).default('DIRECT'),
  /** ON keeps the request text in the encrypted audit log; OFF (default) keeps only a keyed hash of it. */
  transcripts: z.enum(['OFF', 'ON']),
});
export type Privacy = z.infer<typeof Privacy>;

export const PRE_SIGN_SIMULATION = ['AUTO', 'ON', 'OFF'] as const;
export type PreSignSimulation = (typeof PRE_SIGN_SIMULATION)[number];

export const TRAFFIC_JITTER = ['OFF', 'ON'] as const;
export type TrafficJitter = (typeof TRAFFIC_JITTER)[number];

/**
 * Where MetaMask's own reads and the broadcast of a transaction it signs may go.
 *   WALLET_DEFAULT  MetaMask uses whatever RPC it is set to (Infura for its built-in Sepolia); signing never waits (default)
 *   GATEWAY_ONLY    nothing is handed to MetaMask to sign until a fresh check shows it reads through this computer's
 *                   gateway (packages/ui/src/wallet-route.ts); the user points MetaMask's Sepolia at the gateway once
 */
export const WALLET_ROUTE = ['WALLET_DEFAULT', 'GATEWAY_ONLY'] as const;
export type WalletRoute = (typeof WALLET_ROUTE)[number];

export const UserSettings = z
  .strictObject({
    version: z.literal('US.v1'),
    permission: z.enum(PERMISSION_PRESETS),
    limits: z.array(TokenLimitSetting).min(1),
    privacy: Privacy,
    /** Pre-sign simulation via eth_simulateV1: AUTO (default: a local chain or the user's own node), ON (always), OFF (never). */
    preSignSimulation: z.enum(PRE_SIGN_SIMULATION).default('AUTO'),
    /** Bounded pre-read and pre-broadcast timing jitter on non-local tiers (always on when broadcast=TOR). */
    trafficJitter: z.enum(TRAFFIC_JITTER).optional(),
    /** MetaMask's traffic: its own provider (default, absent) or only through this computer's gateway. */
    walletRoute: z.enum(WALLET_ROUTE).optional(),
    /** TOR only: the local SOCKS proxy, e.g. socks5h://127.0.0.1:9050. */
    tor_proxy: z.string().regex(/^socks5h?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/).optional(),
  })
  .superRefine((s, ctx) => {
    const seen = new Set<string>();
    for (const [i, l] of s.limits.entries()) {
      const key = l.token.toLowerCase();
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['limits', i, 'token'], message: 'limits are set twice for this token' });
      seen.add(key);
      const per = BigInt(l.per_tx);
      if (per > BigInt(l.daily)) ctx.addIssue({ code: 'custom', path: ['limits', i, 'per_tx'], message: 'per-transaction limit is above the daily limit' });
      if (BigInt(l.daily) > BigInt(l.hard_cap)) ctx.addIssue({ code: 'custom', path: ['limits', i, 'daily'], message: 'daily limit is above the hard cap' });
      if (l.auto_sign_max !== undefined && BigInt(l.auto_sign_max) > per) ctx.addIssue({ code: 'custom', path: ['limits', i, 'auto_sign_max'], message: 'auto-sign limit is above the per-transaction limit' });
    }
    if (s.privacy.broadcast === 'TOR' && !s.tor_proxy) ctx.addIssue({ code: 'custom', path: ['tor_proxy'], message: 'Tor broadcast needs a local SOCKS proxy address' });
  });
export type UserSettings = z.infer<typeof UserSettings>;

/** Safe defaults: confirm everything, local model only, direct broadcast, no transcripts. */
export const DEFAULT_PRIVACY: Privacy = { model: 'LOCAL_ONLY', broadcast: 'DIRECT', transcripts: 'OFF' };

/** What the orchestrator passes to the policy context. */
export interface PolicySettings {
  path: PolicyInput['path'];
  act_mode: boolean;
  limits: TokenLimits[];
}

/**
 * Maps the preset onto existing policy inputs. `spentToday` gives what was already sent today per token (base units), so
 * `daily_remaining` is the daily limit minus that, never below zero.
 */
export function policySettings(settings: UserSettings, spentToday: (token: string) => bigint = () => 0n): PolicySettings {
  const s = UserSettings.parse(settings);
  const session = s.permission !== 'CONFIRM_ALL';
  const limits = s.limits.map((l): TokenLimits => {
    const remaining = BigInt(l.daily) - spentToday(l.token);
    const base = { token: l.token, per_tx: l.per_tx, daily_remaining: (remaining > 0n ? remaining : 0n).toString(), hard_cap: l.hard_cap, approve_max: l.approve_max };
    // CONFIRM_ABOVE_LIMIT with no threshold for a token: nothing in that token is auto-signed.
    if (s.permission === 'CONFIRM_ABOVE_LIMIT') return { ...base, auto_sign_max: l.auto_sign_max ?? '0' };
    return base;
  });
  return { path: session ? 'SESSION' : 'PER_ACTION', act_mode: session, limits };
}

/** Thrown when a setting forbids what the runtime was about to do. */
export class PrivacySettingError extends Error {}

/** LOCAL_ONLY: the model provider must keep the prompt on this machine. Call before building the LLM client. */
export function assertModelProviderAllowed(privacy: Privacy, provider: { kind: string; leavesDevice: boolean }): void {
  if (privacy.model === 'LOCAL_ONLY' && provider.leavesDevice) {
    throw new PrivacySettingError(`Your privacy setting is "local model only", but the "${provider.kind}" provider sends prompts off this machine. Change the provider or the privacy setting.`);
  }
}

/** Options for the audit log (`new AuditLog({ path, keyHex, ...auditLogOptions(privacy) })`). Raw text is dropped unless ON. */
export function auditLogOptions(privacy: Privacy): { keepRawText: boolean } {
  return { keepRawText: privacy.transcripts === 'ON' };
}

export type BroadcastRoute = { via: 'direct' } | { via: 'tor'; proxy: string };

/** How a signed transaction leaves the machine. TOR without a proxy fails closed rather than falling back to direct. */
export function broadcastRoute(settings: UserSettings): BroadcastRoute {
  if (settings.privacy.broadcast === 'DIRECT') return { via: 'direct' };
  if (!settings.tor_proxy) throw new PrivacySettingError('Tor broadcast is on but no Tor proxy is set; refusing to broadcast directly.');
  return { via: 'tor', proxy: settings.tor_proxy };
}
