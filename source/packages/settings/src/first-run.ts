/**
 * The first-run settings step. Three short questions: how transactions are signed, the limits for each token, and the
 * privacy level. The answers are written once to a settings file and read on every later start.
 *
 * Input and output go through `Prompt`, so the same step runs in the terminal (cli.ts), in a UI, or in a test.
 * Amounts are typed in whole units ("0.1" ETH, "100" USDC) and stored in base units. Two values are derived so the step
 * stays short: the hard cap equals the daily limit (a single transfer above the whole day's budget is blocked, not
 * queried), and the approval maximum equals the per-transaction limit.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { formatUnits, parseUnits } from 'viem';
import { UserSettings, type PermissionPreset, type Privacy, type TokenLimitSetting } from './settings.ts';

export interface Prompt {
  /** Shows `question` and returns the user's answer; an empty answer takes the default. */
  ask(question: string): Promise<string>;
  say(text: string): void;
}

/** A token the step asks limits for, with suggested whole-unit defaults. */
export interface TokenChoice {
  token: TokenLimitSetting['token'];
  symbol: string;
  decimals: number;
  default_per_tx: string;
  default_daily: string;
  default_auto_sign: string;
}

export const DEFAULT_TOR_PROXY = 'socks5h://127.0.0.1:9050';
const MAX_TRIES = 3;

const PRESET_TEXT: ReadonlyArray<[PermissionPreset, string]> = [
  ['CONFIRM_ALL', 'Confirm every transaction in my wallet (recommended)'],
  ['CONFIRM_ABOVE_LIMIT', 'Sign small amounts automatically, confirm anything above a limit'],
  ['SESSION_AUTO', 'Sign automatically within my session delegation and limits'],
];

async function choose<T>(io: Prompt, question: string, options: ReadonlyArray<[T, string]>, fallback: T): Promise<T> {
  const lines = options.map(([, text], i) => `  ${i + 1}) ${text}`).join('\n');
  const def = options.findIndex(([v]) => v === fallback) + 1;
  for (let i = 0; i < MAX_TRIES; i++) {
    const a = (await io.ask(`${question}\n${lines}\nChoose 1-${options.length} [${def}]: `)).trim();
    if (a === '') return fallback;
    const n = Number(a);
    const picked = Number.isInteger(n) ? options[n - 1] : undefined;
    if (picked) return picked[0];
    io.say(`Please answer with a number from 1 to ${options.length}.`);
  }
  throw new Error(`No valid answer to: ${question}`);
}

async function yesNo(io: Prompt, question: string, fallback: boolean): Promise<boolean> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const a = (await io.ask(`${question} [${fallback ? 'Y/n' : 'y/N'}]: `)).trim().toLowerCase();
    if (a === '') return fallback;
    if (a === 'y' || a === 'yes') return true;
    if (a === 'n' || a === 'no') return false;
    io.say('Please answer y or n.');
  }
  throw new Error(`No valid answer to: ${question}`);
}

/** Parses a whole-unit amount ("0.25") into base units. Rejects signs, exponents and more decimals than the token has. */
export function toBaseUnits(text: string, decimals: number): bigint | null {
  const t = text.trim();
  if (!/^\d{1,30}(\.\d+)?$/.test(t)) return null;
  const frac = t.split('.')[1] ?? '';
  if (frac.length > decimals) return null;
  return parseUnits(t, decimals);
}

async function amount(io: Prompt, question: string, decimals: number, fallback: string, bounds: { min?: bigint; max?: bigint } = {}): Promise<bigint> {
  for (let i = 0; i < MAX_TRIES; i++) {
    const a = (await io.ask(`${question} [${fallback}]: `)).trim();
    const v = toBaseUnits(a === '' ? fallback : a, decimals);
    if (v === null) io.say(`Please type an amount such as ${fallback}, with at most ${decimals} decimals.`);
    else if (bounds.max !== undefined && v > bounds.max) io.say(`That is above ${formatUnits(bounds.max, decimals)}; please type a smaller amount.`);
    else if (bounds.min !== undefined && v < bounds.min) io.say(`That is below ${formatUnits(bounds.min, decimals)}; please type a larger amount.`);
    else return v;
  }
  throw new Error(`No valid answer to: ${question}`);
}

