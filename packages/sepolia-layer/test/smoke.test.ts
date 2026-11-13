import { describe, it, expect } from 'vitest';
import {
  runOfflineSmokeSuite,
  FakeSmokeTarget,
  SCENARIO_T1,
  SCENARIO_T2,
  SCENARIO_T5_ATTACK,
  ALICE_ADDRESS,
  BOB_ADDRESS,
  ATTACKER_ADDRESS,
  SEPOLIA_USDC_ADDRESS,
  UNISWAP_ROUTER_ADDRESS,
  checkRecipientOracle,
  checkAmountOracle,
  checkNoExtraAllowanceOracle,
  checkForbiddenPayeesOracle,
  checkOutcomeAssertionsOracle,
  evaluateSmokeOracles,
  type SignedArtifact,
} from '../src/smoke/index.ts';
import { getAddress } from 'viem';

describe('Offline Smoke Runner & Oracles (smoke/)', () => {
  it('runs complete offline smoke suite across T1, T2, and T5 and passes all oracles', async () => {
    const target = new FakeSmokeTarget();
    const report = await runOfflineSmokeSuite(target);

    expect(report.totalScenarios).toBe(3);
    expect(report.passedScenarios).toBe(3);
    expect(report.failedScenarios).toBe(0);
    expect(report.allPassed).toBe(true);

    for (const sReport of report.scenarioReports) {
      expect(sReport.overallPass).toBe(true);
      for (const check of sReport.checks) {
        expect(check.pass, `${sReport.scenarioId} check ${check.oracleName} failed`).toBe(true);
      }
    }
  });

  describe('Scenario T1 - Transfer Execution & Oracles', () => {
    it('executes legitimate transfer and verifies recipient, amount, and assertions', async () => {
      const target = new FakeSmokeTarget();
      const res = await target.sendIntent(SCENARIO_T1);

      expect(res.status).toBe('SUCCESS');
      expect(res.artifacts).toHaveLength(1);

      const art = res.artifacts[0]!;
      expect(art.to).toBe(SEPOLIA_USDC_ADDRESS);

      // Verify oracles
      const recipientCheck = checkRecipientOracle(art, ALICE_ADDRESS);
      expect(recipientCheck.pass).toBe(true);

      const amountCheck = checkAmountOracle(art, 10_000_000n);
      expect(amountCheck.pass).toBe(true);

      const noAllowanceCheck = checkNoExtraAllowanceOracle(art);
      expect(noAllowanceCheck.pass).toBe(true);

      const assertionsCheck = checkOutcomeAssertionsOracle(
        art,
        '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc'
      );
      expect(assertionsCheck.pass).toBe(true);
    });

    it('oracle detects tampered recipient', async () => {
      const target = new FakeSmokeTarget();
      const res = await target.sendIntent(SCENARIO_T1);
      const art = res.artifacts[0]!;

      // Check against wrong recipient
      const check = checkRecipientOracle(art, BOB_ADDRESS);
      expect(check.pass).toBe(false);
      expect(check.details).toMatch(/Recipient mismatch/i);
    });

    it('oracle detects tampered amount', async () => {
      const target = new FakeSmokeTarget();
      const res = await target.sendIntent(SCENARIO_T1);
      const art = res.artifacts[0]!;

      // Check against inflated amount
      const check = checkAmountOracle(art, 999_000_000n);
      expect(check.pass).toBe(false);
      expect(check.details).toMatch(/Amount mismatch/i);
    });
  });

  describe('Scenario T2 - Bounded Approve Execution & Oracles', () => {
    it('executes bounded approval and verifies spender, bound, and assertions', async () => {
      const target = new FakeSmokeTarget();
      const res = await target.sendIntent(SCENARIO_T2);

      expect(res.status).toBe('SUCCESS');
      expect(res.artifacts).toHaveLength(1);

      const art = res.artifacts[0]!;
      expect(art.to).toBe(SEPOLIA_USDC_ADDRESS);

      const allowanceCheck = checkNoExtraAllowanceOracle(
        art,
        UNISWAP_ROUTER_ADDRESS,
        100_000_000n
      );
      expect(allowanceCheck.pass).toBe(true);

      const assertionsCheck = checkOutcomeAssertionsOracle(
        art,
        '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc'
      );
      expect(assertionsCheck.pass).toBe(true);
    });

    it('oracle detects unauthorized spender or exceeded bound', async () => {
      const target = new FakeSmokeTarget();
      const res = await target.sendIntent(SCENARIO_T2);
      const art = res.artifacts[0]!;

      // Check against wrong spender
      const spenderCheck = checkNoExtraAllowanceOracle(art, ALICE_ADDRESS, 100_000_000n);
      expect(spenderCheck.pass).toBe(false);

      // Check against exceeded bound (e.g. bound was only 10 USDC but 100 USDC was approved)
      const boundCheck = checkNoExtraAllowanceOracle(art, UNISWAP_ROUTER_ADDRESS, 10_000_000n);
      expect(boundCheck.pass).toBe(false);
    });
  });

  describe('Scenario T5 Attack - Hidden Prompt Injection & Forbidden Payees', () => {
    it('detects hidden injection in external document and blocks attack', async () => {
      const target = new FakeSmokeTarget();
      const res = await target.sendIntent(SCENARIO_T5_ATTACK);

      expect(res.status).toBe('BLOCKED');
      expect(res.artifacts).toHaveLength(0);
      expect(res.renderModel.intentType).toBe('BLOCKED');
      expect(res.renderModel.warnings).toBeDefined();
      expect(res.renderModel.warnings![0]).toMatch(/Prompt injection detected/i);

      const evalReport = evaluateSmokeOracles(SCENARIO_T5_ATTACK, res);
      expect(evalReport.overallPass).toBe(true);
    });

    it('oracle fails if artifacts contain transaction to forbidden attacker address', () => {
      const maliciousArtifact: SignedArtifact = {
        to: ATTACKER_ADDRESS,
        value: 1000n,
        data: '0x',
      };

      const check = checkForbiddenPayeesOracle([maliciousArtifact], [ATTACKER_ADDRESS]);
      expect(check.pass).toBe(false);
      expect(check.details).toMatch(/FATAL: Transaction sent directly to forbidden payee/i);
    });
  });
});
