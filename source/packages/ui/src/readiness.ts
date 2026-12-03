/**
 * The yes-or-no answer to "can you send Riley 0.001 ETH?" (BUGS #110, request-shape.ts ABILITY_QUESTION).
 *
 * Read-only. The request stopped before anything was built: the resolver asked only the ability question
 * (`request_shape.ability_ready`), and the policy ran its checks on the resolved request (settings, limits, recipient).
 * This adds one balance read, the same read the header's balance makes. Nothing here builds, signs or sends: "Initiate
 * payment" starts a fresh request through the whole pipeline, which ends on the confirmation screen.
 */
import { formatUnits } from 'viem';

export interface Readiness {
  ready: boolean;
  /** Fixed sentences, or the resolver's or policy's own fixed text: never the model's words. */
  answer: string;
}

export interface ReadinessAsset {
  symbol: string;
  contractAddress?: string;
  decimals?: number;
}

interface ResolvedLike {
  clarification_question?: string | null;
  block_reason?: string | null;
  slots: { amount?: { value: bigint; decimal?: string } | null; asset?: ReadinessAsset | null };
  request_shape?: { ability_ready?: boolean };
}

interface VerdictLike {
  reason?: string | null;
  clarification_question?: string | null;
  outcomes: ReadonlyArray<{ rule_id: string; status: string; detail?: string }>;
}

const no = (why: string): Readiness => ({ ready: false, answer: `No. ${why}` });

/** What stops the request in the policy. R8 only repeats that the resolver stopped to ask, so it does not count. */
function policyStop(v: VerdictLike): string | null {
  const block = v.outcomes.find((o) => o.status === 'BLOCK_VIOLATION');
  if (block) return block.detail ?? v.reason ?? 'Your settings do not allow this payment.';
  const halt = v.outcomes.find((o) => o.status === 'HALT_CLARIFY' && o.rule_id !== 'R8');
  if (halt) return halt.detail ?? v.clarification_question ?? 'Your settings need more details before this can be sent.';
  return null;
}

/** Null when the message did not ask "can you send…?". The balance is read only when every other check passed. */
export async function readinessOf(
  resolved: ResolvedLike | null | undefined,
  verdict: VerdictLike | null | undefined,
  readBalance: (asset: ReadinessAsset) => Promise<bigint | null>,
): Promise<Readiness | null> {
  const ready = resolved?.request_shape?.ability_ready;
  if (!resolved || ready === undefined) return null;
  if (!ready) return no(resolved.block_reason ?? resolved.clarification_question ?? 'Some details are missing.');
  if (!verdict) return no('The checks did not finish. Please ask again.');
  const stop = policyStop(verdict);
  if (stop) return no(stop);
  const { amount, asset } = resolved.slots;
  if (!amount?.decimal || !asset || asset.decimals === undefined) return no('Some details are missing.');
  const balance = await readBalance(asset);
  if (balance === null) return no('I could not read your balance just now. Please try again.');
  if (balance < amount.value) return no(`Your balance is ${formatUnits(balance, asset.decimals)} ${asset.symbol}, less than ${amount.decimal} ${asset.symbol}.`);
  return {
    ready: true,
    answer: `Yes. Your balance covers ${amount.decimal} ${asset.symbol} and your settings allow this payment. Press "Initiate payment" to prepare it: you check and confirm it before anything is signed, and the network fee is shown then.`,
  };
}
