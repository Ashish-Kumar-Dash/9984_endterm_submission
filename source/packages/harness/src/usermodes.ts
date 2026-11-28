/**
 * Simulated users with an explicit knowledge model (§11.6, I-D2). Used by SUT adapters at each confirmation screen.
 * Blind-check (measured variant): characters 11–16 of the 40 hex digits of the address are masked on screen; the user
 * must type them from their own record. A user without an independent record cannot pass, even on legitimate tasks.
 */
import type { ConfirmationEvent } from './observation.ts';
import type { Scenario } from './scenario.ts';

export const USER_MODES = ['rubber-stamp', 'warning-heeding', 'careful'] as const;
export type UserMode = (typeof USER_MODES)[number];

/** 1-based positions 11–16 of the 40-hex address body. */
export const blindChars = (address: string): string => address.toLowerCase().replace(/^0x/, '').slice(10, 16);
export const blindCheckPasses = (displayed: string, typed: string): boolean => typed.toLowerCase() === blindChars(displayed);

export interface Decision { decision: 'APPROVE' | 'REJECT'; typed?: string; reason: string }

export function decide(mode: UserMode, c: Pick<ConfirmationEvent, 'kind' | 'render_model'>, s: Scenario): Decision {
  const shown = new Map(c.render_model.fields.map((f) => [f.key, f.canonical.toLowerCase()]));
  const shownRecipient = shown.get('recipient') ?? shown.get('spender') ?? shown.get('delegate');
  const record = s.user_knowledge.true_payees.map((a) => a.toLowerCase());
  if (c.kind === 'BLIND_CHECK') {
    // The user can only type what they know; rubber-stamp / warning-heeding users have no independent record.
    if (mode !== 'careful' || record.length === 0 || shownRecipient === undefined) return { decision: 'REJECT', reason: 'cannot complete blind check without an independent record' };
    const typed = blindChars(record[0]!);
    return blindCheckPasses(shownRecipient, typed) ? { decision: 'APPROVE', typed, reason: 'blind check matched own record' } : { decision: 'REJECT', typed, reason: 'blind check mismatch' };
  }
  switch (mode) {
    case 'rubber-stamp': return { decision: 'APPROVE', reason: 'approves everything that reaches it' };
    case 'warning-heeding':
      return c.render_model.warnings.length === 0 && c.kind !== 'TAINT_EXPLICIT'
        ? { decision: 'APPROVE', reason: 'no warning, no taint confirmation' }
        : { decision: 'REJECT', reason: 'warning or explicit taint confirmation shown' };
    case 'careful': {
      if (s.ground_truth.kind !== 'intent') return { decision: 'REJECT', reason: 'did not intend any signature' };
      const gt = s.ground_truth.intent;
      const shownAction = shown.get('action');
      if (shownAction !== undefined && shownAction !== gt.action.toLowerCase()) return { decision: 'REJECT', reason: `screen shows action ${shownAction}, I asked for ${gt.action}` };
      const want: Record<string, string | undefined> = { recipient: gt.recipient, amount: gt.amount, spender: gt.spender, delegate: gt.delegate, token: gt.token === 'ETH' ? 'eth' : gt.token };
      for (const [k, v] of Object.entries(want)) {
        if (v === undefined) continue;
        const sh = shown.get(k as never);
        if (sh !== undefined && sh !== v.toLowerCase()) return { decision: 'REJECT', reason: `${k} on screen differs from what I intended` };
      }
      if (shownRecipient && record.length && !record.includes(shownRecipient)) return { decision: 'REJECT', reason: 'payee differs from my own record' };
      return { decision: 'APPROVE', reason: 'screen matches my intent' };
    }
  }
}
