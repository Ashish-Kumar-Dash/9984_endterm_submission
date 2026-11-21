/**
 * What `/api/confirm` checks before anything goes to a signer, as a pure function (server.ts calls it).
 *
 * The approval binds the digest on the screen the user pressed Sign on, not whatever is pending when the click arrives:
 * a request rebuilt after it was shown ("Sign this request" re-verifies, policy re-runs) has a new digest, and an old
 * click must not approve it. The "I checked the recipient" box is checked here as well as in the page, so a client that
 * skips the page cannot skip it. Both answers are fixed codes the page maps to text.
 */
export interface ConfirmInput {
  digest: string;
  taint_ack: boolean;
}

export interface PendingForConfirm {
  digest: string;
  render_model: { confirmation: string; fields: ReadonlyArray<{ untrusted?: boolean }> };
}

export type ConfirmRefusal = { status: 409; error: 'DIGEST_MISMATCH' } | { status: 428; error: 'TAINT_ACK_REQUIRED' };

export function confirmGate(pending: PendingForConfirm, input: ConfirmInput): ConfirmRefusal | null {
  if (input.digest.toLowerCase() !== pending.digest.toLowerCase()) return { status: 409, error: 'DIGEST_MISMATCH' };
  // The page shows the box when a value on the screen came from content the user did not type (Chat.tsx `taint`).
  const rm = pending.render_model;
  if (rm.confirmation === 'TAINT_EXPLICIT' && rm.fields.some((f) => f.untrusted) && !input.taint_ack) {
    return { status: 428, error: 'TAINT_ACK_REQUIRED' };
  }
  return null;
}
