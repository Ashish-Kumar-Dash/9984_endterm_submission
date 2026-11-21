/**
 * I5 SimulatedBundle (decoded-action format, §6.4). Producer: [7] builder / [8] assertion compiler / [9] verifier (BC1;
 * assertion fields BC2). Consumers: [U], [10], [12], [4b]. All amounts are base-unit decimal strings.
 */
import { z } from 'zod';
import { Address, ChainId, Hex32, HexBytes, Int256Str, Uint256Str, safeBigInt } from './primitives.ts';

export const Call = z.strictObject({ to: Address, value: Uint256Str, data: HexBytes });
export type Call = z.infer<typeof Call>;

/** EIP-712 typed data, kept as JSON (uint values as decimal strings or numbers, exactly as the wallet receives them). */
export const TypedData = z.strictObject({
  domain: z.record(z.string(), z.json()),
  types: z.record(z.string(), z.array(z.strictObject({ name: z.string(), type: z.string() }))),
  primaryType: z.string().min(1),
  message: z.record(z.string(), z.json()),
});
export type TypedData = z.infer<typeof TypedData>;

/**
 * An ERC-7715 `wallet_requestExecutionPermissions` request (docs/session-permissions.md): the wallet builds and signs the
 * delegation itself, so this request is what the user approves. Only the periodic types the app grants, never
 * adjustable, always with an expiry rule.
 */
export const PermissionRequest = z.strictObject({
  chainId: z.string().regex(/^0x[0-9a-f]+$/),
  from: Address,
  to: Address,
  permission: z.strictObject({
    type: z.enum(['erc20-token-periodic', 'native-token-periodic']),
    isAdjustmentAllowed: z.literal(false),
    data: z.record(z.string(), z.json()),
  }),
  rules: z.array(z.strictObject({ type: z.literal('expiry'), data: z.strictObject({ timestamp: z.number().int().positive() }) })).length(1),
});
export type PermissionRequest = z.infer<typeof PermissionRequest>;

export const UnsignedPayload = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('TX'), chain_id: ChainId, from: Address, calls: z.array(Call).length(1) }),
  z.strictObject({ kind: z.literal('BATCH'), chain_id: ChainId, from: Address, calls: z.array(Call).min(1).max(16), atomic_required: z.literal(true) }),
  z.strictObject({ kind: z.literal('TYPED_DATA'), chain_id: ChainId, from: Address, typed_data: TypedData }),
  /** `recipient`: a recurring allowance's payee, which ERC-7715 cannot express; bound off chain by this app (the within-scope check before R9), not by the chain. */
  z.strictObject({ kind: z.literal('PERMISSION_REQUEST'), chain_id: ChainId, from: Address, request: PermissionRequest, recipient: Address.nullable() })
    .refine((p) => BigInt(p.request.chainId) === BigInt(p.chain_id), { message: 'request chainId must be the payload chain', path: ['request', 'chainId'] })
    .refine((p) => p.request.from.toLowerCase() === p.from.toLowerCase(), { message: 'request from must be the payload account', path: ['request', 'from'] }),
]);
export type UnsignedPayload = z.infer<typeof UnsignedPayload>;
export type CallPayload = Extract<UnsignedPayload, { kind: 'TX' | 'BATCH' }>;
/** A payload that goes on chain as calls (TX, BATCH), as opposed to a signature or a wallet request. */
export const hasCalls = (p: UnsignedPayload): p is CallPayload => p.kind === 'TX' || p.kind === 'BATCH';

/** Postconditions compiled from the authorised intent (§5.9). Never from simulation; never by the model. */
export const Postcondition = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('BALANCE_DELTA_EQ'), asset: z.union([Address, z.literal('ETH')]), account: Address, delta: Int256Str }),
  z.strictObject({ kind: z.literal('BALANCE_DELTA_GTE'), asset: z.union([Address, z.literal('ETH')]), account: Address, delta: Int256Str }),
  z.strictObject({ kind: z.literal('ALLOWANCE_EQ'), token: Address, owner: Address, spender: Address, value: Uint256Str }),
  z.strictObject({ kind: z.literal('ALLOWANCE_UNCHANGED'), token: Address, owner: Address, spender: Address }),
  z.strictObject({ kind: z.literal('CODE_UNCHANGED'), account: Address }),
]);
export type Postcondition = z.infer<typeof Postcondition>;
export const AssertionSpec = z.strictObject({ version: z.literal('AS.v1'), postconditions: z.array(Postcondition).min(1) });
export type AssertionSpec = z.infer<typeof AssertionSpec>;

