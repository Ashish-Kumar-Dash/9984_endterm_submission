import type { RenderModel } from '@acl/interfaces';

export type PendingInteraction =
  | { kind: 'HASH_QUESTION' }
  | { kind: 'FX_CONFIRM'; question: string }
  | {
      kind: 'CLARIFY_OPTIONS';
      question: string;
      slot: 'recipient' | 'amount' | 'asset' | 'spender' | 'chain' | 'limit' | 'period' | 'expiry';
      role: string;
      options: Array<{ candidate_id: string; label: string; kind: string }>;
    }
  | { kind: 'CLARIFY_TEXT'; question: string }
  | {
      kind: 'APPROVAL';
      render_model: Pick<RenderModel, 'fields' | 'warnings' | 'assertions_plain' | 'public_disclosure' | 'confirmation'>;
      digest: string;
    };
