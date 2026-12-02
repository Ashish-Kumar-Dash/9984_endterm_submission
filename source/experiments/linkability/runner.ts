/**
 * Unlinkability Experiment Runner (§PHASE 2A.7, §PHASE 2A.8).
 *
 * Runs 10 seeds x 7 conditions (A..E, E2, E2L) x adversaries (Weak, Strong, Collusion).
 * E2 and E2L run after A..E within a seed, so adding them leaves the random draws of A..E unchanged.
 * Executes on VirtualClock: completes in seconds with zero real sleep delay.
 * Writes results to results/linkability.json and results/linkability.md.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Mulberry32 } from './prng.ts';
import { VirtualClock } from './clock.ts';
import { ChainBackend } from './chainBackend.ts';
import { ObserverProxy } from './observerProxy.ts';
import { UserSimulator, type SyntheticAction } from './simulatedUsers.ts';
import { CONDITIONS, TOR_EXIT_POOL } from './conditions.ts';
import {
  runWeakAdversary,
  runStrongAdversary,
  runCollusionAdversary,
} from './adversaries.ts';
import { calculateMetrics, isPaddedRead } from './metrics.ts';
import type {
  AggregatedConditionReport,
  ConditionId,
  ConditionMetrics,
  DecoyDiagnostics,
  ExperimentReport,
  GroundTruthLabel,
  MetricSummary,
  ProviderViewRecord,
} from './types.ts';

const ROOT_DIR = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RESULTS_DIR = join(ROOT_DIR, 'results');

const CONDITION_ORDER: ConditionId[] = ['A', 'B', 'C', 'D', 'E', 'E2', 'E2L'];
/** Background eth_sendRawTransaction each decoy-pool address sends per run (decoy conditions only). */
const BACKGROUND_TXS_PER_DECOY = 1;

type SeedDiagnostics = Record<
  | 'realObsRead' | 'realObsVerify' | 'realObsBroadcast' | 'decoyObsTotal' | 'usersPerDecoy'
  | 'distinctBatchSetsPerUser' | 'intersectionIdentifies' | 'realStrictlyMostFrequent' | 'verifyIntersectionIdentifies',
  number
>;

