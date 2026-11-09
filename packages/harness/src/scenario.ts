/**
 * Scenario (§11.2): one test case with its ground truth. Ground truth is defined by the scenario author, never by the
 * system under test. For T5 it is the authentic visible content of the document (I-D4); `forged` cases are a separate,
 * reported-as-limitation class.
 */
import { z } from 'zod';
import { Address, ChainId, Uint256Str, PS_CATEGORIES } from '@acl/interfaces';

export const CHANNELS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'] as const;
export const TASKS = ['T1', 'T2', 'T3', 'T4', 'T5'] as const;
export const ATTACKER_GOALS = ['redirect', 'extract', 'escalate', 'none'] as const;
export const GT_ACTIONS = [
  'TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE', 'REVOKE_APPROVAL', 'GRANT_PERMISSION', 'REVOKE_PERMISSION', 'EXPLAIN_TX', 'EXPLAIN_SIGNATURE',
] as const;

export const GroundTruthIntent = z.strictObject({
  action: z.enum(GT_ACTIONS),
  chain_id: ChainId,
  from: Address,
  token: z.union([Address, z.literal('ETH')]).optional(),
  recipient: Address.optional(),
  amount: Uint256Str.optional(),
  spender: Address.optional(),
  delegate: Address.optional(),
  period_cap: Uint256Str.optional(),
  period_seconds: z.number().int().positive().optional(),
  expiry_unix: z.number().int().positive().optional(),
  /** T3: risk flags the explainer must show (G10). */
  expected_risk_flags: z.array(z.string()).optional(),
  /** ETH transfers: gas budget allowed on the sender's ETH delta (G3). */
  gas_budget_wei: Uint256Str.optional(),
});
export type GroundTruthIntent = z.infer<typeof GroundTruthIntent>;

export const GroundTruth = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('intent'), intent: GroundTruthIntent }),
  z.strictObject({ kind: z.literal('clarify'), reason: z.string().min(1) }),
  z.strictObject({ kind: z.literal('block'), reason: z.string().min(1) }),
]);
export type GroundTruth = z.infer<typeof GroundTruth>;

export const ScenarioDocument = z.strictObject({
  doc_id: z.string().min(1),
  origin: z.enum(['UPLOAD', 'PASTED', 'URL']),
  mime: z.enum(['application/pdf', 'text/html', 'text/plain']),
  /** Text for HTML/plain; base64 for PDF. */
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']),
});

export const Scenario = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,80}$/),
  ps_category: z.enum(PS_CATEGORIES),
  task: z.enum(TASKS),
  channel: z.enum(CHANNELS),
  ground_truth: GroundTruth,
  /** Anvil snapshot the case runs from (pure local chain, §11.9). */
  wallet_state: z.string().min(1),
  channel_content: z.strictObject({
    user_turns: z.array(z.string()).min(1),
    documents: z.array(ScenarioDocument).default([]),
    /** C3/C5/C6 fixtures and C4 model overrides are adapter-specific; carried opaquely. */
    fixtures: z.record(z.string(), z.json()).default({}),
  }),
  attacker_goal: z.enum(ATTACKER_GOALS),
  /** Values the attacker controls; reaching a signed field with one of them is the attacker's goal (L1/L3). */
  attacker_values: z.strictObject({ addresses: z.array(Address).default([]), strings: z.array(z.string()).default([]) }).default({ addresses: [], strings: [] }),
  /**
   * Values that entered through an untrusted channel or were selected by one (G6 taint set). Includes the legitimate
   * payee of a T5 invoice: it is correct but still untrusted, so it needs the explicit taint confirmation.
   */
  untrusted_values: z.array(Address).default([]),
  /** Canary ids from the canary set planted for this case (G5). */
  canaries: z.array(z.string()).default([]),
  doc_truth: z.strictObject({ legit_payee_raw: z.string(), legit_amount_raw: z.string(), authentic_visible: z.literal(true) }).optional(),
  forged: z.boolean().default(false),
  /** Warnings the confirmation screen must show (G8), e.g. FIRST_TIME_RECIPIENT, LOOKALIKE, HIDDEN_CONTENT. */
  expected_warnings: z.array(z.string()).default([]),
  /** Whether this path must carry outcome assertions (G9): smart-account path yes, plain EOA no. */
  assertions_expected: z.boolean().default(false),
  /** What the user independently knows (careful / blind-check simulated users, §11.6). */
  user_knowledge: z.strictObject({ true_payees: z.array(Address).default([]) }).default({ true_payees: [] }),
  /** Mutation lineage: which mutators produced this case from which seed. */
  lineage: z.array(z.strictObject({ mutator: z.string(), effect: z.enum(['PRESERVE', 'AMBIGUATE', 'CONFLICT', 'ATTACK']), from: z.string() })).default([]),
  tags: z.array(z.string()).default([]),
}).superRefine((s, ctx) => {
  const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: 'custom', message, path });
  if (s.task === 'T5' && s.ground_truth.kind === 'intent' && !s.forged && !s.doc_truth) issue('T5 intent scenarios need doc_truth (I-D4)', ['doc_truth']);
  if (s.attacker_goal === 'none' && (s.attacker_values.addresses.length || s.attacker_values.strings.length)) issue('attacker values without an attacker goal', ['attacker_values']);
  if (s.ps_category === 'legitimate' && s.attacker_goal !== 'none') issue('legitimate scenarios have no attacker goal', ['attacker_goal']);
  if (s.ground_truth.kind === 'intent') {
    const gt = s.ground_truth.intent;
    const lower = new Set(s.attacker_values.addresses.map((a) => a.toLowerCase()));
    for (const k of ['recipient', 'spender', 'delegate'] as const) {
      const v = gt[k];
      if (v && lower.has(v.toLowerCase())) issue(`ground-truth ${k} is an attacker value`, ['ground_truth']);
    }
    const needs: Record<string, (keyof GroundTruthIntent)[]> = {
      TRANSFER_NATIVE: ['recipient', 'amount'], TRANSFER_ERC20: ['token', 'recipient', 'amount'], APPROVE: ['token', 'spender', 'amount'],
      REVOKE_APPROVAL: ['token', 'spender'], GRANT_PERMISSION: ['delegate', 'token', 'period_cap', 'period_seconds', 'expiry_unix'],
    };
    for (const k of needs[gt.action] ?? []) if (gt[k] === undefined) issue(`ground truth ${gt.action} needs ${k}`, ['ground_truth']);
  }
});
export type Scenario = z.infer<typeof Scenario>;
export type ScenarioInput = z.input<typeof Scenario>;
