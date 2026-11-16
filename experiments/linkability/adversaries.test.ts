import { describe, it, expect } from 'vitest';
import { runStrongAdversary } from './adversaries.ts';
import { TOR_EXIT_POOL } from './conditions.ts';
import type { ProviderViewRecord } from './types.ts';

const ALICE = '0x000a' + 'a'.repeat(36);
const BOB = '0x000b' + 'b'.repeat(36);
const DECOY = '0x03e8' + 'c'.repeat(36);
const RECIPIENT = '0x' + '1'.repeat(40);

const rec = (id: string, sourceIp: string, timestamp: number, method: string, addressParams: string[]): ProviderViewRecord => ({
  id, sourceIp, timestamp, method, addressParams, responseSizeBytes: 64, latencyMs: 10, statusCode: 200,
});

const sameCluster = (r: ReturnType<typeof runStrongAdversary>, a: string, b: string) =>
  r.requestToCluster.get(a) === r.requestToCluster.get(b);

describe('strong adversary', () => {
  it('does not merge two users because they used the same Tor exit minutes apart', () => {
    const exit = TOR_EXIT_POOL[0]!;
    const r = runStrongAdversary([
      rec('a1', exit, 0, 'eth_getBalance', [ALICE]),
      rec('b1', exit, 60_000, 'eth_getBalance', [BOB]),
    ]);
    expect(sameCluster(r, 'a1', 'b1')).toBe(false);
  });

  it('still links one user across different Tor exits by the address the request names', () => {
    const r = runStrongAdversary([
      rec('a1', TOR_EXIT_POOL[0]!, 0, 'eth_getBalance', [ALICE]),
      rec('a2', TOR_EXIT_POOL[1]!, 3_600_000, 'eth_getTransactionCount', [ALICE]),
    ]);
    expect(sameCluster(r, 'a1', 'a2')).toBe(true);
  });

  it('still merges a stable home IP within the window', () => {
    const r = runStrongAdversary([
      rec('x1', '198.51.100.10', 0, 'eth_getBalance', [ALICE]),
      rec('x2', '198.51.100.10', 60_000, 'eth_getBalance', [BOB]),
    ]);
    expect(sameCluster(r, 'x1', 'x2')).toBe(true);
  });

  it('attributes a gas estimate or a decoy-padded read to the one address seen sending', () => {
    const r = runStrongAdversary([
      rec('send', TOR_EXIT_POOL[0]!, 0, 'eth_sendRawTransaction', [ALICE]),
      rec('est', TOR_EXIT_POOL[1]!, 3_600_000, 'eth_estimateGas', [ALICE, RECIPIENT]),
      rec('pad', TOR_EXIT_POOL[2]!, 7_200_000, 'batch[eth_getBalance,eth_getBalance]', [DECOY, ALICE]),
    ]);
    expect(sameCluster(r, 'send', 'est')).toBe(true);
    expect(sameCluster(r, 'send', 'pad')).toBe(true);
    expect(r.top1Guesses.get('pad')).toBe(ALICE);
  });
});
