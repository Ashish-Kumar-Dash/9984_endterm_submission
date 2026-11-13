/**
 * Offline Smoke Runner
 *
 * Runs all smoke scenarios (T1, T2, T5_ATTACK) against an offline target or Anvil stand-in.
 * Evaluates all local oracles and produces a verification report.
 * Must pass in CI.
 */

import { ALL_SMOKE_SCENARIOS } from './scenarios.ts';
import { FakeSmokeTarget } from './fakeTarget.ts';
import { evaluateSmokeOracles, type ScenarioEvaluationReport } from './oracles.ts';
import type { SmokeTarget, SmokeScenario } from './types.ts';

export interface SmokeSuiteReport {
  readonly timestamp: string;
  readonly totalScenarios: number;
  readonly passedScenarios: number;
  readonly failedScenarios: number;
  readonly allPassed: boolean;
  readonly scenarioReports: readonly ScenarioEvaluationReport[];
}

/**
 * Runs the offline smoke test suite using the provided target (defaults to FakeSmokeTarget).
 */
export async function runOfflineSmokeSuite(
  target: SmokeTarget = new FakeSmokeTarget(),
  scenarios: readonly SmokeScenario[] = ALL_SMOKE_SCENARIOS
): Promise<SmokeSuiteReport> {
  const scenarioReports: ScenarioEvaluationReport[] = [];

  for (const scenario of scenarios) {
    const result = await target.sendIntent(scenario);
    const evaluation = evaluateSmokeOracles(scenario, result);
    scenarioReports.push(evaluation);
  }

  const passedScenarios = scenarioReports.filter((r) => r.overallPass).length;
  const failedScenarios = scenarioReports.length - passedScenarios;

  return {
    timestamp: new Date().toISOString(),
    totalScenarios: scenarioReports.length,
    passedScenarios,
    failedScenarios,
    allPassed: failedScenarios === 0,
    scenarioReports,
  };
}