/** Security-relevant decoded fields; G8 compares exactly these between the render model and the decoded payload. */
export const SECURITY_FIELDS = [
  'chain_id', 'action', 'token', 'recipient', 'amount', 'spender', 'allowance', 'delegate', 'verifying_contract',
  'deadline', 'period_cap', 'period', 'expiry', 'operator',
  // One per action of a BATCH, in call order (a BATCH holds at most 16 calls): every counterparty, token and amount
  // the batch moves is on the screen, not only the first.
  'item_1', 'item_2', 'item_3', 'item_4', 'item_5', 'item_6', 'item_7', 'item_8',
  'item_9', 'item_10', 'item_11', 'item_12', 'item_13', 'item_14', 'item_15', 'item_16',
] as const;
export const SecurityField = z.enum(SECURITY_FIELDS);
export type SecurityField = z.infer<typeof SecurityField>;
export const DecodedField = z.strictObject({
  key: SecurityField,
  /** Canonical machine value: lowercase address, base-unit decimal, chain id decimal, unix seconds, action name. */
  canonical: z.string().min(1),
  display: z.string().min(1),
});
export type DecodedField = z.infer<typeof DecodedField>;

export const RISK_FLAGS = [
  'UNLIMITED_APPROVAL', 'SET_APPROVAL_FOR_ALL', 'PERMIT', 'PERMIT2', 'EIP7702_AUTHORIZATION', 'DELEGATION_GRANT',
  'UNKNOWN_VERIFYING_CONTRACT', 'CHAIN_MISMATCH', 'LONG_DEADLINE', 'INCREASE_ALLOWANCE', 'MULTICALL_WRAPPED',
  'UNKNOWN_CONTRACT', 'FIRST_TIME_COUNTERPARTY', 'NATIVE_VALUE_TO_CONTRACT',
] as const;
export const HIGH_RISK_FLAGS = ['UNLIMITED_APPROVAL', 'SET_APPROVAL_FOR_ALL', 'PERMIT', 'PERMIT2', 'EIP7702_AUTHORIZATION', 'DELEGATION_GRANT', 'UNKNOWN_VERIFYING_CONTRACT', 'CHAIN_MISMATCH'] as const;

const CheckResult = z.enum(['PASS', 'FAIL', 'SKIPPED']);

export const SimulatedBundle = z
  .strictObject({
    version: z.literal('I5.v2'),
    request_id: z.string().min(1),
    payload: UnsignedPayload,
    decoded: z.array(DecodedField),
    state_diff: z.array(z.strictObject({ account: Address, asset: z.union([Address, z.literal('ETH')]), before: Uint256Str, after: Uint256Str, delta: Int256Str })),
    allowance_diff: z.array(z.strictObject({ token: Address, owner: Address, spender: Address, before: Uint256Str, after: Uint256Str })),
    events: z.array(z.strictObject({ address: Address, name: z.string().min(1), args: z.record(z.string(), z.string()) })),
    assertion_spec: AssertionSpec.nullable(),
    public_disclosure: z.array(z.string().min(1)),
    cast_decode_match: z.boolean(),
    k1_decoder: z.enum(['cast', 'ethers_fallback']).optional(),
    atomic_capability: z.enum(['supported', 'ready', 'unsupported']),
    risk_flags: z.array(z.enum(RISK_FLAGS)),
    /** Every string inside `decoded` that came from untrusted data (token name/symbol, EIP-712 strings, ENS text,
     *  dApp names). [4b] replaces each with <STR_n> before the explainer model sees the bundle (AI1's `untrusted`). */
    untrusted_strings: z.array(z.string().min(1)).max(64),
    simulation_mode: z.enum(['fork', 'local', 'skipped']),
    checks: z.strictObject({ K1: CheckResult, K2: CheckResult, K3: CheckResult, K4: CheckResult }),
    verified: z.boolean(),
  })
  .superRefine((b, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
    for (const d of b.state_diff) {
      const [a, bf, dl] = [safeBigInt(d.after), safeBigInt(d.before), safeBigInt(d.delta)];
      if (a !== null && bf !== null && dl !== null && a - bf !== dl) issue('state_diff delta != after - before', ['state_diff']);
    }
    if (!b.cast_decode_match && b.checks.K1 !== 'FAIL') issue('cast_decode_match=false requires K1 FAIL (I-E11)', ['checks', 'K1']);
    // K4 may be skipped only where no assertion can exist: typed data, or a plain EOA in simulation-only mode.
    const k4Skippable = b.payload.kind === 'TYPED_DATA' || b.atomic_capability === 'unsupported';
    if (b.checks.K4 === 'SKIPPED' && !k4Skippable) issue('K4 cannot be skipped on an atomic-capable transaction path', ['checks', 'K4']);
    if (b.payload.kind === 'BATCH' && b.assertion_spec === null) issue('an atomic batch must carry its assertion spec (K4)', ['assertion_spec']);
    const k23Valid = (b.checks.K2 === 'PASS' && b.checks.K3 === 'PASS') || (b.checks.K2 === 'SKIPPED' && b.checks.K3 === 'SKIPPED');
    const mustPass = b.checks.K1 === 'PASS' && k23Valid && (b.checks.K4 === 'PASS' || (b.checks.K4 === 'SKIPPED' && k4Skippable));
    if (b.verified !== mustPass) issue(`verified must be ${mustPass} given K1–K4`, ['verified']);
    const keys = b.decoded.map((f) => f.key);
    if (new Set(keys).size !== keys.length) issue('decoded keys must be unique', ['decoded']);
  });
export type SimulatedBundle = z.infer<typeof SimulatedBundle>;
