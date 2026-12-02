/**
 * Linkability Experiment Type Definitions (§PHASE 2A)
 *
 * CRITICAL INVARIANT:
 * ProviderViewRecord models what an adversary observing the RPC provider's access logs sees.
 * It contains NO ground-truth label fields (no userId, no sessionId, no isDecoy).
 * Ground-truth labels are kept in a strictly segregated GroundTruthLabel store.
 */

export interface ProviderViewRecord {
  id: string;
  timestamp: number;
  sourceIp: string;
  apiKey?: string;
  method: string;
  addressParams: string[];
  responseSizeBytes: number;
  latencyMs: number;
  statusCode: number;
  error?: string;
}

export interface GroundTruthLabel {
  requestId: string;
  userId: string;
  sessionId: string;
  isDecoy: boolean;
  realAddress: string;
}

export type ConditionId = 'A' | 'B' | 'C' | 'D' | 'E' | 'E2' | 'E2L';

export interface ConditionConfig {
  id: ConditionId;
  name: string;
  description: string;
  useApiKey: boolean;
  useTor: boolean;
  roleSplit: boolean;
  decoyK: number;
  /**
   * How a user's k-1 decoys are drawn. 'per-session': a new cohort each session (the gateway before e7a9c7a drew one per
   * account connect). 'per-account': one cohort per account, reused for every padded read in every session (the gateway
   * since e7a9c7a, which persists it across restarts).
   */
  decoyCohort?: 'per-session' | 'per-account';
  /** Number of background senders decoys are drawn from (each sends one transaction during the run). */
  decoyPoolSize?: number;
  useJitter: boolean;
}

export interface ConditionMetrics {
  conditionId: ConditionId;
  adversary: 'weak' | 'strong' | 'collusion';
  pairwisePrecision: number;
  pairwiseRecall: number;
  pairwiseF1: number;
  adjustedRandIndex: number;
  /** Share of decoy-padded read batches whose real address is the adversary's top guess; null when there are none. */
  top1DecoyGuessRate: number | null;
  /** Decoy-padded read batches the top-1 rate is measured over. */
  paddedReads: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  requestsPerRealAction: number;
  failureCount: number;
}

export interface SeedRunSummary {
  seed: number;
  results: ConditionMetrics[];
}

export interface MetricSummary {
  mean: number;
  stdDev: number;
}

export interface AggregatedConditionReport {
  conditionId: ConditionId;
  conditionName: string;
  adversary: 'weak' | 'strong' | 'collusion';
  precision: MetricSummary;
  recall: MetricSummary;
  f1: MetricSummary;
  ari: MetricSummary;
  /** null when the condition has no decoy-padded reads in this adversary's view. */
  top1GuessRate: MetricSummary | null;
  paddedReads: MetricSummary;
  latencyP50: MetricSummary;
  latencyP95: MetricSummary;
  overhead: MetricSummary;
  failures: MetricSummary;
}

export interface ExperimentReport {
  timestamp: string;
  seedsRun: number;
  userCount: number;
  sessionsPerUser: number;
  actionsPerSession: number;
  conditions: AggregatedConditionReport[];
  decoyDiagnostics: DecoyDiagnostics[];
}

/**
 * Evaluation-side counts (computed with ground truth, never shown to an adversary) that explain the decoy rows: how
 * often the merged logs of all observers name a real address versus a decoy.
 */
export interface DecoyDiagnostics {
  conditionId: ConditionId;
  decoyK: number;
  decoyPoolSize: number;
  /** Records naming a user's real address, per user, by observer role. */
  realObsRead: MetricSummary;
  realObsVerify: MetricSummary;
  realObsBroadcast: MetricSummary;
  /** Records naming a decoy address, per decoy that was used at least once (all observers). */
  decoyObsTotal: MetricSummary;
  /** Background transactions each decoy sends during the run. */
  decoyBroadcastsEach: number;
  /** Distinct users whose padded reads include a given decoy, per decoy used. */
  usersPerDecoy: MetricSummary;
  /** Distinct k-address sets among one user's padded reads. */
  distinctBatchSetsPerUser: MetricSummary;
  /** Share of padded reads in which the real address is named strictly more often than every decoy in its batch. */
  realStrictlyMostFrequent: MetricSummary;
  /** Share of users whose padded-read address sets, intersected across all their batches, leave only the real address. */
  intersectionIdentifies: MetricSummary;
  /** Share of padded reads in which exactly one batch address also appears in the verify observer's eth_estimateGas logs, and it is the real one. */
  verifyIntersectionIdentifies: MetricSummary;
}

