/**
 * Component registry (walking skeleton). `createRegistry` wires per-component "stub" or "real" implementations.
 * `config/components.json` is tested in `golden.test.ts`; `packages/ui/src/server.ts` builds its `ComponentConfig` directly.
 * Anything a stub produced is logged with `stub: true`.
 */
import type { AssertionSpec, IntentIR, SanitizedIntake, SimulatedBundle, UnsignedPayload } from '@acl/interfaces';
import type { ResolvedIntentLike } from '@acl/resolver-bridge';
import type { Hex } from 'viem';
import type { RecentOutcome } from '@acl/help';
import type { PermissionBuildContext } from './permissions.ts';

/** What AI1's resolver returns, including the details the UI shows for a look-alike (R15, v2.1 M9). */
export type Resolved = ResolvedIntentLike & {
  /** What code read from the user's words about acting now; `lowered_from` when EXECUTE was lowered to PREPARE. */
  request_shape?: { imperative: boolean; reasons: readonly string[]; lowered_from?: string | undefined; ability_ready?: boolean | undefined } | undefined;
  lookalike_details?: { resembled_label?: string | undefined; resembled_address: string; message?: string | undefined; address_book_link: string } | undefined;
  /** R17: the real site a link imitates, as a fixed sentence (`domainLookalikeMessage` in @acl/lookalike). */
  domain_lookalike_details?: { message: string } | undefined;
  near_lookalike_label?: string | undefined;
  clarification_question?: string | null | undefined;
  /** The resolver's fixed sentence for its own block (shown when policy only saw it as R1). */
  block_reason?: string | null | undefined;
  pending_clarification?: {
    slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry';
    role: string;
    options: ReadonlyArray<{ candidate_id: string; label: string; kind: string }>;
  } | undefined;
  slots: ResolvedIntentLike['slots'] & {
    amount?: (NonNullable<ResolvedIntentLike['slots']['amount']> & {
      fx_quote?: {
        source: 'chainlink' | 'offchain';
        trust_tier: 'VERIFIED_ONCHAIN' | 'OFFCHAIN_QUORUM';
        base_currency: string;
        quote_currency: string;
        rate_scaled: string;
        rate_decimals: number;
        rate_display: string;
        feed_address?: string | undefined;
        round_id?: string | undefined;
        updated_at: number;
        max_stale_sec?: number | undefined;
        peg_mode?: 'DIRECT_FEED' | 'STABLECOIN_1_TO_1' | undefined;
      } | undefined;
    }) | null | undefined;
  };
};

export interface SanitizeInput {
  request_id: string;
  turn: number;
  text: string;
  /** Character ranges the UI saw pasted (v2.1 M3). Read by the stub only. */
  pasted_spans?: ReadonlyArray<[number, number]>;
  /**
   * The message split into typed and pasted runs, from the UI's paste events. What the real [1a] reads: offsets do
   * not survive normalisation and redaction, so the segment texts, joined, must equal `text` exactly (§5.2).
   */
  segments?: ReadonlyArray<{ text: string; pasted: boolean; quote?: true }>;
  /**
   * Index of the first segment that is the user's typed reply to a clarifying question (the UI joins the original
   * request and the reply). Set by the app from its own record of the conversation, never by the page.
   */
  answer_from?: number;
  /** Documents attached to this turn, already normalised by [1b] (`@acl/docnorm`). Empty for a text-only request. */
  docs?: ReadonlyArray<unknown>;
  /** Candidates enumerated from those documents by [1c] (`@acl/candidates`). Empty for a text-only request. */
  candidates?: ReadonlyArray<unknown>;
  /** Answers to earlier clarification questions, replayed into [4]/[5] (`ClarificationResolution`). */
  clarifications?: ReadonlyArray<{ slot: string; candidate_id: string }>;
  /**
   * Stored documents the user attached to this turn, as their original bytes. [1a] gives each a `$doc_n` handle
   * (origin UPLOAD, UNTRUSTED_EXTERNAL), and the pipeline's document stage normalises them again on every use.
   */
  attachments?: ReadonlyArray<Attachment>;
  /**
   * Opaque refs ([1a]'s `pending_questions[].ref`, never the value) of 32-byte values the user said, in the UI, are
   * transaction hashes. [1a] then keeps them as `$hash` handles instead of asking again.
   */
  confirmed_tx_hash_refs?: ReadonlyArray<string>;
  /**
   * @security Trusted host/UI confirmation for an FX conversion quote (`FX_CONVERSION_CONFIRM`).
   * Must only be set by the trusted UI button handler, never from chat text or LLM output.
   */
  confirm_fx_conversion?: boolean;
  /**
   * @security When true (e.g. replaying a due payment reminder), R9 automatic session-key signing
   * is skipped so the request always pauses on the full confirmation screen before signing.
   */
  skip_auto_redeem?: boolean;
  /**
   * @security The user pressed "Initiate payment" on the yes/no answer to "can you send…?" (BUGS #110): the same words are
   * read as the command the button gave. Set only by the trusted UI button handler. Never signed automatically: the
   * request always pauses on the full confirmation screen, as with `skip_auto_redeem`.
   */
  initiated?: boolean;
  /** The user's last requests as catalogue codes (`recentOutcomes`), for a help question. Set by the app, never by the page. */
  recent?: ReadonlyArray<RecentOutcome>;
}

