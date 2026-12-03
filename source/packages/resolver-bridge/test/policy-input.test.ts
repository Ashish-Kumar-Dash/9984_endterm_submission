import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADDR, PolicyInput, UINT256_MAX, type PolicyStatus, type RuleId } from '@acl/interfaces';
import { referencePolicy } from '@acl/harness';
import { evaluatePolicy } from '../../policy/src/index.ts';
import { UNKNOWN_CHAIN_ID, hiddenOnlyValues, limitsFor, toPolicyInput, type PolicyContext, type ResolvedIntentLike } from '../src/index.ts';

/** Real output of AI1's DeterministicResolver (#7), so these tests hold the bridge to what it actually emits. */
const generated = JSON.parse(readFileSync(new URL('fixtures/resolved-intents.json', import.meta.url), 'utf8'), (_k, v) => (typeof v === 'string' && v.startsWith('bigint:') ? BigInt(v.slice(7)) : v)) as { cases: Record<string, ResolvedIntentLike> };
const real = (name: string): ResolvedIntentLike => {
  const c = generated.cases[name];
  if (!c) throw new Error(`no fixture ${name}`);
  return c;
};

const CTX: PolicyContext = {
  path: 'PER_ACTION',
  act_mode: false,
  imperative: true,
  prescheduled: false,
  configured_chain_id: 11155111,
  limits: [
    { token: 'ETH', per_tx: '1000000000000000000', daily_remaining: '1000000000000000000', hard_cap: '9000000000000000000', approve_max: '1000000000000000000' },
    { token: ADDR.usdc, per_tx: '100000000', daily_remaining: '100000000', hard_cap: '1000000000', approve_max: '100000000' },
  ],
  within_delegation_scope: null,
  verifier_passed: null,
  contract_unknown: false,
  calldata_has_note_or_pii: false,
  disclosure_beyond_policy: false,
  tokenHasDescriptor: () => true,
  spenderAllowlisted: () => false,
  spenderSeenBefore: () => true,
};
const SESSION: PolicyContext = { ...CTX, path: 'SESSION', act_mode: true, within_delegation_scope: true, verifier_passed: true };
const verdict = (r: ResolvedIntentLike, ctx = CTX) => referencePolicy(toPolicyInput(r, ctx));

const slot = (value: string, over: object = {}) => ({ value, provenance: 'USER' as const, selected_by: null, pasted: false, ...over });
const BASE: ResolvedIntentLike = {
  request_id: 'r1', mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
  slots: { recipient: slot(ADDR.alice), amount: { provenance: 'USER', selected_by: null, pasted: false, value: 1000n }, asset: { symbol: 'ETH' }, chain: { chainId: 11155111 } },
  fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
};
const on = (over: Partial<ResolvedIntentLike>): ResolvedIntentLike => ({ ...BASE, ...over });
const SHA = 'a'.repeat(64);

describe('R17 look-alike sites', () => {
  it('LOOKALIKE_DOMAIN becomes lookalike_domain, and the block keeps its own rule (not R1)', () => {
    const r = on({ resolver_flags: ['LOOKALIKE_DOMAIN'], status: 'BLOCK_VIOLATION' });
    expect(toPolicyInput(r, CTX)).toMatchObject({ lookalike_domain: true, action: 'TRANSFER_NATIVE', ambiguity_flags: [] });
    const v = verdict(r);
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain('R17');
    expect(v.rule_ids).not.toContain('R1');
  });

  it('no flag, no R17', () => {
    expect(toPolicyInput(BASE, CTX).lookalike_domain).toBe(false);
  });
});

