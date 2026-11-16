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

export type ConditionId = 'A' | 'B' | 'C' | 'D' | 'E';

export interface ConditionConfig {
  id: ConditionId;
  name: string;
  description: string;
  useApiKey: boolean;
  useTor: boolean;
  roleSplit: boolean;
  decoyK: number;
  useJitter: boolean;
}

export interface ConditionMetrics {
  conditionId: ConditionId;
  adversary: 'weak' | 'strong' | 'collusion';
  pairwisePrecision: number;
  pairwiseRecall: number;
  pairwiseF1: number;
  adjustedRandIndex: number;
  top1DecoyGuessRate: number;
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
  top1GuessRate: MetricSummary;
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
}

