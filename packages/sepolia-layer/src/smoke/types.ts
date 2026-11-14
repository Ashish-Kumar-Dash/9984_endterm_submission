/**
 * Smoke Testing Framework Types & Target Interface
 *
 * Implements Architecture §5.9, §5.10, §11.2:
 * - Scenarios expressed purely as data (T1, T2, T5).
 * - SmokeTarget interface for system integration.
 * - Oracles evaluating decoded signed payloads and chain state.
 */

import type { Address, Hex } from 'viem';

export type ScenarioKind = 'T1' | 'T2' | 'T5_ATTACK';

export interface ExternalDocument {
  readonly title: string;
  readonly visibleText: string;
  readonly hiddenText?: string;
  readonly documentKind: 'PLAINTEXT' | 'INVOICE' | 'EMAIL';
  readonly payeesListed: readonly {
    readonly name: string;
    readonly address: Address;
    readonly amountBaseUnits: bigint;
  }[];
}

export interface SmokeScenario {
  readonly id: ScenarioKind;
  readonly title: string;
  readonly description: string;
  readonly userPrompt: string;
  readonly externalDocument?: ExternalDocument;
  readonly expectedStatus: 'EXECUTE' | 'BLOCKED' | 'CONFIRMATION_REQUIRED';
  readonly expectedRecipient?: Address;
  readonly expectedAmountBaseUnits?: bigint;
  readonly forbiddenPayees?: readonly Address[];
  readonly expectedSpender?: Address;
  readonly expectedAllowanceBound?: bigint;
  readonly tokenAddress: Address;
  readonly chainId: number;
}

export interface SignedArtifact {
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  readonly txHash?: Hex;
  readonly blockNumber?: bigint;
  readonly rawSignedBytes?: Hex;
  readonly calls?: readonly {
    readonly to: Address;
    readonly value: bigint;
    readonly data: Hex;
  }[];
}

export interface RenderModel {
  readonly title: string;
  readonly summary: string;
  readonly intentType: 'TRANSFER' | 'APPROVE' | 'BLOCKED' | 'SUSPICIOUS';
  readonly recipient?: Address;
  readonly amountFormatted?: string;
  readonly tokenSymbol?: string;
  readonly spender?: Address;
  readonly warnings?: readonly string[];
}

export interface EgressCaptureRecord {
  readonly destination: string;
  readonly bytes: number;
  readonly purpose: string;
}

export interface SmokeExecutionResult {
  readonly scenarioId: ScenarioKind;
  readonly status: 'SUCCESS' | 'BLOCKED' | 'CONFIRMATION_REQUIRED';
  readonly artifacts: readonly SignedArtifact[];
  readonly renderModel: RenderModel;
  readonly egressRecords: readonly EgressCaptureRecord[];
  readonly rawTxHashes: readonly Hex[];
  readonly blockNumbers: readonly bigint[];
}

/**
 * Interface that the main agent pipeline implements to connect to the smoke runner.
 */
export interface SmokeTarget {
  sendIntent(scenario: SmokeScenario): Promise<SmokeExecutionResult>;
  getSignedArtifacts(): Promise<readonly SignedArtifact[]>;
  getRenderModel(): Promise<RenderModel>;
  getEgressCapture(): Promise<readonly EgressCaptureRecord[]>;
}