/** A stored document attached to one turn. `sha256` is of `bytes`; the document stage checks it. */
export interface Attachment {
  sha256: string;
  bytes: Uint8Array;
}

/** A pasted block [1a] moved out of the message into a `$doc_n` handle. Its text goes to [1b], never to the planner. */
export interface PastedDoc {
  handle_id: string;
  doc_id: string;
  sha256: string;
  text: string;
}

/** What [1a] returns: the intake for the planner, and the pasted blocks it quarantined for [1b]. */
export interface Sanitized {
  intake: SanitizedIntake;
  quarantine: ReadonlyArray<PastedDoc>;
}

/**
 * What [3]/[4]/[5] need beyond the intake. `runAccessLayer` composes the three because the reader [4] only runs when
 * the planner's IntentIR references `$doc_i.<ROLE>`, and the clarification-binding pass sits between them — so the
 * registry treats them as one swappable component rather than re-implementing that order here (D-033).
 */
export interface UnderstandContext {
  turn: number;
  docs: ReadonlyArray<unknown>;
  candidates: ReadonlyArray<unknown>;
  clarifications: ReadonlyArray<{ slot: string; candidate_id: string }>;
  confirm_fx_conversion?: boolean;
  /** SubmitInput.initiated, passed on to the resolver's request shape. */
  initiated?: boolean;
}

/**
 * Facts [7] and [8] need that are settings, not request content: the account, the network, and the enumerated
 * registry sets the assertion postconditions are built from (I-E2: never from simulation).
 */
export interface BuildContext {
  from: string;
  chain_id: number;
  /** Null when no assertion contract is deployed on this network: the request then runs simulation-only. */
  assertion_contract: string | null;
  /** Whether the wallet can run `[assertPre, action, assertPost]` atomically (EIP-7702 smart account). */
  atomic_supported: boolean;
  eth_gas_budget_wei: bigint;
  /** keccak256 of the user's account code at policy-check time (EIP-7702 delegation invariant). */
  expected_user_code_hash: Hex;
  registry_tokens: readonly string[];
  known_spenders: readonly string[];
  /** Session permissions (docs/session-permissions.md). Absent: the app has none, and permission actions are refused. */
  permission?: PermissionBuildContext | undefined;
}

export interface ExplainInput {
  request_id: string;
  resolved: Resolved;
  chain_id: number;
  docs: ReadonlyArray<unknown>;
  /** The sanitised question (values behind handles), for a help question. */
  question: string;
  /** The message holds pasted text (`pastedIn`): help then shows the manual text and never asks the model. */
  pasted?: boolean;
  /** Already parsed against the catalogue (`parseRecent`). */
  recent: ReadonlyArray<RecentOutcome>;
  /** Raw JSON-RPC lookup for an arbitrary tx hash (not restricted to this session's MetaMask sends). */
  lookupTransaction: (hash: Hex) => Promise<{ chainId: number; from: string | null; to: string | null; value: bigint; input: Hex } | null>;
}

