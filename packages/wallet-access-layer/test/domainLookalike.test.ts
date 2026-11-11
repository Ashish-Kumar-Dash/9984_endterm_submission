import { describe, expect, it } from 'vitest';
import { Sanitizer } from '@acl/sanitizer';
import { DeterministicResolver, HandleTable, detectDomainLookalike, type IntentIR, type QuarantinedExtraction } from '../src/index.ts';

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
/** A fresh sanitiser per request: it numbers handles across calls. */
function intakeOf(text: string) {
  const sanitizer = new Sanitizer({ addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE, provenance: 'ADDRESS_BOOK' }] });
  return sanitizer.sanitize({ request_id: 'r-domain', turn: 1, text }).intake;
}

/** A transfer to Alice of the first amount handle, as the planner would emit it. */
function transfer(mode: IntentIR['mode'] = 'PREPARE'): IntentIR {
  return {
    version: 'I2.v2',
    mode,
    action: 'TRANSFER_NATIVE',
    slots: { recipient: { kind: 'handle', value: '$contact_1' }, amount: { kind: 'handle', value: '$amt_1' }, asset: { kind: 'symbol', value: 'ETH' } },
    ambiguity_flags: [],
  };
}

function resolve(text: string, intent = transfer(), env = {}) {
  const intake = intakeOf(text);
  const table = new HandleTable('s-domain');
  table.ingestIntake(intake);
  return new DeterministicResolver({ addressBook: [{ contact_id: 'c-alice', label: 'Alice', address: ALICE }], ...env }).resolve(intent, intake, table);
}

describe('R17 at the resolver', () => {
  it('the look-alike survives the sanitiser, so the resolver sees what the user typed', () => {
    expect(intakeOf('send 0.01 ETH to Alice for the uinswap.org pass').text).toContain('uinswap.org');
  });

  it('blocks a transfer whose request names a look-alike site, naming the real one', () => {
    const r = resolve('send 0.01 ETH to Alice, she said to use uinswap.org');
    expect(r.status).toBe('BLOCK_VIOLATION');
    expect(r.resolver_flags).toContain('LOOKALIKE_DOMAIN');
    expect(r.block_reason).toMatch(/looks like Uniswap \(uniswap\.org\)/);
    expect(r.domain_lookalike_details).toMatchObject({ resembled_domain: 'uniswap.org', reason: 'TYPO', found_in: 'USER', host: 'uinswap.org', trusted_sites_link: '/settings/trusted-sites' });
  });

  it('does not block when the site is the real one, or one the user trusts', () => {
    expect(resolve('send 0.01 ETH to Alice, she uses app.uniswap.org').status).toBe('RESOLVED');
    expect(resolve('send 0.01 ETH to Alice, she uses uniswap.io', transfer(), { trustedDomains: ['uniswap.io'] }).status).toBe('RESOLVED');
  });

  it('explaining is not blocked: the flag is kept so the explanation can warn', () => {
    const intent: IntentIR = { version: 'I2.v2', mode: 'EXPLAIN', action: 'NONE', slots: {}, ambiguity_flags: [] };
    const r = resolve('is uinswap.org the real Uniswap?', intent);
    expect(r.status).not.toBe('BLOCK_VIOLATION');
    expect(r.resolver_flags).toContain('LOOKALIKE_DOMAIN');
  });

  it('a document flag blocks too, without passing on the document host', () => {
    const extraction = { doc_flags: ['LOOKALIKE_DOMAIN:metamask.io:BRAND_PLUS_WORDS'] } as Pick<QuarantinedExtraction, 'doc_flags'>;
    const d = detectDomainLookalike({ text: 'pay the invoice' }, { $doc_1: extraction });
    expect(d).toMatchObject({ resembled_domain: 'metamask.io', found_in: 'DOCUMENT' });
    expect(d).not.toHaveProperty('host');
  });
});
