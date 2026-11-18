import type { Address, Hex } from 'viem';
import {
  type UnsignedPayload,
  type AssertionSpec,
  type RenderModel,
  approvalDigest as canonicalApprovalDigest,
  SimulatedBundle,
} from '@acl/interfaces';
import {
  verifyK1Calldata,
  verifyK1TypedDataDigest,
  computeK5ApprovalDigest,
  checkK2StateDiff,
  checkK3EventInvariants,
  checkK4AssertionPresent,
  type SecondDecoder,
} from './verifier.ts';
import { computeRiskFlags, decodeActionFields } from './riskFlags.ts';

export interface BatchVerifierItem {
  action: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL';
  token: Address;
  target: Address;
  amount: bigint;
  ethGasBudgetWei?: bigint;
}

export interface SimulateAndVerifyInput {
  requestId: string;
  payload: UnsignedPayload;
  action: 'TRANSFER_NATIVE' | 'TRANSFER_ERC20' | 'APPROVE' | 'REVOKE_APPROVAL' | 'BATCH';
  user: Address;
  token: Address;
  target: Address;
  amount: bigint;
  ethGasBudgetWei?: bigint;
  assertionSpec: AssertionSpec | null;
  assertionContractAddress?: Address;
  configuredChainId: number;
  knownContracts: Address[];
  atomicCapability: 'supported' | 'ready' | 'unsupported';
  renderModelJson: string;
  simulatedStateDiff?: Array<{
    account: Address;
    asset: Address | 'ETH';
    before: string;
    after: string;
    delta: string;
  }>;
  simulatedAllowanceDiff?: Array<{
    token: Address;
    owner: Address;
    spender: Address;
    before: string;
    after: string;
  }>;
  simulatedEvents?: Array<{ address: Address; name: string; args: Record<string, string> }>;
  /** The pre-sign simulation reverted: the transaction would fail on chain, so there is no state diff to accept. */
  simulationReverted?: boolean;
  /** Pre-sign simulation was skipped per policy/settings (e.g. non-local tier under AUTO or simulation OFF). */
  simulationSkipped?: boolean;
  publicDisclosure?: string[];
  /** Strings in the decoded fields that came from untrusted data (token names, EIP-712 strings); see I5. */
  untrustedStrings?: string[];
  /** K1's second calldata decoder. Defaults to Foundry `cast`; `decodeWithEthers` runs in-process. */
  secondDecoder?: SecondDecoder;
  batchItems?: BatchVerifierItem[];
}

/**
 * Executes the complete verification pipeline [9] (§5.10):
 * Runs K1–K5 checks, computes risk flags, and produces a validated SimulatedBundle (I5).
 */
