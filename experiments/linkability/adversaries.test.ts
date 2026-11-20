import { describe, it, expect } from 'vitest';
import { runStrongAdversary } from './adversaries.ts';
import { TOR_EXIT_POOL } from './conditions.ts';
import { calculateMetrics } from './metrics.ts';
import { Mulberry32 } from './prng.ts';
import { UserSimulator } from './simulatedUsers.ts';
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

  it('links padded batches that name the same address set, without naming the real one', () => {
    const other = '0x03e9' + 'd'.repeat(36);
    const r = runStrongAdversary([
      rec('p1', TOR_EXIT_POOL[0]!, 0, 'batch[eth_getBalance,eth_getBalance]', [DECOY, ALICE]),
      rec('p2', TOR_EXIT_POOL[1]!, 3_600_000, 'batch[eth_getBalance,eth_getBalance]', [ALICE, DECOY]),
      rec('p3', TOR_EXIT_POOL[2]!, 7_200_000, 'batch[eth_getBalance,eth_getBalance]', [other, ALICE]),
    ]);
    expect(sameCluster(r, 'p1', 'p2')).toBe(true);
    expect(sameCluster(r, 'p1', 'p3')).toBe(false);
  });
});

describe('decoy cohorts', () => {
  const readSets = (cohort: 'per-session' | 'per-account') => {
    const sim = new UserSimulator(new Mulberry32(7), 3);
    const user = sim.getUsers()[0]!;
    const sets = new Set<string>();
    for (let s = 0; s < 4; s++) {
      for (const a of sim.generateUserActions(user, s, 10, 8, cohort, 100)) {
        if (a.role === 'read') sets.add([...a.decoyAddresses!].sort().join(','));
      }
    }
    return { sets, user };
  };

  it('a per-session cohort changes each session; a sticky cohort is the same in every session', () => {
    expect(readSets('per-session').sets.size).toBe(4);
    const { sets, user } = readSets('per-account');
    expect(sets.size).toBe(1);
    const only = [...sets][0]!.split(',');
    expect(only).toHaveLength(8);
    expect(only).toContain(user.address);
  });

  it('measures top-1 over padded read batches only, not over gas estimates', () => {
    const records = [
      rec('est', TOR_EXIT_POOL[0]!, 0, 'eth_estimateGas', [ALICE, RECIPIENT]),
      rec('pad', TOR_EXIT_POOL[1]!, 1, 'batch[eth_getBalance,eth_getBalance]', [DECOY, ALICE]),
    ];
    const truth = new Map(records.map((r) => [r.id, { requestId: r.id, userId: 'alice', sessionId: 's', isDecoy: false, realAddress: ALICE }]));
    const m = calculateMetrics('E2', 'collusion', records, truth, {
      clusters: new Map(), requestToCluster: new Map(), top1Guesses: new Map([['est', ALICE], ['pad', DECOY]]),
    }, 2);
    expect(m.paddedReads).toBe(1);
    expect(m.top1DecoyGuessRate).toBe(0);
  });
});
