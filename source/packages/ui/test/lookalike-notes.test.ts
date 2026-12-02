/** The look-alike sentences the chat shows when R15 or R17 blocked a request (src/lookalike-notes.ts). */
import { describe, expect, it } from 'vitest';
import type { Submission } from '@acl/orchestrator';
import { lookalikeMessage, domainLookalikeMessage } from '@acl/lookalike';
import { lookalikeNotes, refusalReason } from '../src/lookalike-notes.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ADDRESS = lookalikeMessage({ label: 'Alice', address: ALICE });
const SITE = domainLookalikeMessage({ known: { label: 'Uniswap', domain: 'uniswap.org' }, reason: 'TYPO' } as Parameters<typeof domainLookalikeMessage>[0]);

const sub = (rules: string[], status = 'BLOCK_VIOLATION') => ({
  resolved: {
    lookalike_details: { resembled_label: 'Alice', resembled_address: ALICE, message: ADDRESS, address_book_link: '/settings/address-book' },
    domain_lookalike_details: { message: SITE },
  },
  verdict: { outcomes: rules.map((rule_id) => ({ rule_id, status })) },
}) as unknown as Submission;

describe('lookalikeNotes', () => {
  it('names the saved contact an address resembles when R15 blocked', () => {
    expect(lookalikeNotes(sub(['R15']))).toEqual([ADDRESS]);
    expect(ADDRESS).toContain('Alice');
  });

  it('names the real site a link resembles when R17 blocked', () => {
    expect(lookalikeNotes(sub(['R17']))).toEqual([SITE]);
    expect(SITE).toContain('uniswap.org');
  });

  it('says nothing when neither rule blocked, or nothing was resolved', () => {
    expect(lookalikeNotes(sub(['R4']))).toEqual([]);
    expect(lookalikeNotes(sub(['R15'], 'PASS'))).toEqual([]);
    expect(lookalikeNotes(undefined)).toEqual([]);
  });
});

describe('refusalReason', () => {
  const blocked = (rule: string, block_reason: string | null) => ({ resolved: { status: 'BLOCK_VIOLATION', block_reason }, verdict: { outcomes: [{ rule_id: rule, status: 'BLOCK_VIOLATION' }] } }) as unknown as Submission;
  it("gives the resolver's own reason when policy saw the block only as R1", () => {
    expect(refusalReason(blocked('R1', 'The amount is zero, so nothing would be sent. How much should I send?'))).toMatch(/^The amount is zero/);
  });
  it('leaves a block policy names itself, or one with no reason, to the verdict', () => {
    expect(refusalReason(blocked('R15', 'look-alike'))).toBeUndefined();
    expect(refusalReason(blocked('R1', null))).toBeUndefined();
  });
});