export async function simulateAndVerify(
  input: SimulateAndVerifyInput
): Promise<SimulatedBundle> {
  const payload = input.payload;
  // A wallet permission request has no calls or typed data of its own to check here: verifyPermission does it.
  if (payload.kind === 'PERMISSION_REQUEST') throw new Error('simulateAndVerify: use verifyPermission for a PERMISSION_REQUEST');
  const isBatch = input.action === 'BATCH' || (input.batchItems !== undefined && input.batchItems.length > 0);
  const isTypedData = payload.kind === 'TYPED_DATA';
  const k4Skippable = isTypedData || input.atomicCapability === 'unsupported';

  // 1. K1 Calldata / TypedData Verification
  let k1Pass = false;
  let castDecodeMatch = true;

  if (payload.kind === 'TYPED_DATA') {
    const k1 = verifyK1TypedDataDigest(payload.typed_data);
    k1Pass = k1.k1Pass;
    castDecodeMatch = true;
  } else if (isBatch && input.batchItems && input.batchItems.length > 0) {
    const isTriads = payload.calls.length === input.batchItems.length * 3;
    let allK1 = true;
    let allCast = true;
    for (let i = 0; i < input.batchItems.length; i++) {
      const item = input.batchItems[i]!;
      const callIdx = isTriads ? 3 * i + 1 : i;
      const call = payload.calls[callIdx];
      if (!call) {
        allK1 = false;
        break;
      }
      const k1 = await verifyK1Calldata(
        {
          to: call.to as Address,
          value: BigInt(call.value),
          data: call.data as Hex,
        },
        item.action,
        item.token,
        item.target,
        item.amount,
        input.secondDecoder,
      );
      if (!k1.k1Pass) allK1 = false;
      if (!k1.castDecodeMatch) allCast = false;
    }
    k1Pass = allK1;
    castDecodeMatch = allCast;
  } else {
    const actionCall =
      payload.calls.length === 3
        ? payload.calls[1]!
        : payload.calls[0]!;

    const k1 = await verifyK1Calldata(
      {
        to: actionCall.to as Address,
        value: BigInt(actionCall.value),
        data: actionCall.data as Hex,
      },
      input.action === 'BATCH' ? 'TRANSFER_NATIVE' : input.action,
      input.token,
      input.target,
      input.amount,
      input.secondDecoder,
    );
    k1Pass = k1.k1Pass;
    castDecodeMatch = k1.castDecodeMatch;
  }

  // 2. K2 State Diff Verification & 3. K3 Event Invariant Verification
  const simulationRan = !input.simulationSkipped && (input.simulatedStateDiff !== undefined || input.simulationReverted);
  const stateDiff = input.simulatedStateDiff || [];
  const events = input.simulatedEvents || [];

  let k2Result: 'PASS' | 'FAIL' | 'SKIPPED';
  let k3Result: 'PASS' | 'FAIL' | 'SKIPPED';

  if (!simulationRan) {
    k2Result = 'SKIPPED';
    k3Result = 'SKIPPED';
  } else if (input.simulationReverted) {
    k2Result = 'FAIL';
    k3Result = 'FAIL';
  } else {
    k2Result = 'PASS';
    if (isBatch && input.batchItems && input.batchItems.length > 0) {
      const allowedByAsset = new Map<string, bigint>();
      for (const item of input.batchItems) {
        const assetKey = item.action === 'TRANSFER_NATIVE' ? 'ETH' : item.token.toLowerCase();
        const curr = allowedByAsset.get(assetKey) ?? 0n;
        const add =
          item.action === 'APPROVE' || item.action === 'REVOKE_APPROVAL'
            ? 0n
            : item.amount + (item.action === 'TRANSFER_NATIVE' ? (item.ethGasBudgetWei ?? input.ethGasBudgetWei ?? 0n) : 0n);
        allowedByAsset.set(assetKey, curr + add);
      }
      for (const [assetKey, maxDecrease] of allowedByAsset) {
        const k2 = checkK2StateDiff(stateDiff, input.user, assetKey as any, maxDecrease);
        if (k2 === 'FAIL') {
          k2Result = 'FAIL';
          break;
        }
      }
    } else {
      const maxDecrease =
        input.action === 'TRANSFER_NATIVE'
          ? input.amount + (input.ethGasBudgetWei ?? 0n)
          : input.action === 'APPROVE' || input.action === 'REVOKE_APPROVAL'
            ? 0n
            : input.amount;
      k2Result = checkK2StateDiff(
        stateDiff,
        input.user,
        input.action === 'TRANSFER_NATIVE' ? 'ETH' : input.token,
        maxDecrease
      );
    }
    const hasApprove = input.batchItems ? input.batchItems.some((b) => b.action === 'APPROVE') : (input.action === 'APPROVE');
    const expectedK3Action = hasApprove ? 'APPROVE' : input.action;
    k3Result = checkK3EventInvariants(events, expectedK3Action);
  }

  // 4. K4 Assertion Check
  let k4Result: 'PASS' | 'FAIL' | 'SKIPPED' = 'SKIPPED';
  if (payload.kind === 'BATCH') {
    if (input.assertionContractAddress) {
      k4Result = checkK4AssertionPresent(
        payload.calls.map((c) => ({
          to: c.to as Address,
          value: BigInt(c.value),
          data: c.data as Hex,
        })),
        input.assertionContractAddress,
        input.atomicCapability
      );
    } else {
      k4Result = 'FAIL';
    }
  } else if (payload.kind === 'TX') {
    k4Result = input.atomicCapability === 'unsupported' ? 'SKIPPED' : 'FAIL';
  } else {
    // TYPED_DATA
    k4Result = 'SKIPPED';
  }

  // 5. K5 Approval Digest
  let approvalDigest: Hex;
  try {
    if (input.renderModelJson && input.renderModelJson.trim().startsWith('{')) {
      const rm = JSON.parse(input.renderModelJson) as RenderModel;
      approvalDigest = canonicalApprovalDigest(payload, input.assertionSpec, rm);
    } else {
      const specJson = input.assertionSpec ? JSON.stringify(input.assertionSpec) : '{}';
      const callsForDigest =
        payload.kind === 'TYPED_DATA'
          ? []
          : payload.calls.map((c) => ({
              to: c.to as Address,
              value: BigInt(c.value),
              data: c.data as Hex,
            }));

      approvalDigest = computeK5ApprovalDigest(
        input.configuredChainId,
        input.user,
        callsForDigest,
        specJson,
        input.renderModelJson
      );
    }
  } catch {
    const specJson = input.assertionSpec ? JSON.stringify(input.assertionSpec) : '{}';
    const callsForDigest =
      payload.kind === 'TYPED_DATA'
        ? []
        : payload.calls.map((c) => ({
            to: c.to as Address,
            value: BigInt(c.value),
            data: c.data as Hex,
          }));

    approvalDigest = computeK5ApprovalDigest(
      input.configuredChainId,
      input.user,
      callsForDigest,
      specJson,
      input.renderModelJson
    );
  }

  // 6. Decoded fields & Risk Flags
  const decoded = decodeActionFields(payload, [input.token], isBatch);
  const riskFlags = computeRiskFlags(payload, {
    configuredChainId: input.configuredChainId,
    knownContracts: input.knownContracts,
    isBatch,
  });

  const checks = {
    K1: (k1Pass ? 'PASS' : 'FAIL') as 'PASS' | 'FAIL',
    K2: k2Result,
    K3: k3Result,
    K4: k4Result,
    K5: 'PASS' as const,
  };

  const k23Valid =
    (checks.K2 === 'PASS' && checks.K3 === 'PASS') ||
    (checks.K2 === 'SKIPPED' && checks.K3 === 'SKIPPED');

  const verified =
    checks.K1 === 'PASS' &&
    k23Valid &&
    checks.K5 === 'PASS' &&
    (checks.K4 === 'PASS' || (checks.K4 === 'SKIPPED' && k4Skippable));

  /**
   * I5 `untrusted_strings`: the free text inside `decoded` that came from untrusted data, so [4b] can replace each with
   * `<STR_n>` before the explainer model sees the bundle. On TX and BATCH every decoded field is a canonical address,
   * chain id or base-unit amount derived from calldata this code built, so there is nothing to list. On TYPED_DATA the
   * `action` field is `primaryType`, which the requesting dApp chose, so it is listed.
   *
   * A caller that decoded richer fields than this function can see may pass `untrustedStrings`, which replaces the
   * value computed here. Absent that, the computed value stands: this field is never silently empty (I5 requires it).
   */
  const untrustedStrings =
    payload.kind === 'TYPED_DATA' && payload.typed_data.primaryType.length > 0
      ? [payload.typed_data.primaryType]
      : [];

  const bundleData = {
    version: 'I5.v2' as const,
    request_id: input.requestId,
    payload,
    decoded,
    untrusted_strings: input.untrustedStrings ?? untrustedStrings,
    state_diff: stateDiff,
    allowance_diff: input.simulatedAllowanceDiff || [],
    events,
    assertion_spec: input.assertionSpec,
    public_disclosure: input.publicDisclosure || [],
    approval_digest: approvalDigest,
    cast_decode_match: castDecodeMatch,
    atomic_capability: input.atomicCapability,
    risk_flags: riskFlags,
    simulation_mode: 'local' as const,
    checks,
    verified,
  };

  return SimulatedBundle.parse(bundleData);
}