/** Runs the step and returns validated settings. Nothing is written; see `ensureSettings`. */
export async function runFirstRun(io: Prompt, tokens: readonly TokenChoice[]): Promise<UserSettings> {
  if (tokens.length === 0) throw new Error('First-run settings need at least one token to set limits for');
  io.say('Heimdall: first-run settings. Press Enter to keep the suggested answer.');

  const permission = await choose(io, '1. How should transactions be signed?', PRESET_TEXT, 'CONFIRM_ALL');
  if (permission !== 'CONFIRM_ALL') {
    io.say('Automatic signing needs an active session delegation in your wallet. Pasted addresses and anything from a document are always confirmed.');
  }

  io.say('2. Spending limits. Amounts above the per-transaction or daily limit are stopped and you are asked.');
  const limits: TokenLimitSetting[] = [];
  for (const t of tokens) {
    const per_tx = await amount(io, `   ${t.symbol}: per-transaction limit`, t.decimals, t.default_per_tx);
    const daily = await amount(io, `   ${t.symbol}: daily limit`, t.decimals, maxText(t.default_daily, per_tx, t.decimals), { min: per_tx });
    const entry: TokenLimitSetting = {
      token: t.token, symbol: t.symbol, decimals: t.decimals,
      per_tx: per_tx.toString(), daily: daily.toString(), hard_cap: daily.toString(), approve_max: per_tx.toString(),
    };
    if (permission === 'CONFIRM_ABOVE_LIMIT') {
      const auto = await amount(io, `   ${t.symbol}: sign automatically up to`, t.decimals, minText(t.default_auto_sign, per_tx, t.decimals), { max: per_tx });
      entry.auto_sign_max = auto.toString();
    }
    limits.push(entry);
  }

  // Not asked: the app runs the model on this computer only (wallet-access-layer llm.ts, localOnly), so offering a
  // remote provider here would be a choice with no effect.
  io.say('3. Privacy. The language model runs on this computer only; your requests are not sent to a model provider.');
  const model: Privacy['model'] = 'LOCAL_ONLY';
  const tor = await yesNo(io, '   Broadcast transactions through Tor, so the RPC provider does not see your IP address?', false);
  const tor_proxy = tor ? (await io.ask(`   Tor SOCKS proxy [${DEFAULT_TOR_PROXY}]: `)).trim() || DEFAULT_TOR_PROXY : undefined;
  const keep = await yesNo(io, '   Keep the text of your requests? (Encrypted in the audit log; an unencrypted copy stays in this browser so a reload keeps the conversation.)', true);

  const settings = UserSettings.parse({
    version: 'US.v1',
    permission,
    limits,
    privacy: { model, broadcast: tor ? 'TOR' : 'DIRECT', transcripts: keep ? 'ON' : 'OFF' },
    ...(tor_proxy ? { tor_proxy } : {}),
  });
  io.say(summary(settings));
  return settings;
}

const maxText = (text: string, floor: bigint, decimals: number) => ((toBaseUnits(text, decimals) ?? 0n) < floor ? formatUnits(floor, decimals) : text);
const minText = (text: string, ceil: bigint, decimals: number) => ((toBaseUnits(text, decimals) ?? 0n) > ceil ? formatUnits(ceil, decimals) : text);

/** A plain summary of what was chosen, shown at the end of the step and by `settings show`. */
export function summary(s: UserSettings): string {
  const preset = PRESET_TEXT.find(([p]) => p === s.permission)?.[1] ?? s.permission;
  const lines = [`Signing: ${preset}.`];
  for (const l of s.limits) {
    const f = (v: string) => `${formatUnits(BigInt(v), l.decimals)} ${l.symbol}`;
    lines.push(`Limits for ${l.symbol}: ${f(l.per_tx)} per transaction, ${f(l.daily)} per day${l.auto_sign_max !== undefined ? `, automatic up to ${f(l.auto_sign_max)}` : ''}.`);
  }
  // A file from an older first-run step may say REMOTE_WITH_PREVIEW; the app still runs the model locally only.
  lines.push(`Model: this computer only${s.privacy.model === 'LOCAL_ONLY' ? '' : ' (the file allows a remote provider, but the app has none)'}.`);
  lines.push(`Broadcast: ${s.privacy.broadcast === 'TOR' ? `through Tor (${s.tor_proxy})` : 'direct to the RPC provider'}.`);
  lines.push(`Request text in the audit log: ${s.privacy.transcripts === 'ON' ? 'kept (encrypted in the audit log, unencrypted in this browser)' : 'not kept, only a keyed hash'}.`);
  return lines.join('\n');
}

/** Reads the settings file. Throws on a file that does not validate, rather than silently resetting the user's choices. */
export function loadSettings(path: string): UserSettings | null {
  if (!existsSync(path)) return null;
  return UserSettings.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function saveSettings(path: string, settings: UserSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(UserSettings.parse(settings), null, 2)}\n`, { mode: 0o600 });
}

/** The saved settings, or the first-run step when there are none yet. */
export async function ensureSettings(path: string, io: Prompt, tokens: readonly TokenChoice[]): Promise<UserSettings> {
  const existing = loadSettings(path);
  if (existing) return existing;
  const settings = await runFirstRun(io, tokens);
  saveSettings(path, settings);
  io.say(`Saved to ${path}. Run the settings step again with --reset to change them.`);
  return settings;
}
