import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The repository root's .env (gitignored; see .env.example) and ~/.acl/.env (created by the CLI).
 * Variables already set in the shell win, then repo .env, then ~/.acl/.env.
 */
export function loadRepoEnv(): void {
  const repoEnv = resolve(import.meta.dirname, '..', '..', '..', '.env');
  if (existsSync(repoEnv)) process.loadEnvFile(repoEnv);
  const homeEnv = join(homedir(), '.acl', '.env');
  if (existsSync(homeEnv)) process.loadEnvFile(homeEnv);
}

/** Variables that older copies of .env.example set and this app never reads, with what to do instead. */
const UNREAD: Record<string, string> = {
  UI_ORIGIN: 'use ACL_UI_ORIGIN',
  METAMASK_EXTENSION_ORIGIN: 'use ACL_WALLET_ORIGINS',
  NETWORK_PROXY: 'set the Tor proxy in Settings',
  EGRESS_RPC_URL: 'use ACL_EGRESS_PORT',
  HELIOS_INTERNAL_RPC_URL: 'not configurable',
  SEPOLIA_CONSENSUS_RPC_URL: 'not configurable',
  SEPOLIA_CHECKPOINT: 'fetched at start-up',
  TOR_ENABLED: 'choose Tor in Settings',
  ETHEREUM_RPC_URL: 'use SEPOLIA_RPC_URL',
  JITTER_ENABLED: 'turn on Timing jitter in Settings',
};

/** One warning line when `env` sets any of them, else null: setting one has no effect, so say so. */
export function unreadEnvWarning(env: Readonly<Record<string, string | undefined>>): string | null {
  const set = Object.keys(UNREAD).filter((k) => env[k]);
  if (set.length === 0) return null;
  return `[ui-server] Ignored, this app does not read them: ${set.map((k) => `${k} (${UNREAD[k]})`).join(', ')}. Remove them from .env; see .env.example.`;
}
