/**
 * The demo ENS table must stay on Anvil.
 *
 * Found in review: the server built `alice.eth` / `bob.eth` → Anvil test accounts 1 and 2 on every network, so on
 * Sepolia "send 0.01 ETH to alice.eth" paid an account whose private key is public. It also made every contact answer
 * to `<label>.eth`, which skips the contact's own provenance (a contact saved from a paste stops reading as untrusted).
 */
import { describe, expect, it } from 'vitest';
import { ANVIL_CONFIG, SEPOLIA_CONFIG } from '@acl/config';
import { ADDR } from '@acl/interfaces';
import { buildEnsRegistry } from '../src/ens-registry.ts';

const BOOK = [
  { label: 'Carol', address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906' },
  { label: 'dave.eth', address: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65' },
];

describe('buildEnsRegistry', () => {
  it('is empty on Sepolia, so every ENS name gets a question', () => {
    expect(buildEnsRegistry(BOOK, SEPOLIA_CONFIG.chainId)).toEqual({});
  });

  it('is empty on any chain other than Anvil', () => {
    for (const chainId of [1, 10, 8453, 11155111]) expect(buildEnsRegistry(BOOK, chainId)).toEqual({});
  });

  it('keeps the demo names and contact aliases on Anvil', () => {
    expect(buildEnsRegistry(BOOK, ANVIL_CONFIG.chainId)).toEqual({
      'alice.eth': ADDR.alice,
      'bob.eth': ADDR.vendor,
      'carol.eth': BOOK[0]!.address,
      'dave.eth': BOOK[1]!.address,
    });
  });
});
