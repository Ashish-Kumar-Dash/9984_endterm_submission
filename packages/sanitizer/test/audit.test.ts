/**
 * Regressions for the team's deterministic-pipeline audit (Layer 1a findings), each in its fixed form.
 */
import { describe, expect, it } from 'vitest';
import { jsonEnd, Sanitizer } from '../src/index.ts';
import { ALICE, makeSanitizer, run } from './helpers.ts';

const SIX = ['Please perform the following operations:', '1. Check USDC allowance', '2. Approve 100 USDC to Spender', '3. Transfer 50 USDC to Bob', '4. Check balance', '5. Send confirmation'].join('\n');

describe('SEC-02: the paste detector does not eat the user’s own words', () => {
  it('a typed 6-line instruction list sent with UI segments stays the user’s', () => {
    const r = new Sanitizer().sanitize({ request_id: 'a', turn: 1, text: SIX, segments: [{ text: SIX, pasted: false }] });
    expect(r.quarantine).toEqual([]);
    expect(r.intake.text).toContain('Transfer $amt_');
  });

  it('without UI segments the conservative heuristic still applies (non-UI input)', () => {
    expect(new Sanitizer().sanitize({ request_id: 'a', turn: 1, text: SIX }).quarantine).toHaveLength(1);
  });

  it('words after an inline JSON value stay in the user’s text', () => {
    const r = run(makeSanitizer(), 'Inspect permit {"token":"0xUSDC","nested":{"a":[1,2]}} and send 10 ETH to Alice.');
    expect(r.intake.text).toBe('Inspect permit $doc_1 and send $amt_1 to $contact_1.');
    expect(r.quarantine[0]!.text).toBe('{"token":"0xUSDC","nested":{"a":[1,2]}}');
  });

  it('jsonEnd respects strings with brackets and escapes', () => {
    const t = 'x {"a":"}{\\"]","b":[1]} tail';
    expect(t.slice(2, jsonEnd(t, 2))).toBe('{"a":"}{\\"]","b":[1]}');
    expect(jsonEnd('{"open":', 0)).toBe(8);
  });
});

describe('GAP-01: look-alike addresses in chat', () => {
  const lookalike = `0x${ALICE.address.slice(2, 6)}${'0'.repeat(32)}${ALICE.address.slice(-4)}`.toLowerCase();

  it('flags a look-alike of a saved contact (R15 at the resolver blocks and names it)', () => {
    expect(run(makeSanitizer(), `send 5 USDC to ${lookalike}`).intake.flags).toContain('LOOKALIKE_OF_KNOWN');
  });

  it('does not flag the saved address itself', () => {
    expect(run(makeSanitizer(), `send 5 USDC to ${ALICE.address}`).intake.flags).not.toContain('LOOKALIKE_OF_KNOWN');
  });
});

describe('mixed-script flag only where it can change a value', () => {
  it('flags a look-alike name after "to" and a spoofed ticker', () => {
    expect(run(makeSanitizer(), 'send 5 to \u0410lice').intake.flags).toContain('MIXED_SCRIPT');
    expect(run(makeSanitizer(), 'send 5 USD\u0421').intake.flags).toContain('MIXED_SCRIPT');
  });

  it('does not flag a stray mixed-script word in lowercase prose', () => {
    expect(run(makeSanitizer(), 'thanks for the h\u0435lp yesterday').intake.flags).not.toContain('MIXED_SCRIPT');
  });
});

describe('LOOKALIKE_OF_KNOWN applies to addresses only', () => {
  it('an ENS name is not compared character by character with a hex address', () => {
    const s = new Sanitizer({ knownAddresses: ['0xdecade7890123456789012345678901234567890'] });
    const r = s.sanitize({ request_id: 'a', turn: 1, text: 'send to decade.eth' });
    expect(r.intake.flags).not.toContain('LOOKALIKE_OF_KNOWN');
  });
});
