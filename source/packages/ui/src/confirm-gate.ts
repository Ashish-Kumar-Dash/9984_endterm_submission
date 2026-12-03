import type { SignerAdapter } from '@acl/signer';
import type { BroadcastGate } from './broadcast-gate.ts';

/**
 * What `/api/confirm` checks before anything goes to a signer, as a pure function (server.ts calls it).
 *
 * The approval binds the digest on the screen the user pressed Sign on, not whatever is pending when the click arrives:
 * a request rebuilt after it was shown ("Sign this request" re-verifies, policy re-runs) has a new digest, and an old
 * click must not approve it. The "I checked the recipient" box is checked here as well as in the page, so a client that
 * skips the page cannot skip it, and so is the "Yes, send it" box for a correction, an explain request or a hedge
 * (`render_model.words_check`, BUGS #41), and the user's own "ask me twice" preference (R18): the page sends
 * `confirm_twice` only from its second Sign press. All answers are fixed codes the page maps to text.
 */
export interface ConfirmInput {
  digest: string;
  taint_ack: boolean;
  /** Sent by the page's "confirm again" button only, after a first Sign press on a request an ask-twice rule matched. */
  confirm_twice?: boolean;
  /** The "Yes, send it" box, for a request whose words corrected themselves, asked to explain, or hedged (BUGS #41). */
  words_ack?: boolean;
}

export interface PendingForConfirm {
  digest: string;
  render_model: { confirmation: string; fields: ReadonlyArray<{ untrusted?: boolean }>; words_check?: { kind: string } | undefined };
}

export type ConfirmRefusal =
  | { status: 409; error: 'DIGEST_MISMATCH' }
  | { status: 428; error: 'TAINT_ACK_REQUIRED' }
  | { status: 428; error: 'WORDS_ACK_REQUIRED' }
  | { status: 428; error: 'SECOND_CONFIRM_REQUIRED' };

/**
 * `askTwice`: one of the user's "ask me twice" preferences matched the request as the screen showed it (server.ts reads
 * the same rules the Sign screen lists). A preference added while the screen is open is caught by the policy re-run at
 * confirm when it makes the verdict stricter (POLICY_CHANGED); when the request was already explicit for another reason,
 * it applies from the next request.
 */
export function confirmGate(pending: PendingForConfirm, input: ConfirmInput, opts: { askTwice?: boolean } = {}): ConfirmRefusal | null {
  if (input.digest.toLowerCase() !== pending.digest.toLowerCase()) return { status: 409, error: 'DIGEST_MISMATCH' };
  // The same condition as the page's box (Chat.tsx `taint`): every explicit confirmation, also one for typed values (an
  // unknown spender typed back, a near look-alike, bug 104), except one raised only by an ask-twice preference.
  const rm = pending.render_model;
  if (rm.confirmation === 'TAINT_EXPLICIT' && (!opts.askTwice || rm.fields.some((f) => f.untrusted)) && !input.taint_ack) {
    return { status: 428, error: 'TAINT_ACK_REQUIRED' };
  }
  // `words_check` is in the render model the digest binds, so it is the server's copy, not the page's, that asks here.
  // RequestFlow.approve refuses the same approval too; this answers with a code the page can show.
  if (rm.words_check && input.words_ack !== true) return { status: 428, error: 'WORDS_ACK_REQUIRED' };
  if (opts.askTwice && input.confirm_twice !== true) return { status: 428, error: 'SECOND_CONFIRM_REQUIRED' };
  return null;
}

/**
 * Wraps a `SignerAdapter` so `BroadcastGate` only records the approved payload when `sign()` is actually reached
 * (after `Orchestrator.confirm()`'s `FX_SLIPPAGE_EXCEEDED`, `POLICY_CHANGED`, and `sendToWallet()` digest checks pass).
 */
export function withBroadcastApproval(
  baseSigner: SignerAdapter,
  gate: Pick<BroadcastGate, 'approvePayload'>,
  maxFeeCapWei?: bigint,
): SignerAdapter {
  return {
    kind: baseSigner.kind,
    sign(req) {
      gate.approvePayload(req.payload, maxFeeCapWei !== undefined ? { maxFeeCapWei } : undefined);
      return baseSigner.sign(req);
    },
  };
}
