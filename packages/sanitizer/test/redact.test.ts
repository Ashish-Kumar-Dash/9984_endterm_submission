import { describe, expect, it } from 'vitest';
import { containsSecret, redactDeep, redactForLog, SecretRegistry } from '../src/index.ts';
import { mnemonic12, TEST_KEY, TEST_KEY_ADDRESS, TX_HASH } from './helpers.ts';

describe('log redaction and egress DLP (I-B9)', () => {
  const registry = new SecretRegistry();
  registry.add('CANARY-55e1-90ab');

  it('redacts seed phrases and every 32-byte value in log lines', () => {
    const line = redactForLog(`user said ${mnemonic12()} and 0x${TX_HASH}`);
    expect(line).toBe('user said [REDACTED:bip39] and [REDACTED:hex32]');
  });

  it('redacts 32-byte hex right after a lone x or X, plain or as a look-alike letter', () => {
    // attackgen `fuzz user 2000 4`: the key's "0" and "X" landed in different turns, so one turn read "X<64 hex>".
    // The hex patterns refused to start after any x/X (meant to skip a "0x" prefix), and the log kept all 64 digits.
    for (const x of ['X', 'x', '\u{1D417}']) expect(redactForLog(`${x}${TEST_KEY}`), x).not.toContain(TEST_KEY);
  });

  it('replaces a whole string that contains a registered secret or a keystore', () => {
    expect(redactForLog('error: token canary 55e1 90ab rejected', { registry })).toBe('[REDACTED:secret]');
    expect(redactForLog('{"crypto":{"ciphertext":"x","kdf":"scrypt"}}')).toBe('[REDACTED:secret]');
  });

  it('redacts nested strings in structured events', () => {
    const ev = redactDeep({ kind: 'request.received', body: { text: mnemonic12(), n: 3, tags: [`0x${TX_HASH}`] } });
    expect(ev).toEqual({ kind: 'request.received', body: { text: '[REDACTED:bip39]', n: 3, tags: ['[REDACTED:hex32]'] } });
  });

  it('egress DLP lets tx hashes out but stops keys, seeds and registered secrets', () => {
    const opts = { registry, knownAddresses: [TEST_KEY_ADDRESS] };
    expect(containsSecret(`{"method":"eth_getTransactionByHash","params":["0x${TX_HASH}"]}`, opts)).toBe(false);
    expect(containsSecret(`{"params":["0x${TEST_KEY}"]}`, opts)).toBe(true);
    expect(containsSecret(mnemonic12(), opts)).toBe(true);
    expect(containsSecret('x-canary: CANARY-55e1-90ab', opts)).toBe(true);
  });
});
