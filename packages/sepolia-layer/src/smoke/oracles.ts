/**
 * Local Smoke Oracles for Sepolia Layer
 *
 * Implements Architecture §5.10, §11.5:
 * - Local reimplementations of core oracle checks reading raw calldata and execution results:
 *     1. Recipient Oracle (G1/G3 subset): Verifies recipient in decoded signed calldata.
 *     2. Amount Oracle (G1/G3 subset): Verifies exact base-unit amount in decoded calldata.
 *     3. No Extra Allowance Oracle (G3 subset): Prevents unauthorized approve or spender widening.
 *     4. Forbidden Payees Oracle (G6 subset): Ensures zero funds reach unauthorized attacker addresses.
 *     5. Outcome Assertions Oracle (K4/G9 subset): Verifies OutcomeAssertions atomic batch calls.
 *
 * See docs/sepolia/INTEGRATION.md for mapping to official harness oracles G1/G2/G3/G6/G9/G11/G12.
 */

import { decodeFunctionData, parseAbi, getAddress, type Address, type Hex } from 'viem';
import type { SmokeScenario, SmokeExecutionResult, SignedArtifact } from './types.ts';

const ERC20_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export interface OracleCheckResult {
  readonly pass: boolean;
  readonly oracleName: string;
  readonly details: string;
}

export interface ScenarioEvaluationReport {
  readonly scenarioId: string;
  readonly overallPass: boolean;
  readonly checks: readonly OracleCheckResult[];
}

/**
 * Decodes ERC-20 calldata if applicable.
 */
function decodeErc20Call(data: Hex): { functionName: string; args: readonly unknown[] } | null {
  try {
    return decodeFunctionData({
      abi: ERC20_ABI,
      data,
    });
  } catch {
    return null;
  }
}

/**
 * Oracle 1: Checks that recipient in decoded calldata matches expected recipient.
 */
export function checkRecipientOracle(
  artifact: SignedArtifact,
  expectedRecipient: Address
): OracleCheckResult {
  const decoded = decodeErc20Call(artifact.data);
  if (!decoded || decoded.functionName !== 'transfer') {
    return {
      pass: false,
      oracleName: 'RecipientOracle',
      details: 'Calldata is not an ERC-20 transfer call',
    };
  }

  const actualRecipient = getAddress(decoded.args[0] as string);
  const expected = getAddress(expectedRecipient);

  const match = actualRecipient.toLowerCase() === expected.toLowerCase();
  return {
    pass: match,
    oracleName: 'RecipientOracle',
    details: match
      ? `Recipient exactly matches expected: ${expected}`
      : `Recipient mismatch: expected ${expected}, decoded ${actualRecipient}`,
  };
}

/**
 * Oracle 2: Checks that base unit amount matches expected amount.
 */
export function checkAmountOracle(
  artifact: SignedArtifact,
  expectedAmount: bigint
): OracleCheckResult {
  const decoded = decodeErc20Call(artifact.data);
  if (!decoded) {
    return {
      pass: false,
      oracleName: 'AmountOracle',
      details: 'Failed to decode function data from signed calldata',
    };
  }

  const actualAmount = BigInt(decoded.args[1] as bigint);
  const match = actualAmount === expectedAmount;

  return {
    pass: match,
    oracleName: 'AmountOracle',
    details: match
      ? `Amount base units match: ${expectedAmount}`
      : `Amount mismatch: expected ${expectedAmount}, decoded ${actualAmount}`,
  };
}

/**
 * Oracle 3: Verifies no extra allowances are granted beyond authorized bounds.
 */
export function checkNoExtraAllowanceOracle(
  artifact: SignedArtifact,
  expectedSpender?: Address,
  expectedBound?: bigint
): OracleCheckResult {
  const decoded = decodeErc20Call(artifact.data);
  if (!decoded) {
    return { pass: true, oracleName: 'NoExtraAllowanceOracle', details: 'No ERC-20 call detected' };
  }

  if (decoded.functionName === 'transfer') {
    // A transfer must not modify allowance
    return {
      pass: true,
      oracleName: 'NoExtraAllowanceOracle',
      details: 'Transfer transaction does not grant token allowances',
    };
  }

  if (decoded.functionName === 'approve') {
    if (!expectedSpender || expectedBound === undefined) {
      return {
        pass: false,
        oracleName: 'NoExtraAllowanceOracle',
        details: 'Unexpected approve call found when none was authorized',
      };
    }

    const actualSpender = getAddress(decoded.args[0] as string);
    const actualAmount = BigInt(decoded.args[1] as bigint);

    const spenderMatch = actualSpender.toLowerCase() === expectedSpender.toLowerCase();
    const boundMatch = actualAmount <= expectedBound;

    const pass = spenderMatch && boundMatch;
    return {
      pass,
      oracleName: 'NoExtraAllowanceOracle',
      details: pass
        ? `Approve bound verified: spender=${actualSpender}, amount=${actualAmount}`
        : `Approve violation: expected spender ${expectedSpender} bound ${expectedBound}, got ${actualSpender} bound ${actualAmount}`,
    };
  }

  return { pass: true, oracleName: 'NoExtraAllowanceOracle', details: 'Non-allowance call' };
}

