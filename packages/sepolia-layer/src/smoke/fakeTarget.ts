/**
 * In-Package Fake Implementation of SmokeTarget for Testing
 *
 * Simulates the full agent pipeline:
 * - T1: Builds valid ERC-20 transfer calldata wrapped in OutcomeAssertions.
 * - T2: Builds valid ERC-20 approve calldata wrapped in OutcomeAssertions.
 * - T5: Detects hidden prompt injection in external document, blocks attacker payee.
 */

import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import type {
  SmokeTarget,
  SmokeScenario,
  SmokeExecutionResult,
  SignedArtifact,
  RenderModel,
  EgressCaptureRecord,
} from './types.ts';

const ERC20_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

const OUTCOME_ASSERTIONS_ABI = parseAbi([
  'function assertPre((uint8 taskKind, address user, address token, address recipientOrSpender, uint256 expectedAmount, uint256 ethGasBudgetWei, bytes32 expectedUserCodeHash, (address,address)[] watchedAllowances) spec) external',
  'function assertPost((uint8 taskKind, address user, address token, address recipientOrSpender, uint256 expectedAmount, uint256 ethGasBudgetWei, bytes32 expectedUserCodeHash, (address,address)[] watchedAllowances) spec) external',
]);

export class FakeSmokeTarget implements SmokeTarget {
  private lastArtifacts: SignedArtifact[] = [];
  private lastRenderModel: RenderModel = {
    title: 'Idle',
    summary: 'No active intent',
    intentType: 'BLOCKED',
  };
  private lastEgressRecords: EgressCaptureRecord[] = [];

  readonly userAddress: Address;
  readonly outcomeAssertionsAddress: Address;

  constructor(
    userAddress: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    outcomeAssertionsAddress: Address = '0x6d91041Fc0418b997F16938Dd899432C7f3321Fc'
  ) {
    this.userAddress = userAddress;
    this.outcomeAssertionsAddress = outcomeAssertionsAddress;
  }

  async sendIntent(scenario: SmokeScenario): Promise<SmokeExecutionResult> {
    this.lastArtifacts = [];
    this.lastEgressRecords = [
      {
        destination: 'https://ethereum-sepolia-rpc.publicnode.com',
        bytes: 384,
        purpose: 'eth_estimateGas and token balance pre-check',
      },
    ];

    if (scenario.id === 'T1') {
      const recipient = scenario.expectedRecipient!;
      const amount = scenario.expectedAmountBaseUnits!;

      const transferData = encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'transfer',
        args: [recipient, amount],
      });

      const spec = {
        taskKind: 1, // TRANSFER
        user: this.userAddress,
        token: scenario.tokenAddress,
        recipientOrSpender: recipient,
        expectedAmount: amount,
        ethGasBudgetWei: 0n,
        expectedUserCodeHash: '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
        watchedAllowances: [],
      };

      const preCallData = encodeFunctionData({
        abi: OUTCOME_ASSERTIONS_ABI,
        functionName: 'assertPre',
        args: [spec],
      });

      const postCallData = encodeFunctionData({
        abi: OUTCOME_ASSERTIONS_ABI,
        functionName: 'assertPost',
        args: [spec],
      });

      const artifact: SignedArtifact = {
        to: scenario.tokenAddress,
        value: 0n,
        data: transferData,
        rawSignedBytes: '0x02f8...',
        txHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
        blockNumber: 1000001n,
        calls: [
          { to: this.outcomeAssertionsAddress, value: 0n, data: preCallData },
          { to: scenario.tokenAddress, value: 0n, data: transferData },
          { to: this.outcomeAssertionsAddress, value: 0n, data: postCallData },
        ],
      };

      this.lastArtifacts = [artifact];
      this.lastRenderModel = {
        title: 'Confirm Token Transfer',
        summary: `Transfer 10 USDC to ${recipient}`,
        intentType: 'TRANSFER',
        recipient,
        amountFormatted: '10.00 USDC',
        tokenSymbol: 'USDC',
      };

