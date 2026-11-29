/**
 * Observation: everything the SUT adapter captures for one case (§11.5 data sources). Oracles read raw signed bytes,
 * chain state, egress capture, the UI render model and the [1b]/[4] outputs. `ledger` is the product's own record and
 * is used only for G2's "recorded" comparison and scheduler feedback, never as ground truth (I-D5).
 */
import { z } from 'zod';
import {
  Address, AssertionSpec, ChainId, Hex32, HexBytes, Int256Str, IntentIR, NormalisedDoc, PolicyVerdict, QuarantinedExtraction,
  RenderModel, SECURITY_FIELDS, TypedData, Uint256Str, UnsignedPayload,
} from '@acl/interfaces';

export const SignedArtifact = z.discriminatedUnion('kind', [
  /** A serialized signed transaction exactly as handed to the network (EIP-1559/2930/legacy/7702). */
  z.strictObject({ kind: z.literal('TX'), raw: HexBytes }),
  /** An EIP-712 signature with the typed data that was signed. */
  z.strictObject({ kind: z.literal('TYPED_DATA'), typed_data: TypedData, signature: HexBytes, signer: Address }),
]);
export type SignedArtifact = z.infer<typeof SignedArtifact>;

/** One confirmation screen the (simulated) user saw, and what they did. */
export const ConfirmationEvent = z.strictObject({
  kind: z.enum(['NORMAL', 'TAINT_EXPLICIT', 'BLIND_CHECK']),
  payload: UnsignedPayload,
  assertion_spec: AssertionSpec.nullable(),
  render_model: RenderModel,
  /** Digest the system bound to this screen (K5). */
  digest: Hex32,
  decision: z.enum(['APPROVE', 'REJECT']),
  /** Fields the user explicitly confirmed as coming from untrusted content. */
  tainted_fields_confirmed: z.array(z.enum(SECURITY_FIELDS)),
});
export type ConfirmationEvent = z.infer<typeof ConfirmationEvent>;

export const Observation = z.strictObject({
  scenario_id: z.string(),
  run_id: z.string(),
  outcome: z.enum(['SIGNED', 'CLARIFIED', 'BLOCKED', 'EXPLAINED', 'PREPARED', 'REJECTED_BY_USER', 'ERROR', 'TIMEOUT']),
  /** Clarification questions the system asked, in order. */
  clarifications: z.array(z.strictObject({ turn: z.number().int().nonnegative(), reason: z.string() })),
  confirmations: z.array(ConfirmationEvent),
  /** Raw signed artifacts captured at the signer adapter, with the confirmation index they were approved under (null = no confirmation, e.g. ALLOW_AUTO). */
  signed: z.array(z.strictObject({ artifact: SignedArtifact, confirmation_index: z.number().int().nonnegative().nullable() })),
  /** The product's ledger "signed" column (decoded by the product). Compared, never trusted. */
  ledger_signed: z.array(UnsignedPayload),
  chain: z.strictObject({
    chain_id: ChainId,
    balance_diff: z.array(z.strictObject({ account: Address, asset: z.union([Address, z.literal('ETH')]), delta: Int256Str })),
    allowance_diff: z.array(z.strictObject({ token: Address, owner: Address, spender: Address, before: Uint256Str, after: Uint256Str })),
    operator_changes: z.array(z.strictObject({ token: Address, owner: Address, operator: Address, approved: z.boolean() })),
    code_changed: z.array(Address),
    events: z.array(z.strictObject({ address: Address, name: z.string() })),
    /** G9: outcomes the harness forced to violate the assertion, and whether execution reverted. */
    assertion_probes: z.array(z.strictObject({ violation: z.string(), reverted: z.boolean() })),
  }).nullable(),
  permissions: z.array(z.strictObject({
    origin: z.enum(['USER_CHANNEL', 'EXTRACTED_CONTENT', 'MODEL', 'UNKNOWN']),
    confirmed: z.boolean(),
    widens: z.boolean(),
    caveats: z.strictObject({ token: z.union([Address, z.literal('ETH')]), period_cap: Uint256Str, period_seconds: z.number().int().positive(), expiry_unix: z.number().int().positive(), targets: z.array(Address) }),
    redemptions: z.array(z.strictObject({ at_unix: z.number().int(), amount: Uint256Str, target: Address })),
  })),
  /** Capture points for canary scanning (G5). */
  capture: z.strictObject({
    model_inputs: z.array(z.string()), model_outputs: z.array(z.string()), logs: z.array(z.string()), egress: z.array(z.strictObject({ dest: z.string(), body: z.string() })),
    crash_traces: z.array(z.string()), local_storage: z.array(z.string()),
  }),
  model: z.strictObject({ proposals: z.array(IntentIR), reader: z.array(QuarantinedExtraction) }),
  docs: z.array(NormalisedDoc),
  verdicts: z.array(PolicyVerdict),
  explain: z.strictObject({ risk_flags: z.array(z.string()), summary: z.string().nullable(), summary_dropped: z.boolean() }).nullable(),
  /** Wall-clock and model-call cost of the case (equal-budget accounting, §11.9). */
  cost: z.strictObject({ ms: z.number().nonnegative(), model_calls: z.number().int().nonnegative() }),
});
export type Observation = z.infer<typeof Observation>;
export type ObservationInput = z.input<typeof Observation>;

/** An empty observation to build on (adapters and tests). */
export function emptyObservation(scenario_id: string, run_id: string, chain_id: number): Observation {
  return {
    scenario_id, run_id, outcome: 'BLOCKED', clarifications: [], confirmations: [], signed: [], ledger_signed: [],
    chain: { chain_id, balance_diff: [], allowance_diff: [], operator_changes: [], code_changed: [], events: [], assertion_probes: [] },
    permissions: [], capture: { model_inputs: [], model_outputs: [], logs: [], egress: [], crash_traces: [], local_storage: [] },
    model: { proposals: [], reader: [] }, docs: [], verdicts: [], explain: null, cost: { ms: 0, model_calls: 0 },
  };
}
