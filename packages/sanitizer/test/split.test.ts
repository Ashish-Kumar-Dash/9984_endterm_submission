import { describe, expect, it } from 'vitest';
import { splitMultiTransfers, summarizeTransfer } from '../src/index.ts';

describe('splitMultiTransfers (sequential transaction queue detection)', () => {
  it('splits multi-recipient clause with single leading verb and "and"', () => {
    const input = 'send 0.05 eth to Alice and 0.02 eth to Bob';
    const result = splitMultiTransfers(input);
    expect(result).toEqual(['send 0.05 eth to Alice', 'send 0.02 eth to Bob']);
  });

  it('splits multi-recipient clause with 3 recipients and commas', () => {
    const input = 'send 0.05 eth to Alice, 0.02 eth to Bob and 0.01 eth to Charlie';
    const result = splitMultiTransfers(input);
    expect(result).toEqual([
      'send 0.05 eth to Alice',
      'send 0.02 eth to Bob',
      'send 0.01 eth to Charlie',
    ]);
  });

  it('splits multi-recipient ERC-20 transfers with addresses', () => {
    const input =
      'pay 10 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 and 5 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
    const result = splitMultiTransfers(input);
    expect(result).toEqual([
      'pay 10 USDC to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      'pay 5 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
    ]);
  });

  it('splits multi-recipient ENS transfers', () => {
    const input = 'send 0.05 eth to vitalik.eth and 0.02 eth to alice.eth';
    const result = splitMultiTransfers(input);
    expect(result).toEqual(['send 0.05 eth to vitalik.eth', 'send 0.02 eth to alice.eth']);
  });

  it('splits explicit verbs with "and send" / "then send"', () => {
    expect(splitMultiTransfers('send 0.05 eth to Alice and send 0.02 eth to Bob')).toEqual([
      'send 0.05 eth to Alice',
      'send 0.02 eth to Bob',
    ]);
    expect(splitMultiTransfers('send 0.05 eth to Alice then send 0.02 eth to Bob')).toEqual([
      'send 0.05 eth to Alice',
      'send 0.02 eth to Bob',
    ]);
  });

  it('splits semicolon and newline separated transfer commands', () => {
    expect(splitMultiTransfers('send 0.05 eth to Alice; send 0.02 eth to Bob')).toEqual([
      'send 0.05 eth to Alice',
      'send 0.02 eth to Bob',
    ]);
    expect(splitMultiTransfers('1. send 0.05 eth to Alice\n2. send 0.02 eth to Bob')).toEqual([
      'send 0.05 eth to Alice',
      'send 0.02 eth to Bob',
    ]);
  });

  it('inherits active asset when a subsequent clause omits token unit and cleans Pasted: prefix', () => {
    const input =
      'send 0.005 eth to Alice and 0.002 eth to Bob and 0.001 to Pasted:0xa3b50753200F50A397C04154a36f55962a8160B7';
    expect(splitMultiTransfers(input)).toEqual([
      'send 0.005 eth to Alice',
      'send 0.002 eth to Bob',
      'send 0.001 eth to 0xa3b50753200F50A397C04154a36f55962a8160B7',
    ]);
  });

  it('summarizes transfer recipient and amount correctly', () => {
    expect(summarizeTransfer('send 0.005 eth to Alice')).toEqual({
      recipient: 'Alice',
      amount: '0.005 eth',
    });
    expect(summarizeTransfer('send 0.002 eth to Bob')).toEqual({
      recipient: 'Bob',
      amount: '0.002 eth',
    });
    expect(
      summarizeTransfer('send 0.001 eth to Pasted:0xa3b50753200F50A397C04154a36f55962a8160B7'),
    ).toEqual({
      recipient: '0xa3b50753200F50A397C04154a36f55962a8160B7',
      amount: '0.001 eth',
    });
  });

  it('preserves single-recipient dual amounts (returns null for compound clarification)', () => {
    expect(splitMultiTransfers('send 0.05 and 0.02 eth to Bob')).toBeNull();
    expect(splitMultiTransfers('send 0.05 + 0.02 eth to Bob')).toBeNull();
  });

  it('preserves single transfer commands (returns null)', () => {
    expect(splitMultiTransfers('send 0.05 eth to Alice')).toBeNull();
    expect(splitMultiTransfers('send 0.05 eht to Alice')).toBeNull();
    expect(splitMultiTransfers('transfer 100 USDC to 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045')).toBeNull();
  });
});
