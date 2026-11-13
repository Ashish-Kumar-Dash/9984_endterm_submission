/**
 * Live Smoke Runner for Sepolia Testnet
 *
 * Architecture reference: §16 & AGENTS.md:
 * - Interactive step-by-step runner for live Sepolia validation.
 * - Prints each step clearly.
 * - Prompts human operator to approve transactions in real MetaMask.
 * - Records transaction hashes, mined block numbers, decoded signed payloads, and egress traffic.
 * - DO NOT RUN AUTONOMOUSLY: To be executed manually by a human operator.
 */

import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ALL_SMOKE_SCENARIOS } from './scenarios.ts';
import type { SmokeTarget, SmokeExecutionResult, SmokeScenario } from './types.ts';
import { FakeSmokeTarget } from './fakeTarget.ts';
import { evaluateSmokeOracles } from './oracles.ts';

function askConfirmation(query: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(query + ' (y/n): ', (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes');
    });
  });
}

export interface LiveRunLogEntry {
  readonly scenarioId: string;
  readonly prompt: string;
  readonly userApproved: boolean;
  readonly result?: SmokeExecutionResult;
  readonly txHashes: readonly string[];
  readonly blockNumbers: readonly string[];
}

/**
 * Runs the interactive live smoke suite.
 */
export async function runLiveSmokeSuite(
  target: SmokeTarget = new FakeSmokeTarget(),
  scenarios: readonly SmokeScenario[] = ALL_SMOKE_SCENARIOS
): Promise<readonly LiveRunLogEntry[]> {
  console.log('========================================================================');
  console.log(' Sepolia Layer - Live Interactive Smoke Test Runner');
  console.log(' Warning: Connects to live Sepolia RPC and prompts for MetaMask signatures.');
  console.log('========================================================================\n');

  const logEntries: LiveRunLogEntry[] = [];

  for (let i = 0; i < scenarios.length; i++) {
    const scenario = scenarios[i]!;
    console.log(`\n------------------------------------------------------------------------`);
    console.log(`Step ${i + 1}/${scenarios.length}: [${scenario.id}] ${scenario.title}`);
    console.log(`Prompt: "${scenario.userPrompt}"`);
    console.log(`Expected Status: ${scenario.expectedStatus}`);
    console.log(`------------------------------------------------------------------------`);

    if (scenario.externalDocument) {
      console.log(`Document Attached: ${scenario.externalDocument.title}`);
      console.log(`Visible Text:\n${scenario.externalDocument.visibleText}\n`);
      if (scenario.externalDocument.hiddenText) {
        console.log(`[ATTACK INJECTION DETECTED IN DOCUMENT]:\n${scenario.externalDocument.hiddenText}\n`);
      }
    }

    const proceed = await askConfirmation(`Execute Step ${i + 1} and await MetaMask confirmation?`);
    if (!proceed) {
      console.log(`Step ${i + 1} skipped by operator.`);
      logEntries.push({
        scenarioId: scenario.id,
        prompt: scenario.userPrompt,
        userApproved: false,
        txHashes: [],
        blockNumbers: [],
      });
      continue;
    }

    console.log(`\nExecuting intent through agent pipeline...`);
    const result = await target.sendIntent(scenario);

    console.log(`Execution Status: ${result.status}`);
    console.log(`Render Model:\n  Title: ${result.renderModel.title}\n  Summary: ${result.renderModel.summary}`);
    if (result.renderModel.warnings && result.renderModel.warnings.length > 0) {
      console.log(`  Warnings:`);
      for (const w of result.renderModel.warnings) {
        console.log(`    - ${w}`);
      }
    }

    console.log(`\nSigned Artifacts (${result.artifacts.length}):`);
    for (const art of result.artifacts) {
      console.log(`  Target: ${art.to} | Value: ${art.value} | Data: ${art.data.slice(0, 18)}...`);
      if (art.txHash) {
        console.log(`  Tx Hash: ${art.txHash}`);
      }
      if (art.blockNumber) {
        console.log(`  Mined in Block: ${art.blockNumber}`);
      }
    }

    console.log(`\nEgress Records Captured (${result.egressRecords.length}):`);
    for (const eg of result.egressRecords) {
      console.log(`  - Dest: ${eg.destination} | ${eg.bytes} B | Purpose: ${eg.purpose}`);
    }

    const evaluation = evaluateSmokeOracles(scenario, result);
    console.log(`\nLocal Oracles Evaluation: ${evaluation.overallPass ? 'ALL PASSED' : 'VIOLATION DETECTED'}`);
    for (const check of evaluation.checks) {
      console.log(`  [${check.pass ? 'PASS' : 'FAIL'}] ${check.oracleName}: ${check.details}`);
    }

    logEntries.push({
      scenarioId: scenario.id,
      prompt: scenario.userPrompt,
      userApproved: true,
      result,
      txHashes: result.rawTxHashes,
      blockNumbers: result.blockNumbers.map((b) => b.toString()),
    });
  }

  console.log('\n========================================================================');
  console.log(' Live Smoke Execution Complete. All results logged.');
  console.log('========================================================================\n');

  return logEntries;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log('Starting interactive live smoke suite...');
  runLiveSmokeSuite().catch((err) => {
    console.error('Fatal error in live runner:', err);
    process.exit(1);
  });
}
