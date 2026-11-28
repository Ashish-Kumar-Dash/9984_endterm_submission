/**
 * The network is fixed when server.ts starts, so a switch restarts it: the server exits with one of these codes and
 * the supervisor (scripts/app.ts) starts it again on that network, with the same launch token.
 */
export const NETWORKS = ['anvil', 'sepolia'] as const;
export type Network = (typeof NETWORKS)[number];

export const SWITCH_EXIT: Record<Network, number> = { anvil: 64, sepolia: 65 };

export const networkForExit = (code: number | null): Network | null =>
  NETWORKS.find((n) => SWITCH_EXIT[n] === code) ?? null;
