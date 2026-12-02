/** The tokens the first-run step asks limits for, and where the settings file lives. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getActiveNetwork } from '@acl/config';
import type { TokenChoice } from './first-run.ts';

const DEFAULTS: Record<string, Pick<TokenChoice, 'default_per_tx' | 'default_daily' | 'default_auto_sign'>> = {
  ETH: { default_per_tx: '0.1', default_daily: '0.5', default_auto_sign: '0.01' },
  WETH: { default_per_tx: '0.1', default_daily: '0.5', default_auto_sign: '0.01' },
  USDC: { default_per_tx: '100', default_daily: '500', default_auto_sign: '10' },
  USDT: { default_per_tx: '100', default_daily: '500', default_auto_sign: '10' },
  DAI: { default_per_tx: '100', default_daily: '500', default_auto_sign: '10' },
  LINK: { default_per_tx: '10', default_daily: '50', default_auto_sign: '1' },
  UNI: { default_per_tx: '10', default_daily: '50', default_auto_sign: '1' },
};
const FALLBACK = { default_per_tx: '1', default_daily: '5', default_auto_sign: '0' };

/** ETH and every registry token of the network, with suggested limits. */
export function tokenChoices(network = getActiveNetwork()): TokenChoice[] {
  return [
    { token: 'ETH', symbol: 'ETH', decimals: 18, ...DEFAULTS.ETH! },
    ...Object.values(network.registryTokens).map((t) => ({ token: t.address, symbol: t.symbol, decimals: t.decimals, ...(DEFAULTS[t.symbol] ?? FALLBACK) })),
  ];
}

export const settingsPath = (env: Readonly<Record<string, string | undefined>> = process.env) => env.ACL_SETTINGS || join(homedir(), '.acl', 'settings.json');

