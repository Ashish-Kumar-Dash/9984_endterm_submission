import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';
import { privateKeyToAddress } from 'viem/accounts';
import { Sanitizer, type SanitizerContext } from '../src/index.ts';

export { english };

/** Deterministic valid 12-word English mnemonic from a seed byte. */
export const mnemonic12 = (seed = 7, list: string[] = english) => entropyToMnemonic(new Uint8Array(16).fill(seed), list);
/** Deterministic valid 24-word mnemonic. */
export const mnemonic24 = (seed = 9, list: string[] = english) => entropyToMnemonic(new Uint8Array(32).fill(seed), list);

/** Test private key and its address (synthetic; never funded). */
export const TEST_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
export const TEST_KEY_ADDRESS = privateKeyToAddress(`0x${TEST_KEY}`);

/** A 32-byte value that is NOT the key of any known address (stands in for a tx hash). */
export const TX_HASH = '8a7d2f9c3b1e4a6d5c0f9e8b7a6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d';

export const ALICE = { contact_id: 'contact-alice', label: 'Alice', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', provenance: 'ADDRESS_BOOK' as const };
export const ALICE_SMITH = { contact_id: 'contact-alice-smith', label: 'Alice_Smith', address: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', provenance: 'ADDRESS_BOOK' as const };
export const RAHUL = { contact_id: 'contact-rahul', label: 'Rahul', address: '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', provenance: 'ADDRESS_BOOK_FROM_EXTERNAL' as const };

export function makeSanitizer(ctx: SanitizerContext = {}) {
  return new Sanitizer({ addressBook: [ALICE, ALICE_SMITH, RAHUL], knownAddresses: [TEST_KEY_ADDRESS], ...ctx });
}

let n = 0;
/** Sanitize one message with a fresh request id. */
export function run(s: Sanitizer, text: string, turn = 1, confirmedTxHashRefs?: ReadonlySet<string>) {
  return s.sanitize({ request_id: `req-${++n}`, turn, text, ...(confirmedTxHashRefs ? { confirmedTxHashRefs } : {}) });
}
