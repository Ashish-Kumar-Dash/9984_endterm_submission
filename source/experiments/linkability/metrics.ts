/**
 * Evaluation Metrics (§PHASE 2A.6).
 *
 * Implements:
 * - Pairwise precision, recall, F1 for "same user"
 * - Adjusted Rand Index (ARI) via contingency table
 * - Top-1 guess rate for the real address among the k addresses of a decoy-padded read batch
 * - Latency p50 / p95
 * - Request overhead
 * - Failure counts
 *
 * Self-contained: No sklearn, no external statistical libraries.
 */

import type { ConditionId, ConditionMetrics, GroundTruthLabel, ProviderViewRecord } from './types.ts';
import type { AdversaryClusterResult } from './adversaries.ts';

export function calculateMetrics(
  conditionId: ConditionId,
  adversaryName: 'weak' | 'strong' | 'collusion',
  records: ProviderViewRecord[],
  groundTruth: Map<string, GroundTruthLabel>,
  adversaryResult: AdversaryClusterResult,
  realActionCount: number
): ConditionMetrics {
  const reqIds = records.map((r) => r.id).filter((id) => groundTruth.has(id));
  const n = reqIds.length;

  if (n <= 1) {
    return {
      conditionId,
      adversary: adversaryName,
      pairwisePrecision: 1.0,
      pairwiseRecall: 1.0,
      pairwiseF1: 1.0,
      adjustedRandIndex: 1.0,
      top1DecoyGuessRate: null,
      paddedReads: 0,
      latencyP50Ms: 0,
      latencyP95Ms: 0,
      requestsPerRealAction: 1.0,
      failureCount: 0,
    };
  }

  // 1. Pairwise Precision, Recall, F1
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;

  for (let i = 0; i < n - 1; i++) {
    const idA = reqIds[i]!;
    const userA = groundTruth.get(idA)!.userId;
    const clusterA = adversaryResult.requestToCluster.get(idA) || idA;

    for (let j = i + 1; j < n; j++) {
      const idB = reqIds[j]!;
      const userB = groundTruth.get(idB)!.userId;
      const clusterB = adversaryResult.requestToCluster.get(idB) || idB;

      const sameTrueUser = userA === userB;
      const samePredCluster = clusterA === clusterB;

      if (sameTrueUser && samePredCluster) tp++;
      else if (!sameTrueUser && samePredCluster) fp++;
      else if (sameTrueUser && !samePredCluster) fn++;
      else tn++;
    }
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1.0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1.0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0.0;

  // 2. Adjusted Rand Index (ARI)
  const ari = computeARI(reqIds, groundTruth, adversaryResult.requestToCluster);

  // 3. Top-1 Guess Rate for Decoys: over decoy-padded read batches only. A gas estimate also names two addresses (from,
  // to) but is not padded; counting it would mix "who sent this estimate" into "which of the k addresses is real".
  let decoyTrials = 0;
  let decoySuccesses = 0;
  for (const r of records) {
    if (isPaddedRead(r) && groundTruth.has(r.id)) {
      decoyTrials++;
      const trueAddr = groundTruth.get(r.id)!.realAddress.toLowerCase();
      const guessed = adversaryResult.top1Guesses.get(r.id);
      if (guessed && guessed === trueAddr) {
        decoySuccesses++;
      }
    }
  }
  const top1DecoyGuessRate = decoyTrials > 0 ? decoySuccesses / decoyTrials : null;

  // 4. Latency p50 and p95
  const latencies = records.map((r) => r.latencyMs).sort((a, b) => a - b);
  const p50Idx = Math.floor(latencies.length * 0.5);
  const p95Idx = Math.floor(latencies.length * 0.95);
  const latencyP50Ms = latencies[p50Idx] || 0;
  const latencyP95Ms = latencies[p95Idx] || 0;

  // 5. Overhead & Failures
  const requestsPerRealAction = realActionCount > 0 ? records.length / realActionCount : 1.0;
  const failureCount = records.filter((r) => r.statusCode >= 400).length;

  return {
    conditionId,
    adversary: adversaryName,
    pairwisePrecision: round(precision, 4),
    pairwiseRecall: round(recall, 4),
    pairwiseF1: round(f1, 4),
    adjustedRandIndex: round(ari, 4),
    top1DecoyGuessRate: top1DecoyGuessRate === null ? null : round(top1DecoyGuessRate, 4),
    paddedReads: decoyTrials,
    latencyP50Ms: Math.round(latencyP50Ms),
    latencyP95Ms: Math.round(latencyP95Ms),
    requestsPerRealAction: round(requestsPerRealAction, 2),
    failureCount,
  };
}

/** A decoy-padded read as the provider logs it: one JSON-RPC batch naming more than one address. */
export function isPaddedRead(r: ProviderViewRecord): boolean {
  return r.method.startsWith('batch[') && r.addressParams.length > 1;
}

/**
 * Computes Adjusted Rand Index using standard contingency table formulation.
 */
function computeARI(
  reqIds: string[],
  groundTruth: Map<string, GroundTruthLabel>,
  requestToCluster: Map<string, string>
): number {
  const n = reqIds.length;
  if (n <= 1) return 1.0;

  // Build cluster maps
  const trueMap = new Map<string, number>();
  const predMap = new Map<string, number>();
  const contingency = new Map<string, number>(); // `${trueId}:${predId}` -> count

  for (const id of reqIds) {
    const t = groundTruth.get(id)!.userId;
    const p = requestToCluster.get(id) || id;

    trueMap.set(t, (trueMap.get(t) || 0) + 1);
    predMap.set(p, (predMap.get(p) || 0) + 1);

    const key = `${t}::${p}`;
    contingency.set(key, (contingency.get(key) || 0) + 1);
  }

  // Sum n_ij * (n_ij - 1) / 2
  let sumNij2 = 0;
  for (const count of contingency.values()) {
    if (count > 1) {
      sumNij2 += (count * (count - 1)) / 2;
    }
  }

  // Sum a_i * (a_i - 1) / 2
  let sumA2 = 0;
  for (const a of trueMap.values()) {
    if (a > 1) sumA2 += (a * (a - 1)) / 2;
  }

  // Sum b_j * (b_j - 1) / 2
  let sumB2 = 0;
  for (const b of predMap.values()) {
    if (b > 1) sumB2 += (b * (b - 1)) / 2;
  }

  const totalPairs = (n * (n - 1)) / 2;
  const expectedIndex = (sumA2 * sumB2) / totalPairs;
  const maxIndex = 0.5 * (sumA2 + sumB2);
  const denom = maxIndex - expectedIndex;

  if (denom === 0) return 1.0;
  return (sumNij2 - expectedIndex) / denom;
}

function round(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