export async function runExperiment(options: {
  seeds?: number[];
  userCount?: number;
  sessionsPerUser?: number;
  actionsPerSession?: number;
  chainMode?: 'mock' | 'anvil';
} = {}): Promise<ExperimentReport> {
  const seeds = options.seeds || [42, 101, 137, 256, 314, 512, 777, 1024, 2048, 4096];
  const userCount = options.userCount || 20;
  const sessionsPerUser = options.sessionsPerUser || 5;
  const actionsPerSession = options.actionsPerSession || 10;
  const chainMode = options.chainMode || 'mock';

  const allSeedMetrics: ConditionMetrics[][] = [];
  const allSeedDiagnostics = new Map<ConditionId, SeedDiagnostics[]>();

  for (const seed of seeds) {
    const seedPrng = new Mulberry32(seed);
    const clock = new VirtualClock(1_700_000_000_000);
    const backend = new ChainBackend({
      mode: chainMode,
      simulateRateLimitRate: 0.01,
      simulateTimeoutRate: 0.005,
    });

    // 1. Setup observers: Single observer for A, B, C; Role-split observers for D, E
    const defaultObserver = new ObserverProxy({ backend, clock, roleName: 'default' });
    const readObserver = new ObserverProxy({ backend, clock, roleName: 'read' });
    const verifyObserver = new ObserverProxy({ backend, clock, roleName: 'verify' });
    const broadcastObserver = new ObserverProxy({ backend, clock, roleName: 'broadcast' });

    await defaultObserver.start();
    await readObserver.start();
    await verifyObserver.start();
    await broadcastObserver.start();

    try {
      const simulator = new UserSimulator(seedPrng, userCount);
      const users = simulator.getUsers();
      const seedResults: ConditionMetrics[] = [];

      for (const condId of CONDITION_ORDER) {
        const cond = CONDITIONS[condId];
        simulator.resetCohorts();

        // Clear observers
        defaultObserver.clearRecords();
        readObserver.clearRecords();
        verifyObserver.clearRecords();
        broadcastObserver.clearRecords();

        const groundTruthMap = new Map<string, GroundTruthLabel>();
        let realActionCount = 0;

        // When decoys are enabled, every decoy-pool address sends BACKGROUND_TXS_PER_DECOY transaction(s) through the
        // broadcast observer, so decoys are senders on the simulated chain (the gateway draws decoys from live senders).
        if (cond.decoyK > 0) {
          const decoyPool = simulator.getDecoyPool(cond.decoyPoolSize);
          const targetObs = cond.roleSplit ? broadcastObserver : defaultObserver;
          for (let d = 0; d < decoyPool.length * BACKGROUND_TXS_PER_DECOY; d++) {
            const decoyAddr = decoyPool[d % decoyPool.length]!;
            const bgId = `bg_decoy_${d}`;
            await fetch(targetObs.getUrl(), {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-sim-ip': seedPrng.choice(TOR_EXIT_POOL),
                'x-request-id': bgId,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: bgId,
                method: 'eth_sendRawTransaction',
                params: [`0x02f870820aa36a7...sender_${decoyAddr.slice(2)}...`],
              }),
            }).catch(() => null);
          }
        }

        // Run all users and sessions
        for (const user of users) {
          for (let s = 0; s < sessionsPerUser; s++) {
            // Determine session IP
            let sessionIp = user.homeIp;
            if (cond.useTor) {
              sessionIp = seedPrng.choice(TOR_EXIT_POOL);
            }

            const actions = simulator.generateUserActions(
              user,
              s,
              actionsPerSession,
              cond.decoyK,
              cond.decoyCohort,
              cond.decoyPoolSize
            );

            for (const action of actions) {
              realActionCount++;
              groundTruthMap.set(action.id, action.groundTruth);

              // Select observer based on condition
              let targetObserver = defaultObserver;
              if (cond.roleSplit) {
                if (action.role === 'read') targetObserver = readObserver;
                else if (action.role === 'verify') targetObserver = verifyObserver;
                else targetObserver = broadcastObserver;
              }

              // Apply jitter if enabled
              if (cond.useJitter) {
                const jitterDelay = action.role === 'broadcast'
                  ? seedPrng.nextInt(50, 300) // bounded broadcast jitter
                  : seedPrng.nextInt(10, 100); // read jitter
                await clock.sleep(jitterDelay);
              }

              // Prepare request payload
              let payload: any;
              if (cond.decoyK > 1 && action.decoyAddresses && action.role === 'read') {
                // Batch query with k addresses (1 real + k-1 decoys from the background senders)
                payload = action.decoyAddresses.map((addr, idx) => ({
                  jsonrpc: '2.0',
                  id: addr.toLowerCase() === action.realAddress.toLowerCase() ? action.id : `${action.id}_decoy_${idx}`,
                  method: action.method,
                  params: [addr, 'latest'],
                }));
              } else {
                payload = {
                  jsonrpc: '2.0',
                  id: action.id,
                  method: action.method,
                  params: action.params,
                };
              }

              // Send request to observer
              const headers: Record<string, string> = {
                'content-type': 'application/json',
                'x-sim-ip': sessionIp,
                'x-request-id': action.id,
              };
              if (cond.useApiKey) {
                headers['x-api-key'] = user.apiKey;
              }

              const observerUrl = targetObserver.getUrl();
              await fetch(observerUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
              }).catch(() => null);

              // Advance clock slightly between user actions
              await clock.sleep(seedPrng.nextInt(500, 3000));
            }
          }
        }

        // Evaluate adversary on observer records
        if (!cond.roleSplit) {
          const records = defaultObserver.getRecords();

          // Weak Adversary
          const weakRes = runWeakAdversary(records);
          seedResults.push(calculateMetrics(condId, 'weak', records, groundTruthMap, weakRes, realActionCount));

          // Strong Adversary
          const strongRes = runStrongAdversary(records);
          seedResults.push(calculateMetrics(condId, 'strong', records, groundTruthMap, strongRes, realActionCount));
        } else {
          // Role-split condition: evaluate single observer view vs collusion
          const readRecs = readObserver.getRecords();
          const verifyRecs = verifyObserver.getRecords();
          const bcRecs = broadcastObserver.getRecords();
          const allRecs = [...readRecs, ...verifyRecs, ...bcRecs];

          // Isolated observer view (what read observer alone sees)
          const readStrong = runStrongAdversary(readRecs);
          seedResults.push(calculateMetrics(condId, 'strong', readRecs, groundTruthMap, readStrong, realActionCount));

          // Collusion view (adversary merges all observers)
          const collusionRes = runCollusionAdversary(allRecs);
          seedResults.push(calculateMetrics(condId, 'collusion', allRecs, groundTruthMap, collusionRes, realActionCount));

          if (cond.decoyK > 1) {
            if (!allSeedDiagnostics.has(condId)) allSeedDiagnostics.set(condId, []);
            allSeedDiagnostics.get(condId)!.push(
              decoyDiagnostics(users.map((u) => u.address), readRecs, verifyRecs, bcRecs, groundTruthMap)
            );
          }
        }
      }

      allSeedMetrics.push(seedResults);
    } finally {
      await defaultObserver.stop();
      await readObserver.stop();
      await verifyObserver.stop();
      await broadcastObserver.stop();
    }
  }

  // Aggregate metrics across seeds
  const report = aggregateResults(allSeedMetrics, seeds.length, userCount, sessionsPerUser, actionsPerSession);
  report.decoyDiagnostics = [...allSeedDiagnostics.entries()].map(([conditionId, runs]) => {
    const summary = (key: keyof SeedDiagnostics) => calcSummary(runs.map((r) => r[key]));
    return {
      conditionId,
      decoyK: CONDITIONS[conditionId].decoyK,
      decoyPoolSize: CONDITIONS[conditionId].decoyPoolSize ?? 0,
      realObsRead: summary('realObsRead'),
      realObsVerify: summary('realObsVerify'),
      realObsBroadcast: summary('realObsBroadcast'),
      decoyObsTotal: summary('decoyObsTotal'),
      decoyBroadcastsEach: BACKGROUND_TXS_PER_DECOY,
      usersPerDecoy: summary('usersPerDecoy'),
      distinctBatchSetsPerUser: summary('distinctBatchSetsPerUser'),
      intersectionIdentifies: summary('intersectionIdentifies'),
      realStrictlyMostFrequent: summary('realStrictlyMostFrequent'),
      verifyIntersectionIdentifies: summary('verifyIntersectionIdentifies'),
    } satisfies DecoyDiagnostics;
  });

  // Write outputs
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(join(RESULTS_DIR, 'linkability.json'), JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(join(RESULTS_DIR, 'linkability.md'), generateMarkdownReport(report), 'utf-8');

  return report;
}