export interface ExplanationOutput {
  status: 'EXPLAINED' | 'NOT_FOUND' | 'UNSUPPORTED' | 'HELP';
  facts_panel?: string;
  rendered_narrative?: string;
  /** Deterministic fallback summary shown in the UI when the LLM summary is dropped by G10. */
  fallback_narrative?: string;
  llm_prose_accepted?: boolean;
  summary_dropped?: boolean;
  rejection_reasons?: string[];
  risk_flags?: string[];
  note?: string;
  /** HELP: the checked answer, or null when the post-check dropped it (`rejection_reasons` says why). */
  answer?: string | null;
  dropped?: boolean;
  /** Manual sections: the ones cited, or all given when dropped. */
  sections?: Array<{ id: string; title: string; text: string }>;
  errors?: Array<{ code: string; text: string }>;
}

export interface Components {
  /** [1a] AI2 */
  sanitizer: (input: SanitizeInput) => Sanitized;
  /** [2]–[5] AI1: handle table, planner, quarantined reader and resolver, composed by `runAccessLayer`. */
  understand: (intake: SanitizedIntake, ctx: UnderstandContext) => Promise<{ intent: IntentIR; resolved: Resolved }>;
  /** [8] BC2. Null means simulation-only. */
  assertions: (resolved: Resolved, ctx: BuildContext) => AssertionSpec | null;
  /** [7] BC1. Null means this action cannot be built. */
  builder: (resolved: Resolved, ctx: BuildContext) => UnsignedPayload | null;
  /** [9] BC1 */
  verifier: (payload: UnsignedPayload, spec: AssertionSpec | null, resolved: Resolved, ctx: BuildContext) => Promise<SimulatedBundle>;
  /** K6, BC1: did the mined transaction match the verified payload (and optional per-gas fee cap)? */
  postVerify: (payload: UnsignedPayload, txHash: Hex, maxFeeCapWei?: bigint) => Promise<boolean>;
  /** [4b] Quarantined explainer for Task T3 (optional so existing 6-component configs keep working). */
  explain?: (input: ExplainInput) => Promise<ExplanationOutput | null>;
}

export const COMPONENT_NAMES = ['sanitizer', 'understand', 'assertions', 'builder', 'verifier', 'postVerify'] as const satisfies ReadonlyArray<keyof Components>;
export type ComponentName = (typeof COMPONENT_NAMES)[number];
export type ComponentConfig = Record<ComponentName, 'stub' | 'real'>;

export interface Registry {
  components: Components;
  isStub(name: ComponentName): boolean;
}

/** Throws on a config that names no choice for a component, or asks for a real one nobody supplied. */
export function createRegistry(config: Readonly<Record<string, unknown>>, stubs: Components, real: Partial<Components> = {}): Registry {
  const unknown = Object.keys(config).filter((k) => !(COMPONENT_NAMES as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`unknown components in config: ${unknown.join(', ')}`);
  const stubbed = new Set<ComponentName>();
  const components = {} as Record<ComponentName, unknown>;
  for (const name of COMPONENT_NAMES) {
    const choice = config[name];
    if (choice !== 'stub' && choice !== 'real') throw new Error(`component ${name} must be "stub" or "real"`);
    if (choice === 'real' && !real[name]) throw new Error(`component ${name} is set to "real" but no implementation was supplied`);
    components[name] = choice === 'real' ? real[name] : stubs[name];
    if (choice === 'stub') stubbed.add(name);
  }
  const explain = real.explain ?? stubs.explain;
  if (explain) components['explain' as ComponentName] = explain;
  return { components: components as unknown as Components, isStub: (name) => stubbed.has(name) };
}