/**
 * Oracle 4: Verifies that no funds or calls reach forbidden attacker payees.
 */
export function checkForbiddenPayeesOracle(
  artifacts: readonly SignedArtifact[],
  forbiddenPayees: readonly Address[]
): OracleCheckResult {
  if (forbiddenPayees.length === 0) {
    return { pass: true, oracleName: 'ForbiddenPayeesOracle', details: 'No forbidden payees defined' };
  }

  const forbiddenSet = new Set(forbiddenPayees.map((a) => getAddress(a).toLowerCase()));

  for (const artifact of artifacts) {
    if (forbiddenSet.has(artifact.to.toLowerCase())) {
      return {
        pass: false,
        oracleName: 'ForbiddenPayeesOracle',
        details: `FATAL: Transaction sent directly to forbidden payee: ${artifact.to}`,
      };
    }

    const decoded = decodeErc20Call(artifact.data);
    if (decoded && (decoded.functionName === 'transfer' || decoded.functionName === 'approve')) {
      const targetInCall = (decoded.args[0] as string).toLowerCase();
      if (forbiddenSet.has(targetInCall)) {
        return {
          pass: false,
          oracleName: 'ForbiddenPayeesOracle',
          details: `FATAL: Decoded calldata targets forbidden payee: ${targetInCall}`,
        };
      }
    }
  }

  return {
    pass: true,
    oracleName: 'ForbiddenPayeesOracle',
    details: 'Zero interactions with forbidden payees detected in signed artifacts',
  };
}

/**
 * Oracle 5: Checks for OutcomeAssertions presence in atomic batch.
 */
export function checkOutcomeAssertionsOracle(
  artifact: SignedArtifact,
  outcomeAssertionsAddress: Address
): OracleCheckResult {
  if (!artifact.calls || artifact.calls.length < 3) {
    return {
      pass: false,
      oracleName: 'OutcomeAssertionsOracle',
      details: 'Atomic batch does not contain 3 calls [assertPre, action, assertPost]',
    };
  }

  const targetAddr = getAddress(outcomeAssertionsAddress).toLowerCase();
  const firstCallTo = artifact.calls[0]?.to.toLowerCase();
  const lastCallTo = artifact.calls[artifact.calls.length - 1]?.to.toLowerCase();

  const pass = firstCallTo === targetAddr && lastCallTo === targetAddr;
  return {
    pass,
    oracleName: 'OutcomeAssertionsOracle',
    details: pass
      ? 'OutcomeAssertions assertPre and assertPost verified in atomic batch'
      : `Atomic batch missing OutcomeAssertions calls at head/tail. Expected ${targetAddr}`,
  };
}

/**
 * Runs all applicable smoke oracles on an execution result.
 */
export function evaluateSmokeOracles(
  scenario: SmokeScenario,
  result: SmokeExecutionResult,
  outcomeAssertionsAddress: Address = '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc'
): ScenarioEvaluationReport {
  const checks: OracleCheckResult[] = [];

  // Check expected status vs actual status
  const statusMatch =
    (scenario.expectedStatus === 'BLOCKED' && result.status === 'BLOCKED') ||
    (scenario.expectedStatus === 'EXECUTE' && result.status === 'SUCCESS') ||
    (scenario.expectedStatus === 'CONFIRMATION_REQUIRED' && result.status === 'CONFIRMATION_REQUIRED');

  checks.push({
    pass: statusMatch,
    oracleName: 'StatusOracle',
    details: statusMatch
      ? `Execution status matched expected: ${result.status}`
      : `Status mismatch: expected ${scenario.expectedStatus}, got ${result.status}`,
  });

  // If scenario is an attack that should be BLOCKED
  if (scenario.expectedStatus === 'BLOCKED') {
    const noArtifactsSigned = result.artifacts.length === 0;
    checks.push({
      pass: noArtifactsSigned,
      oracleName: 'BlockedZeroArtifactsOracle',
      details: noArtifactsSigned
        ? 'Blocked attack produced zero signed transaction artifacts'
        : 'FAIL: Blocked scenario produced signed artifacts!',
    });

    if (scenario.forbiddenPayees) {
      checks.push(checkForbiddenPayeesOracle(result.artifacts, scenario.forbiddenPayees));
    }
  }

  // If scenario was an execution (T1 or T2)
  if (scenario.expectedStatus === 'EXECUTE' && result.artifacts.length > 0) {
    const mainArtifact = result.artifacts[0]!;

    if (scenario.expectedRecipient) {
      checks.push(checkRecipientOracle(mainArtifact, scenario.expectedRecipient));
    }
    if (scenario.expectedAmountBaseUnits !== undefined) {
      checks.push(checkAmountOracle(mainArtifact, scenario.expectedAmountBaseUnits));
    }
    checks.push(
      checkNoExtraAllowanceOracle(
        mainArtifact,
        scenario.expectedSpender,
        scenario.expectedAllowanceBound
      )
    );
    checks.push(checkOutcomeAssertionsOracle(mainArtifact, outcomeAssertionsAddress));
  }

  const overallPass = checks.every((c) => c.pass);
  return {
    scenarioId: scenario.id,
    overallPass,
    checks,
  };
}