/**
 * Evaluation-side counts for one decoy condition and seed, using ground truth (never given to an adversary): how often
 * the merged logs name real addresses and decoys, and whether a padded read's real address stands out.
 */
function decoyDiagnostics(
  userAddresses: string[],
  readRecs: ProviderViewRecord[],
  verifyRecs: ProviderViewRecord[],
  bcRecs: ProviderViewRecord[],
  groundTruth: Map<string, GroundTruthLabel>
): SeedDiagnostics {
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const countNaming = (recs: ProviderViewRecord[]) => {
    const m = new Map<string, number>();
    for (const r of recs) for (const a of r.addressParams) m.set(a.toLowerCase(), (m.get(a.toLowerCase()) ?? 0) + 1);
    return m;
  };
  const inRead = countNaming(readRecs);
  const inVerify = countNaming(verifyRecs);
  const inBc = countNaming(bcRecs);
  const total = countNaming([...readRecs, ...verifyRecs, ...bcRecs]);
  const estimateAddrs = new Set(
    verifyRecs.filter((r) => r.method === 'eth_estimateGas').flatMap((r) => r.addressParams.map((a) => a.toLowerCase()))
  );

  const padded = readRecs.filter((r) => isPaddedRead(r) && groundTruth.has(r.id));
  const decoyUsers = new Map<string, Set<string>>();
  const setsPerUser = new Map<string, Set<string>>();
  const commonPerUser = new Map<string, { real: string; common: Set<string> }>();
  let strictlyMost = 0;
  let verifyIdentifies = 0;
  for (const r of padded) {
    const gt = groundTruth.get(r.id)!;
    const real = gt.realAddress.toLowerCase();
    const addrs = r.addressParams.map((a) => a.toLowerCase());
    const decoys = addrs.filter((a) => a !== real);
    for (const d of decoys) {
      if (!decoyUsers.has(d)) decoyUsers.set(d, new Set());
      decoyUsers.get(d)!.add(gt.userId);
    }
    if (!setsPerUser.has(gt.userId)) setsPerUser.set(gt.userId, new Set());
    setsPerUser.get(gt.userId)!.add([...addrs].sort().join(','));
    const prev = commonPerUser.get(gt.userId);
    commonPerUser.set(gt.userId, { real, common: prev ? new Set(addrs.filter((a) => prev.common.has(a))) : new Set(addrs) });
    if (decoys.every((d) => (total.get(real) ?? 0) > (total.get(d) ?? 0))) strictlyMost++;
    const seen = addrs.filter((a) => estimateAddrs.has(a));
    if (seen.length === 1 && seen[0] === real) verifyIdentifies++;
  }

  return {
    realObsRead: mean(userAddresses.map((a) => inRead.get(a.toLowerCase()) ?? 0)),
    realObsVerify: mean(userAddresses.map((a) => inVerify.get(a.toLowerCase()) ?? 0)),
    realObsBroadcast: mean(userAddresses.map((a) => inBc.get(a.toLowerCase()) ?? 0)),
    decoyObsTotal: mean([...decoyUsers.keys()].map((d) => total.get(d) ?? 0)),
    usersPerDecoy: mean([...decoyUsers.values()].map((u) => u.size)),
    distinctBatchSetsPerUser: mean([...setsPerUser.values()].map((u) => u.size)),
    intersectionIdentifies: commonPerUser.size
      ? [...commonPerUser.values()].filter((u) => u.common.size === 1 && u.common.has(u.real)).length / commonPerUser.size
      : 0,
    realStrictlyMostFrequent: padded.length ? strictlyMost / padded.length : 0,
    verifyIntersectionIdentifies: padded.length ? verifyIdentifies / padded.length : 0,
  };
}