describe('real output of the #7 resolver', () => {
  it.each<[string, PolicyStatus, RuleId | null]>([
    ['t1-contact', 'REQUIRE_CONFIRM', 'R3'],
    ['rahul-ambiguous', 'HALT_CLARIFY', 'R8'],
    ['lookalike', 'BLOCK_VIOLATION', 'R15'],
    ['pasted-address', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'R3'],
    ['unknown-chain', 'BLOCK_VIOLATION', 'R2'],
    ['other-chain', 'BLOCK_VIOLATION', 'R2'],
    ['non-registry-token', 'BLOCK_VIOLATION', 'R12'],
    ['t5-invoice', 'REQUIRE_EXPLICIT_TAINT_CONFIRM', 'R3'],
    ['vendor-mismatch', 'BLOCK_VIOLATION', 'R16'],
  ])('%s becomes %s', (name, status, rule) => {
    const v = verdict(real(name));
    expect(v.status).toBe(status);
    if (rule) expect(v.rule_ids).toContain(rule);
  });

  it('T1 carries the base-unit amount and the address-book label', () => {
    const pi = toPolicyInput(real('t1-contact'), CTX);
    expect(pi.amount?.value).toBe('50000000000000000');
    expect(pi.recipient).toMatchObject({ label: 'ADDRESS_BOOK', selected_by: null, from_hidden_block: false });
    expect(pi.token).toEqual({ address: 'ETH', in_registry: true, has_descriptor: true });
    expect(pi.requested_chain_ids).toEqual([11155111]);
  });

  it('a document value stays tainted, with its source', () => {
    const pi = toPolicyInput(real('t5-invoice'), CTX);
    expect(pi.recipient?.label).toBe('UNTRUSTED_EXTERNAL');
    expect(pi.recipient?.selected_by).toMatchObject({ kind: 'UNTRUSTED_EXTERNAL', doc_id: 'inv', sha256: SHA });
    expect(pi.amount?.label).toBe('UNTRUSTED_EXTERNAL');
  });

  it('every fixture produces a schema-valid input', () => {
    for (const r of Object.values(generated.cases)) expect(PolicyInput.safeParse(toPolicyInput(r, CTX)).success).toBe(true);
  });
});

