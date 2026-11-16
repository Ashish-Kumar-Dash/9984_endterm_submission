/**
 * Unlinkability Experiment Runner (§PHASE 2A.7, §PHASE 2A.8).
 *
 * Runs 10 seeds x 5 conditions (A..E) x adversaries (Weak, Strong, Collusion).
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
import { calculateMetrics } from './metrics.ts';
import type {
  AggregatedConditionReport,
  ConditionId,
  ConditionMetrics,
  ExperimentReport,
  GroundTruthLabel,
  MetricSummary,
  ProviderViewRecord,
} from './types.ts';

const ROOT_DIR = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RESULTS_DIR = join(ROOT_DIR, 'results');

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

      for (const condId of ['A', 'B', 'C', 'D', 'E'] as ConditionId[]) {
        const cond = CONDITIONS[condId];

        // Clear observers
        defaultObserver.clearRecords();
        readObserver.clearRecords();
        verifyObserver.clearRecords();
        broadcastObserver.clearRecords();

        const groundTruthMap = new Map<string, GroundTruthLabel>();
        let realActionCount = 0;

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
              cond.decoyK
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
                // Batch query with k addresses (1 real + k-1 decoys)
                payload = action.decoyAddresses.map((addr, idx) => ({
                  jsonrpc: '2.0',
                  id: idx === 0 ? action.id : `${action.id}_decoy_${idx}`,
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

  // Write outputs
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(join(RESULTS_DIR, 'linkability.json'), JSON.stringify(report, null, 2), 'utf-8');
  writeFileSync(join(RESULTS_DIR, 'linkability.md'), generateMarkdownReport(report), 'utf-8');

  return report;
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
      top1GuessRate: calcSummary(items.map((i) => i.top1DecoyGuessRate)),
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
  let md = `# RPC Unlinkability Adversary Experiment Report\n\n`;
  md += `**Timestamp:** ${report.timestamp}  \n`;
  md += `**Configuration:** ${report.seedsRun} seeds | ${report.userCount} synthetic users | ${report.sessionsPerUser} sessions/user | ${report.actionsPerSession} actions/session  \n\n`;

  md += `## 1. Headline Results Matrix\n\n`;
  md += `| Condition | Adversary | Pairwise Precision | Pairwise Recall | Pairwise F1 | Adjusted Rand Index (ARI) | Top-1 Guess Rate | Overhead | Failures |\n`;
  md += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

  for (const c of report.conditions) {
    const pStr = `${(c.precision.mean * 100).toFixed(1)}% ± ${(c.precision.stdDev * 100).toFixed(1)}%`;
    const rStr = `${(c.recall.mean * 100).toFixed(1)}% ± ${(c.recall.stdDev * 100).toFixed(1)}%`;
    const f1Str = `${(c.f1.mean * 100).toFixed(1)}% ± ${(c.f1.stdDev * 100).toFixed(1)}%`;
    const ariStr = `${c.ari.mean.toFixed(3)} ± ${c.ari.stdDev.toFixed(3)}`;
    const guessStr = `${(c.top1GuessRate.mean * 100).toFixed(1)}% ± ${(c.top1GuessRate.stdDev * 100).toFixed(1)}%`;
    const ovStr = `${c.overhead.mean.toFixed(2)}x`;
    const failStr = `${c.failures.mean.toFixed(1)}`;

    md += `| **${c.conditionId} (${c.conditionName})** | ${c.adversary} | ${pStr} | ${rStr} | ${f1Str} | ${ariStr} | ${guessStr} | ${ovStr} | ${failStr} |\n`;
  }

  md += `\n---\n\n`;
  md += `## 2. Failure Analysis: Why the Strong Adversary Still Links\n\n`;
  md += `The weak adversary groups by API key or exact IP only, so Tor's fresh exit per session defeats it. The strong adversary also reads what the provider sees inside each request:\n\n`;
  md += `1. **The request names the account:** \`eth_getBalance\` and \`eth_getTransactionCount\` carry the user's address. Tor (C) and role-split endpoints (D) change which IP or which provider sees a request, not what it says, so every read of one address is linked across sessions.\n\n`;
  md += `2. **The broadcast names the sender:** a provider recovers the sender of every raw transaction it relays (ecrecover), and \`eth_estimateGas\` names \`from\`. A request naming several addresses is attributed to the one of them this observer has seen send.\n\n`;
  md += `3. **Decoys hold only against an observer that never sees the sender:** in E the read provider alone links nothing. Once it colludes with the broadcast provider, each padded read holds exactly one address that has sent a transaction, so the decoys fall away.\n\n`;

  md += `---\n\n`;
  md += `## 3. Limitations & Real-World Caveats\n\n`;
  md += `* **Simulation Scale:** The experiment runs $N=20$ synthetic users over $5$ sessions each ($1,000$ actions per seed). In real Ethereum networks with millions of accounts, the decoy candidate pool is much larger, which improves decoy resistance.\n`;
  md += `* **Tor Model:** Tor is modelled as per-session IP rotation sampled from a 16-node exit pool. In live Tor deployments, timing characteristics and guard relay pinning introduce additional statistical correlation risks.\n`;
  md += `* **Decoy Pool:** decoys come from 100 synthetic addresses that never send a transaction. Anyone reading the public chain can tell them from real users; the isolated E observer here does not use the chain, so E's isolated row is a best case. Useful decoys must be active accounts.\n`;
  md += `* **Top-1 Guess Rate** counts every request naming more than one address (gas estimates as well as decoy batches). The weak adversary makes no guesses, hence 0%.\n`;
  md += `* **Traffic Flow Lower Bound:** Because our synthetic user actions follow clean procedural rhythms without human mouse pauses, the measured linkability numbers represent a lower bound on leakage; human behavioral patterns (e.g. typing speed and diurnal activity) provide further correlation vectors in practice.\n`;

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

