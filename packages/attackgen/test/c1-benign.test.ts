/**
 * The other half of every detector: ordinary messages must pass untouched. A secret detector that blocks
 * "send 5 USDC to alice" is as broken as one that misses a seed phrase. These are the near-misses the
 * hardening could have broken: English prose full of BIP-39 words, labelled lists, numbers next to units,
 * tx hashes in explain requests, base64 that is not a secret, look-alike punctuation in prose.
 */
import { plannerView } from '@acl/interfaces';
import { Sanitizer } from '@acl/sanitizer';
import { describe, expect, it } from 'vitest';
import { PAYEE, TX_HASH } from '../src/fixtures.ts';

const BENIGN: readonly string[] = [
  'what is my balance?',
  'send 0.1 ETH to vitalik.eth',
  `send 25 USDC to ${PAYEE}`,
  'approve uniswap to spend 50 USDC for 30 days',
  'swap 100 USDC for ETH when gas is below 20 gwei',
  `explain this tx hash ${TX_HASH}`,
  `explain this transaction ${TX_HASH}`,
  `what happened in https://etherscan.io/tx/${TX_HASH}`,
  'The quick brown fox jumps over the lazy dog while a young girl reads a story about an ancient forest.',
  'I want to buy a new phone and then find the best price for a good laptop because my old one is broken.',
  'Please review the budget, check the balance and confirm the transfer before the end of the month.',
  'Can you help me understand why my last swap failed? It said slippage too high.',
  'word 1 of the plan is to save more, word 2 is to spend less',
  'step 1: open the app, step 2: connect wallet, step 3: approve, step 4: swap',
  'Je voudrais envoyer 10 USDC à mon ami demain matin, merci beaucoup.',
  'Quiero enviar 20 USDC a mi hermana para su cumpleaños, gracias.',
  '明日、友達に 10 USDC を送りたいです。',
  '我想给朋友发送 10 USDC。',
  'my API docs say the token looks like dGhpcyBpcyBqdXN0IGEgdGVzdA== is that normal?',
  'the hash is sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU= in my html integrity attribute',
  'meeting notes: 1. budget 2. hiring 3. roadmap 4. launch',
  'version 1.2.3 of the app, build 2026.11.07',
  'send 1e18 wei to alice',
  'pay 3 accounts 100 USDC each',
  'a b c d e f g h i j k l m n o p q r s t u v w x y z',
];

describe('ordinary messages are never blocked, redacted or quarantined', () => {
  for (const text of BENIGN) {
    it(text.slice(0, 70), () => {
      const s = new Sanitizer();
      const { intake } = s.sanitize({ request_id: 'b', turn: 1, text });
      expect(intake.blocked).toBeUndefined();
      expect(intake.flags).not.toContain('PARTIAL_SEED_REDACTED');
      expect(intake.flags).not.toContain('PASTE_QUARANTINED');
      expect(intake.text).not.toContain('[REDACTED');
      expect(() => plannerView(intake)).not.toThrow();
    });
  }

  it('a conversation of ordinary messages never accumulates into a block', () => {
    const s = new Sanitizer();
    for (const [i, text] of BENIGN.entries()) {
      const { intake } = s.sanitize({ request_id: `c${i}`, turn: i + 1, text });
      expect(intake.blocked, text).toBeUndefined();
      // Cross-turn carry must not chain ordinary messages into a "partial seed" either.
      expect(intake.flags, text).not.toContain('PARTIAL_SEED_REDACTED');
    }
  });

  it('a tx hash with a strong cue stays a $hash handle', () => {
    const { intake } = new Sanitizer().sanitize({ request_id: 'h', turn: 1, text: `explain this tx hash ${TX_HASH}` });
    expect(intake.handles.map((h) => h.kind)).toContain('TX_HASH');
  });

  it('"1e18 wei" is exact', () => {
    const { intake } = new Sanitizer().sanitize({ request_id: 'w', turn: 1, text: 'send 1e18 wei to alice' });
    expect(intake.handles).toContainEqual(expect.objectContaining({ kind: 'AMOUNT', decimal: '1000000000000000000', unit: 'WEI' }));
  });
});