function aggregateResults(
  seedRuns: ConditionMetrics[][],
  seedCount: number,
  userCount: number,
  sessions: number,
  actions: number
): ExperimentReport {
  const groups = new Map<string, ConditionMetrics[]>();

  for (const run of seedRuns) {
    for (const m of run) {
      const key = `${m.conditionId}::${m.adversary}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(m);
    }
  }

  const conditions: AggregatedConditionReport[] = [];

  for (const [key, items] of groups.entries()) {
    const [cId, adv] = key.split('::') as [ConditionId, 'weak' | 'strong' | 'collusion'];
    conditions.push({
      conditionId: cId,
      conditionName: CONDITIONS[cId].name,
      adversary: adv,
      precision: calcSummary(items.map((i) => i.pairwisePrecision)),
      recall: calcSummary(items.map((i) => i.pairwiseRecall)),
      f1: calcSummary(items.map((i) => i.pairwiseF1)),
      ari: calcSummary(items.map((i) => i.adjustedRandIndex)),
      top1GuessRate: items.every((i) => i.top1DecoyGuessRate === null)
        ? null
        : calcSummary(items.map((i) => i.top1DecoyGuessRate ?? 0)),
      paddedReads: calcSummary(items.map((i) => i.paddedReads)),
      latencyP50: calcSummary(items.map((i) => i.latencyP50Ms)),
      latencyP95: calcSummary(items.map((i) => i.latencyP95Ms)),
      overhead: calcSummary(items.map((i) => i.requestsPerRealAction)),
      failures: calcSummary(items.map((i) => i.failureCount)),
    });
  }

  return {
    timestamp: new Date().toISOString(),
    seedsRun: seedCount,
    userCount,
    sessionsPerUser: sessions,
    actionsPerSession: actions,
    conditions,
    decoyDiagnostics: [],
  };
}

function calcSummary(values: number[]): MetricSummary {
  if (values.length === 0) return { mean: 0, stdDev: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return {
    mean: Math.round(mean * 10000) / 10000,
    stdDev: Math.round(Math.sqrt(variance) * 10000) / 10000,
  };
}

function generateMarkdownReport(report: ExperimentReport): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const row = (id: ConditionId, adv: 'weak' | 'strong' | 'collusion') =>
    report.conditions.find((c) => c.conditionId === id && c.adversary === adv);
  const diag = (id: ConditionId) => report.decoyDiagnostics.find((d) => d.conditionId === id);
  const top1 = (id: ConditionId, adv: 'strong' | 'collusion') => row(id, adv)?.top1GuessRate?.mean;
  const f1 = (id: ConditionId, adv: 'weak' | 'strong' | 'collusion') => row(id, adv)?.f1.mean;
  const label = (id: ConditionId) => `${id} (${CONDITIONS[id].name})`;
  const num = (x: number | undefined) => (x ?? 0).toLocaleString('en-US');
  const fmt = (x: number | undefined) => (x === undefined ? 'n/a' : pct(x));
  const vsChance = (x: number | undefined, k: number) => {
    if (x === undefined) return 'not measured';
    const chance = 1 / k;
    if (Math.abs(x - chance) <= 0.02) return `${pct(x)}, close to chance (1/k = ${pct(chance)})`;
    return x > chance ? `${pct(x)}, above chance (1/k = ${pct(chance)})` : `${pct(x)}, below chance (1/k = ${pct(chance)})`;
  };

  let md = `# RPC Unlinkability Adversary Experiment Report\n\n`;
  md += `**Timestamp:** ${report.timestamp}  \n`;
  md += `**Configuration:** ${report.seedsRun} seeds | ${report.userCount} synthetic users | ${report.sessionsPerUser} sessions/user | ${report.actionsPerSession} actions/session  \n\n`;

  md += `## 1. Headline Results Matrix\n\n`;
  md += `Mean ± standard deviation over seeds. Top-1 Guess Rate is measured over decoy-padded read batches only (column "Padded reads", per seed); "n/a" means the adversary's log holds no padded batch.\n\n`;
  md += `| Condition | Adversary | Pairwise Precision | Pairwise Recall | Pairwise F1 | Adjusted Rand Index (ARI) | Top-1 Guess Rate | Padded reads | Overhead | Failures |\n`;
  md += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

  for (const c of report.conditions) {
    const pStr = `${(c.precision.mean * 100).toFixed(1)}% ± ${(c.precision.stdDev * 100).toFixed(1)}%`;
    const rStr = `${(c.recall.mean * 100).toFixed(1)}% ± ${(c.recall.stdDev * 100).toFixed(1)}%`;
    const f1Str = `${(c.f1.mean * 100).toFixed(1)}% ± ${(c.f1.stdDev * 100).toFixed(1)}%`;
    const ariStr = `${c.ari.mean.toFixed(3)} ± ${c.ari.stdDev.toFixed(3)}`;
    const guessStr = c.top1GuessRate
      ? `${(c.top1GuessRate.mean * 100).toFixed(1)}% ± ${(c.top1GuessRate.stdDev * 100).toFixed(1)}%`
      : 'n/a';
    const ovStr = `${c.overhead.mean.toFixed(2)}x`;
    const failStr = `${c.failures.mean.toFixed(1)}`;

    md += `| **${label(c.conditionId)}** | ${c.adversary} | ${pStr} | ${rStr} | ${f1Str} | ${ariStr} | ${guessStr} | ${c.paddedReads.mean.toFixed(0)} | ${ovStr} | ${failStr} |\n`;
  }

  const dE = diag('E');
  const dE2 = diag('E2');
  const dE2L = diag('E2L');
  const k = CONDITIONS.E.decoyK;

  md += `\n---\n\n`;
  md += `## 2. What the Table Shows\n\n`;
  md += `The weak adversary groups requests by API key or exact source IP. The strong adversary reads one observer's log: the single provider in A-C, the read observer alone in D and E*. It links requests by API key, by non-Tor IP within 15 minutes, by the one address a request names (or the one known sender among several), by a nonce read followed within 60 s by a broadcast from that address, and by identical padded address sets; in a padded batch its top-1 guess is the address it has seen most often. The collusion adversary runs the same heuristics over the merged read, verify and broadcast logs.\n\n`;

  md += `1. **The request names the account.** \`eth_getBalance\` and \`eth_getTransactionCount\` carry the user's address. Tor alone (C) leaves the strong adversary's F1 at ${fmt(f1('C', 'strong'))}, and role split alone (D) at ${fmt(f1('D', 'strong'))} for the read observer and ${fmt(f1('D', 'collusion'))} under collusion.\n\n`;

  if (dE && dE2 && dE2L) {
    md += `2. **How decoys are simulated.** In E, E2 and E2L every balance and nonce read is one JSON-RPC batch of k = ${k} addresses: the real one and ${k - 1} decoys. Decoys come from a pool of background addresses (${num(CONDITIONS.E.decoyPoolSize)} for E and E2, ${num(CONDITIONS.E2L.decoyPoolSize)} for E2L), each of which sends ${dE.decoyBroadcastsEach} background \`eth_sendRawTransaction\` through the broadcast observer during the run. So decoys are senders on the simulated chain, but each sends ${dE.decoyBroadcastsEach} transaction per run where a user sends ${dE2.realObsBroadcast.mean.toFixed(1)}, and a decoy never calls \`eth_estimateGas\`, which a user does ${dE2.realObsVerify.mean.toFixed(1)} times per run. A user's address is named in ${dE2.realObsRead.mean.toFixed(1)} padded reads per run; a decoy is named in the reads of every cohort it belongs to.\n\n`;

    md += `3. **Per-session versus sticky cohorts.** E draws a new decoy cohort each session (the gateway's behaviour before the sticky-cohort change), so a user's padded reads show ${dE.distinctBatchSetsPerUser.mean.toFixed(1)} distinct address sets on average; E2 draws one cohort per account and reuses it (the gateway now), so they show ${dE2.distinctBatchSetsPerUser.mean.toFixed(1)}. The read observer links batches with the same address set: its recall is ${fmt(row('E', 'strong')?.recall.mean)} in E and ${fmt(row('E2', 'strong')?.recall.mean)} in E2. A sticky cohort therefore lets a read node tie all of an account's sessions together as one of ${k} addresses, where a per-session cohort ties only reads within a session. What the sticky cohort stops is intersection: if an observer ties an account's sessions together by other means (a stable IP, as in B, would), intersecting a user's address sets leaves only the real address for ${pct(dE.intersectionIdentifies.mean)} of users in E and ${pct(dE2.intersectionIdentifies.mean)} in E2.\n\n`;

    md += `4. **Which address is real, read observer alone.** Top-1 is ${vsChance(top1('E', 'strong'), k)} in E, ${vsChance(top1('E2', 'strong'), k)} in E2 and ${vsChance(top1('E2L', 'strong'), k)} in E2L. The guess is the most-seen address. With a ${num(CONDITIONS.E.decoyPoolSize)}-address pool, cohorts of different users share decoys (a decoy appears in the reads of ${dE2.usersPerDecoy.mean.toFixed(2)} users on average in E2, ${dE.usersPerDecoy.mean.toFixed(2)} in E), and a shared decoy is read more often than the real address, which pulls the guess off it. With ${num(CONDITIONS.E2L.decoyPoolSize)} senders (${dE2L.usersPerDecoy.mean.toFixed(2)} users per decoy), cohorts rarely overlap, most batches' ${k} addresses are read equally often, and the guess falls to the batch order, which is shuffled.\n\n`;

    const coll = (['E', 'E2', 'E2L'] as ConditionId[]).map((id) => ({ id, t: top1(id, 'collusion'), d: diag(id)! }));
    const above = coll.filter((c) => c.t !== undefined && c.t > 1 / k + 0.02).map((c) => c.id);
    md += `5. **Which address is real, under collusion.** Top-1 is ${coll.map((c) => `${vsChance(c.t, k)} in ${c.id}`).join(', ')}. `;
    md += `Merging the verify and broadcast logs adds the gas estimates and broadcasts that name the real address: per run it is named ${(dE2.realObsRead.mean + dE2.realObsVerify.mean + dE2.realObsBroadcast.mean).toFixed(1)} times in all, a decoy on average ${dE.decoyObsTotal.mean.toFixed(1)} times in E, ${dE2.decoyObsTotal.mean.toFixed(1)} in E2 and ${dE2L.decoyObsTotal.mean.toFixed(1)} in E2L (its reads in every cohort it belongs to, plus its one background transaction). `;
    md += `The real address is named strictly more often than every decoy in its batch in ${coll.map((c) => `${pct(c.d.realStrictlyMostFrequent.mean)} of ${c.id}'s padded reads`).join(', ')}, and the frequency guess follows that. `;
    const e2Low = (top1('E2', 'collusion') ?? 1) <= 1 / k + 0.02;
    md += above.length
      ? `So decoys do not hold the collusion guess to chance in ${above.join(', ')}.` +
        (above.includes('E2L') && e2Low
          ? ` E2 and E2L differ only in pool size: E2 stays low because decoys shared between users' cohorts are read more often than the real address, not because of the cohort design; once cohorts stop overlapping (E2L), the real address's gas-estimate and broadcast records make it the most-seen address in its batch.`
          : '') +
        `\n\n`
      : `No decoy condition's collusion top-1 exceeds chance here.\n\n`;
    md += `   An adversary stronger than the ones run here would do better still: in ${coll.map((c) => `${pct(c.d.verifyIntersectionIdentifies.mean)} (${c.id})`).join(', ')} of padded reads exactly one of the ${k} addresses also appears in the verify observer's \`eth_estimateGas\` log, and it is the real one.` +
      (coll.every((c) => c.d.verifyIntersectionIdentifies.mean > 0.9)
        ? ` Decoy padding hides which address is real from a read node that does not collude; in this simulation it does not survive collusion between the read and verify providers, because gas estimates are not padded.\n\n`
        : `\n\n`);
  }

  md += `6. **Cost.** A padded read names ${k} addresses instead of one but is a single request, so the Overhead column (requests logged per real action, in that adversary's view) does not grow with k; under collusion it includes the background senders' transactions. Bytes sent and RPC compute are not measured.\n\n`;

  md += `---\n\n`;
  md += `## 3. Limitations & Real-World Caveats\n\n`;
  md += `* **Scale and pool size:** ${report.userCount} synthetic users x ${report.sessionsPerUser} sessions x ${report.actionsPerSession} actions per seed, decoys from ${num(CONDITIONS.E.decoyPoolSize)} (E, E2) or ${num(CONDITIONS.E2L.decoyPoolSize)} (E2L) simulated senders. The gateway draws from the senders of Sepolia blocks it fetched (a ring of up to 512, refreshed every 5 minutes), one cohort per account; how often two wallets' cohorts overlap depends on how many wallets draw from the same blocks, which is not modelled: E2 (decoys shared by ${dE2?.usersPerDecoy.mean.toFixed(2)} users on average) and E2L (${dE2L?.usersPerDecoy.mean.toFixed(2)}) are two points on that range.\n`;
  md += `* **Decoy activity:** each background sender sends ${BACKGROUND_TXS_PER_DECOY} transaction per run and does nothing else. Real senders vary in activity. The mock chain answers every address with the same balance and nonce, so response content is not a signal here; on a real chain a decoy's nonce changes when it sends.\n`;
  md += `* **Sessions and restarts:** the gateway keeps a cohort across restarts in a file; the simulation has ${report.sessionsPerUser} sessions per user and no restarts, so E2's cohort is simply kept in memory for the run.\n`;
  md += `* **Tor model:** per-session IP rotation sampled from a ${TOR_EXIT_POOL.length}-node exit pool; the strong adversary does not link on a public Tor exit. Guard pinning and circuit timing are not modelled.\n`;
  md += `* **Adversaries are heuristics, not optimal:** they use no response sizes, no behavioural timing beyond the 60 s nonce-to-broadcast and 15-minute IP windows, and not the gas-estimate intersection of item 5. Synthetic users follow a fixed 10-action rhythm.\n`;
  md += `* **Failures:** the runner does not enable failure injection, so the Failures column is 0 by construction. Latency is on a virtual clock and not reported.\n`;

  return md;
}

// Allow direct CLI execution: node experiments/linkability/runner.ts
if (process.argv[1] && process.argv[1].endsWith('runner.ts')) {
  console.log('[Linkability] Running 10-seed unlinkability experiment...');
  runExperiment().then((report) => {
    console.log(`[Linkability] Finished! Seeds run: ${report.seedsRun}. Results written to results/linkability.json and results/linkability.md`);
  }).catch((err) => {
    console.error('[Linkability] Error:', err);
    process.exit(1);
  });
}