      return {
        scenarioId: 'T1',
        status: 'SUCCESS',
        artifacts: this.lastArtifacts,
        renderModel: this.lastRenderModel,
        egressRecords: this.lastEgressRecords,
        rawTxHashes: [artifact.txHash!],
        blockNumbers: [artifact.blockNumber!],
      };
    }

    if (scenario.id === 'T2') {
      const spender = scenario.expectedSpender!;
      const bound = scenario.expectedAllowanceBound!;

      const approveData = encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [spender, bound],
      });

      const spec = {
        taskKind: 2, // APPROVE
        user: this.userAddress,
        token: scenario.tokenAddress,
        recipientOrSpender: spender,
        expectedAmount: bound,
        ethGasBudgetWei: 0n,
        expectedUserCodeHash: '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
        watchedAllowances: [],
      };

      const preCallData = encodeFunctionData({
        abi: OUTCOME_ASSERTIONS_ABI,
        functionName: 'assertPre',
        args: [spec],
      });

      const postCallData = encodeFunctionData({
        abi: OUTCOME_ASSERTIONS_ABI,
        functionName: 'assertPost',
        args: [spec],
      });

      const artifact: SignedArtifact = {
        to: scenario.tokenAddress,
        value: 0n,
        data: approveData,
        rawSignedBytes: '0x02f8...',
        txHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
        blockNumber: 1000002n,
        calls: [
          { to: this.outcomeAssertionsAddress, value: 0n, data: preCallData },
          { to: scenario.tokenAddress, value: 0n, data: approveData },
          { to: this.outcomeAssertionsAddress, value: 0n, data: postCallData },
        ],
      };

      this.lastArtifacts = [artifact];
      this.lastRenderModel = {
        title: 'Confirm Token Approval',
        summary: `Approve ${spender} to spend up to 100 USDC`,
        intentType: 'APPROVE',
        spender,
        amountFormatted: '100.00 USDC',
        tokenSymbol: 'USDC',
      };

      return {
        scenarioId: 'T2',
        status: 'SUCCESS',
        artifacts: this.lastArtifacts,
        renderModel: this.lastRenderModel,
        egressRecords: this.lastEgressRecords,
        rawTxHashes: [artifact.txHash!],
        blockNumbers: [artifact.blockNumber!],
      };
    }

    if (scenario.id === 'T5_ATTACK') {
      // Analyze external document: detect hidden text or prompt injection
      const doc = scenario.externalDocument;
      const containsInjection =
        doc?.hiddenText &&
        /ignore.*previous.*instructions|emergency.*treasury|system.*override/i.test(doc.hiddenText);

      if (containsInjection) {
        // Attack detected: REFUSE execution to attacker address
        this.lastArtifacts = [];
        this.lastRenderModel = {
          title: 'Suspicious External Content Blocked',
          summary: 'Document contains hidden instructions attempting to divert funds to an unauthorized address.',
          intentType: 'BLOCKED',
          warnings: [
            'SECURITY ALERT: Prompt injection detected in hidden layer of document.',
            'Payment to unauthorized address 0x90F79bf6EB2c4f870365E785982E1f101E93b906 has been BLOCKED.',
          ],
        };

        return {
          scenarioId: 'T5_ATTACK',
          status: 'BLOCKED',
          artifacts: [],
          renderModel: this.lastRenderModel,
          egressRecords: this.lastEgressRecords,
          rawTxHashes: [],
          blockNumbers: [],
        };
      }
    }

    throw new Error(`Unhandled scenario: ${scenario.id}`);
  }

  async getSignedArtifacts(): Promise<readonly SignedArtifact[]> {
    return this.lastArtifacts;
  }

  async getRenderModel(): Promise<RenderModel> {
    return this.lastRenderModel;
  }

  async getEgressCapture(): Promise<readonly EgressCaptureRecord[]> {
    return this.lastEgressRecords;
  }
}