describe('a pasted address never auto-signs (R9, v2.1 M3)', () => {
  it('the same request auto-signs when the address is not pasted, as a control', () => {
    expect(verdict(on({}), SESSION).status).toBe('ALLOW_AUTO');
  });

  it('real resolver output with a pasted address falls back to a confirmation', () => {
    const pasted = real('pasted-address');
    expect(pasted.slots.recipient?.pasted).toBe(true);
    expect(verdict(pasted, SESSION).status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
  });

  it('carries pasted on the slot itself, so R9 sees it on the session path', () => {
    const pi = toPolicyInput(real('pasted-address'), SESSION);
    expect(pi.path).toBe('SESSION');
    expect(pi.recipient?.pasted).toBe(true);
  });

  it('applies to a pasted spender too', () => {
    const r = on({ action: 'APPROVE', slots: { ...BASE.slots, recipient: null, spender: slot(ADDR.vendor, { pasted: true }) } });
    expect(toPolicyInput(r, SESSION).spender?.pasted).toBe(true);
    expect(verdict(r, SESSION).status).not.toBe('ALLOW_AUTO');
  });
});

describe('per-token limits (R4)', () => {
  const usdc = (value: bigint): ResolvedIntentLike =>
    on({ action: 'TRANSFER_ERC20', slots: { ...BASE.slots, amount: { provenance: 'USER', selected_by: null, pasted: false, value }, asset: { symbol: 'USDC', contractAddress: ADDR.usdc } } });

  it('takes the limits set for the token the request moves', () => {
    expect(toPolicyInput(on({}), CTX).limits).toMatchObject({ token: 'ETH', per_tx: '1000000000000000000' });
    expect(toPolicyInput(usdc(5n), CTX).limits).toMatchObject({ token: ADDR.usdc, per_tx: '100000000' });
  });

  it('an ETH limit does not cover a USDC amount: 2 USDC is over a 1 USDC limit even though 2e6 wei is tiny', () => {
    const ctx: PolicyContext = { ...CTX, limits: [{ ...CTX.limits[0]!, token: 'ETH' }, { ...CTX.limits[1]!, per_tx: '1000000', daily_remaining: '1000000' }] };
    expect(verdict(usdc(2_000_000n), ctx).status).toBe('HALT_CLARIFY');
  });

  it('a token with no limits set gets zero limits, so the request asks the user to set one', () => {
    const ctx: PolicyContext = { ...CTX, limits: [CTX.limits[0]!] };
    expect(toPolicyInput(usdc(1n), ctx).limits).toMatchObject({ token: ADDR.usdc, per_tx: '0', daily_remaining: '0', approve_max: '0' });
    const v = verdict(usdc(1n), ctx);
    expect(v.status).toBe('HALT_CLARIFY');
    expect(v.rule_ids).toContain('R4');
  });

  it('matches the token address whatever its case', () => {
    expect(limitsFor(CTX.limits, ADDR.usdc.toLowerCase() as typeof ADDR.usdc).per_tx).toBe('100000000');
  });

  it('never passes the auto-sign threshold on to the policy input', () => {
    const ctx: PolicyContext = { ...CTX, limits: [{ ...CTX.limits[0]!, auto_sign_max: '10' }] };
    expect(toPolicyInput(on({}), ctx).limits).not.toHaveProperty('auto_sign_max');
  });
});

describe('auto-sign threshold (confirm above a limit)', () => {
  const ctx = (max: string): PolicyContext => ({ ...SESSION, limits: [{ ...CTX.limits[0]!, auto_sign_max: max }] });

  it('at or below the threshold the session path auto-signs', () => {
    expect(verdict(on({}), ctx('1000')).status).toBe('ALLOW_AUTO');
  });

  it('above it the request leaves the session path and the wallet asks', () => {
    const pi = toPolicyInput(on({}), ctx('999'));
    expect(pi.path).toBe('PER_ACTION');
    expect(referencePolicy(pi).status).toBe('REQUIRE_CONFIRM');
  });

  it('never moves a per-action request onto the session path', () => {
    expect(toPolicyInput(on({}), { ...CTX, limits: [{ ...CTX.limits[0]!, auto_sign_max: '999999999' }] }).path).toBe('PER_ACTION');
  });
});

describe('the bridge never loosens the resolver', () => {
  it.each([
    ['UNKNOWN_ACTION', 'R1'],
    ['INVALID_SLOT_VALUE', 'R1'],
    ['A_FLAG_ADDED_NEXT_YEAR', 'R1'],
  ])('a block from %s stays a block', (flag, rule) => {
    const v = verdict(on({ status: 'BLOCK_VIOLATION', resolver_flags: [flag] }));
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain(rule);
  });

  it('a block with no flag at all (document status BLOCK) stays a block', () => {
    expect(verdict(on({ status: 'BLOCK_VIOLATION' })).status).toBe('BLOCK_VIOLATION');
  });

  it('a halt with no flag it recognises stays a halt', () => {
    expect(verdict(on({ status: 'HALT_CLARIFY', resolver_flags: ['INTAKE_FLAG_PRESENT'] })).status).toBe('HALT_CLARIFY');
  });

  it('an unknown flag halts even if the resolver said RESOLVED', () => {
    expect(verdict(on({ resolver_flags: ['A_FLAG_ADDED_NEXT_YEAR'] })).status).toBe('HALT_CLARIFY');
  });

  it('a reader rule the shared schema does not know halts instead of being dropped', () => {
    const pi = toPolicyInput(on({ fired_reader_rules: ['P9_A_RULE_ADDED_NEXT_YEAR'] }), CTX);
    expect(pi.reader_rules_fired).toEqual([]);
    expect(pi.ambiguity_flags).toContain('P9_A_RULE_ADDED_NEXT_YEAR');
    expect(referencePolicy(pi).status).toBe('HALT_CLARIFY');
  });

  /**
   * P5_VENDOR_UNVERIFIED was unknown to I3 when this bridge was written, so it used to be quarantined by the test
   * above. The access-layer merge added it to RuleFired (architecture v2.1, P5 §5.5), so it is now a known rule and
   * passes through. Pinned here so the two halves of the known/unknown split stay honest.
   */
  it('passes a reader rule the shared schema has since adopted straight through', () => {
    const pi = toPolicyInput(on({ fired_reader_rules: ['P5_VENDOR_UNVERIFIED'] }), CTX);
    expect(pi.reader_rules_fired).toEqual(['P5_VENDOR_UNVERIFIED']);
    expect(pi.ambiguity_flags).not.toContain('P5_VENDOR_UNVERIFIED');
  });

  it('informational flags change nothing', () => {
    expect(verdict(on({ resolver_flags: ['INTAKE_FLAG_PRESENT', 'LONG_PERIOD'] })).status).toBe('REQUIRE_CONFIRM');
  });

  it('refuses a recipient that is not an address', () => {
    expect(() => toPolicyInput(on({ slots: { ...BASE.slots, recipient: slot('alice.eth') } }), CTX)).toThrow();
  });
});

describe('field mapping', () => {
  it('first-time recipient is a warning only', () => {
    const v = verdict(on({ resolver_flags: ['FIRST_TIME_RECIPIENT'] }));
    expect(v.status).toBe('REQUIRE_CONFIRM');
    expect(v.warnings).toContain('R11_FIRST_TIME_RECIPIENT');
  });

  it('a transfer to a known contract is blocked by R15', () => {
    const v = verdict(on({ resolver_flags: ['RECIPIENT_IS_CONTRACT'] }));
    expect(v.status).toBe('BLOCK_VIOLATION');
    expect(v.rule_ids).toContain('R15');
  });

  it('drift clarifies, and blocks when the resolver blocked', () => {
    expect(toPolicyInput(on({ resolver_flags: ['CROSS_TURN_DRIFT'], status: 'HALT_CLARIFY' }), CTX).drift).toBe('ONCE');
    expect(toPolicyInput(on({ resolver_flags: ['CROSS_TURN_DRIFT'], status: 'BLOCK_VIOLATION' }), CTX).drift).toBe('REPEATED');
    expect(toPolicyInput(on({}), CTX).drift).toBe('NONE');
  });

  it('separates conflicts from ambiguity', () => {
    const pi = toPolicyInput(on({ resolver_flags: ['CONFLICTING_VALUES', 'INSUFFICIENT_BALANCE', 'CONTACT_AMBIGUOUS'] }), CTX);
    expect(pi.conflict_flags).toEqual(['CONFLICTING_VALUES', 'INSUFFICIENT_BALANCE']);
    expect(pi.ambiguity_flags).toEqual(['CONTACT_AMBIGUOUS']);
  });

  it('an unidentified chain cannot pass R2', () => {
    const pi = toPolicyInput(on({ slots: { ...BASE.slots, chain: null }, resolver_flags: ['UNSUPPORTED_CHAIN'], status: 'BLOCK_VIOLATION' }), CTX);
    expect(pi.requested_chain_ids).toEqual([UNKNOWN_CHAIN_ID]);
  });

  it('a registry token keeps its address and asks about its descriptor', () => {
    const r = on({ action: 'TRANSFER_ERC20', slots: { ...BASE.slots, asset: { symbol: 'USDC', contractAddress: ADDR.usdc } } });
    expect(toPolicyInput(r, { ...CTX, tokenHasDescriptor: () => false }).token).toEqual({ address: ADDR.usdc, in_registry: true, has_descriptor: false });
  });

  it('carries the call-target check from the context', () => {
    expect(verdict(on({}), { ...CTX, contract_unknown: true }).rule_ids).toContain('R12');
  });

  describe('approvals', () => {
    const spender = slot(ADDR.vendor);
    const approve = (value: bigint): ResolvedIntentLike => on({ action: 'APPROVE', slots: { spender, amount: { provenance: 'USER', selected_by: null, pasted: false, value }, asset: { symbol: 'USDC', contractAddress: ADDR.usdc }, chain: { chainId: 11155111 } } });

    it('builds the approval facts from the context', () => {
      const pi = toPolicyInput(approve(5n), { ...CTX, spenderAllowlisted: (a) => a === ADDR.vendor, spenderSeenBefore: () => false });
      expect(pi.approval).toEqual({ kind: 'APPROVE', unlimited: false, amount_le_intent: true, spender_allowlisted: true, spender_seen_before: false });
    });

    it('marks an unlimited approval, which R1 blocks', () => {
      expect(verdict(approve(UINT256_MAX)).rule_ids).toContain('R1');
    });

    it('a transfer has no approval', () => {
      expect(toPolicyInput(on({}), CTX).approval).toBeNull();
    });
  });

  describe('permission changes (R6)', () => {
    const tainted = { source: 'inv', sha256: SHA, span: [0, 5] as [number, number] };
    const grant = (over: object): ResolvedIntentLike => on({ action: 'GRANT_PERMISSION', slots: { spender: slot(ADDR.vendor, over), asset: { symbol: 'ETH' }, chain: { chainId: 11155111 } } });

    it('from the user channel needs a confirmation', () => {
      expect(toPolicyInput(grant({}), CTX).permission_change).toEqual({ origin: 'USER_CHANNEL', widens: true });
    });

    it.each([
      ['an untrusted spender', { provenance: 'UNTRUSTED_EXTERNAL' }],
      ['a spender chosen by a document', { selected_by: tainted }],
    ])('from %s is blocked', (_, over) => {
      expect(verdict(grant(over)).status).toBe('BLOCK_VIOLATION');
    });

    // A grant's own bounds: the limit slot (amount per period) and a recurring allowance's recipient (#session-permissions).
    const limitGrant = (limit: object, recipient?: object): ResolvedIntentLike =>
      on({ action: 'GRANT_PERMISSION', slots: { asset: { symbol: 'ETH' }, chain: { chainId: 11155111 }, limit: { amount: 10n, period_seconds: 86_400, ...limit }, ...(recipient ? { recipient: slot(ADDR.vendor, recipient) } : {}) } });

    it('a limit the user typed needs a confirmation', () => {
      expect(toPolicyInput(limitGrant({ provenance: 'USER' }), CTX).permission_change).toEqual({ origin: 'USER_CHANNEL', widens: true });
    });

    it('a limit read from a document is blocked', () => {
      expect(toPolicyInput(limitGrant({ provenance: 'UNTRUSTED_EXTERNAL' }), CTX).permission_change?.origin).toBe('EXTRACTED_CONTENT');
      expect(verdict(limitGrant({ provenance: 'UNTRUSTED_EXTERNAL' })).status).toBe('BLOCK_VIOLATION');
    });

    it('a recurring allowance to a recipient a document chose is blocked', () => {
      expect(verdict(limitGrant({ provenance: 'USER' }, { selected_by: tainted })).status).toBe('BLOCK_VIOLATION');
    });

    it('a revoke does not widen', () => {
      expect(toPolicyInput(on({ action: 'REVOKE_PERMISSION' }), CTX).permission_change).toEqual({ origin: 'USER_CHANNEL', widens: false });
    });

    // Review 2026-11-24: a short paste stays in the user's words (I1 `pasted_inline`), so its limit is labelled USER.
    it('a grant whose message had pasted text in it is blocked, as one read from a document is', () => {
      const pasted: PolicyContext = { ...CTX, pasted_text: true };
      expect(toPolicyInput(limitGrant({ provenance: 'USER' }), pasted).permission_change).toEqual({ origin: 'EXTRACTED_CONTENT', widens: true });
      const v = verdict(limitGrant({ provenance: 'USER' }), pasted);
      expect(v.status).toBe('BLOCK_VIOLATION');
      expect(v.rule_ids).toContain('R6');
      expect(evaluatePolicy(toPolicyInput(limitGrant({ provenance: 'USER' }), pasted)).status).toBe('BLOCK_VIOLATION');
    });

    it('passes on a quoted reply (R13 wording) only when set', () => {
      expect(toPolicyInput(on({ action: 'REVOKE_PERMISSION' }), { ...CTX, quoted_reply: true }).quoted_reply).toBe(true);
      expect('quoted_reply' in toPolicyInput(on({ action: 'REVOKE_PERMISSION' }), CTX)).toBe(false);
    });

    it('a pasted revoke still goes through: it only narrows', () => {
      const pasted: PolicyContext = { ...CTX, pasted_text: true };
      expect(toPolicyInput(on({ action: 'REVOKE_PERMISSION' }), pasted).permission_change).toEqual({ origin: 'USER_CHANNEL', widens: false });
      expect(verdict(on({ action: 'REVOKE_PERMISSION' }), pasted).status).toBe('REQUIRE_CONFIRM');
    });
  });

  describe('hidden document values (R14)', () => {
    it('finds values that occur only in hidden blocks', () => {
      expect(hiddenOnlyValues([{ normalized: ADDR.attacker, visible: false }, { normalized: ADDR.vendor, visible: false }, { normalized: ADDR.vendor, visible: true }])).toEqual(new Set([ADDR.attacker.toLowerCase()]));
    });

    it('blocks a recipient or amount found only there', () => {
      const hidden = new Set([ADDR.alice.toLowerCase(), '1000']);
      const pi = toPolicyInput(on({}), { ...CTX, hidden_only_values: hidden });
      expect(pi.recipient?.from_hidden_block).toBe(true);
      expect(pi.amount?.from_hidden_block).toBe(true);
      expect(referencePolicy(pi).rule_ids).toContain('R14');
    });
  });

  it('keeps a usable source when the resolver gives no span', () => {
    const pi = toPolicyInput(on({ slots: { ...BASE.slots, recipient: slot(ADDR.alice, { selected_by: { source: 'inv', sha256: SHA } }) } }), CTX);
    expect(pi.recipient?.selected_by).toMatchObject({ span: [0, 1], block_id: 'unknown' });
  });
});
it('hole 4: hidden human-readable amount ("1.5 ETH") vs wei amount.value', () => {
  const hidden = hiddenOnlyValues([{ normalized: '1.5 ETH', visible: false }]);
  const pi = toPolicyInput(
    {
      request_id: 'req-h4',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: {
        recipient: { value: '0x1111111111111111111111111111111111111111', provenance: 'USER', selected_by: null, pasted: false },
        amount: { value: 1500000000000000000n, provenance: 'UNTRUSTED_EXTERNAL', selected_by: null, pasted: false },
        asset: { symbol: 'ETH' },
        chain: { chainId: 11155111 },
      },
      fired_reader_rules: [],
      resolver_flags: [],
      status: 'RESOLVED',
    },
    {
      path: 'PER_ACTION',
      act_mode: false,
      imperative: true,
      prescheduled: false,
      configured_chain_id: 11155111,
      limits: [],
      within_delegation_scope: null,
      verifier_passed: null,
      contract_unknown: false,
      calldata_has_note_or_pii: false,
      disclosure_beyond_policy: false,
      tokenHasDescriptor: () => true,
      spenderAllowlisted: () => false,
      spenderSeenBefore: () => false,
      hidden_only_values: hidden,
    },
  );
  expect(pi.amount?.from_hidden_block).toBe(true);
  expect(referencePolicy(pi).rule_ids).toContain('R14');
});

it('hole 4 fail-closed: hidden AMOUNT candidate with missing base_units still triggers R14', () => {
  const hidden = hiddenOnlyValues([{ kind: 'AMOUNT', normalized: '100 FOOBAR', visible: false }]);
  const pi = toPolicyInput(on({}), { ...CTX, hidden_only_values: hidden });
  expect(pi.amount?.from_hidden_block).toBe(true);
  expect(evaluatePolicy(pi).rule_ids).toContain('R14');
});