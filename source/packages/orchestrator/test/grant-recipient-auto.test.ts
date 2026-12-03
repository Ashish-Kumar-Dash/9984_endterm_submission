/**
 * Bug 108: R9 refused to auto-sign a session payment whose recipient is a contact saved from pasted text
 * (ADDRESS_BOOK_FROM_EXTERNAL), even when that recipient is exactly the one the live grant names. The user confirmed
 * that address on the grant's own confirmation screen (digest-bound; the ERC-7715 recipient lives in the permission
 * record), so only that address, compared as an address, may auto-sign. Everything else keeps its confirmation.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getAddress, parseEther, type Address } from 'viem';
import { ADDR, type PolicyInput } from '@acl/interfaces';
import { evaluatePolicy } from '@acl/policy';
import { AuditLog, Orchestrator, createRegistry, createStubs, type PermissionRecord, type Resolved, type SessionPermissions, type Settings } from '../src/index.ts';

const SESSION_KEY = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
const BOB = getAddress(ADDR.vendor);
const CAROL = getAddress(ADDR.attacker);
const NOW = 1_800_000_000;
const ONE_ETH = (10n ** 18n).toString();

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const grantTo = (recipient: Address | null): PermissionRecord => ({
  id: `0x${'11'.repeat(32)}`, chain_id: 31337, account: getAddress(ADDR.user), via: 'ERC7715',
  scope: { chain_id: 31337, delegator: getAddress(ADDR.user), delegate: SESSION_KEY, token: 'ETH', period_amount: parseEther('0.1'), period_seconds: 86_400, start: NOW - 60, expiry: NOW + 86_400, recipient },
  delegation: {} as never, recipient_onchain: false, request_id: 'grant', status: 'ACTIVE', granted_at: new Date(NOW * 1000).toISOString(),
});

/** "send 0.05 ETH to <contact>" as [5] resolves it, the contact saved from pasted text. */
const pay = (to: Address): Resolved => ({
  request_id: crypto.randomUUID(), mode: 'EXECUTE', action: 'TRANSFER_NATIVE',
  slots: {
    recipient: { value: to, provenance: 'ADDRESS_BOOK_FROM_EXTERNAL', selected_by: null, pasted: false },
    amount: { value: parseEther('0.05'), provenance: 'USER', selected_by: null, pasted: false },
    asset: { symbol: 'ETH' }, chain: { chainId: 31337 },
  } as Resolved['slots'],
  fired_reader_rules: [], resolver_flags: [], status: 'RESOLVED',
});

function run(resolved: Resolved, opts: { grant?: PermissionRecord; session?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'grant-recipient-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'cd'.repeat(32) });
  logs.push(log);
  const settings: Settings = {
    from: ADDR.user, chain_id: 31337, path: opts.session ? 'SESSION' : 'PER_ACTION', act_mode: opts.session === true, within_delegation_scope: null,
    limits: [{ token: 'ETH', per_tx: ONE_ETH, daily_remaining: ONE_ETH, hard_cap: ONE_ETH, approve_max: '0' }],
  };
  const registry = createRegistry(Object.fromEntries(['sanitizer', 'understand', 'assertions', 'builder', 'verifier', 'postVerify'].map((n) => [n, 'stub'])), createStubs({ chain_id: 31337, addressBook: [], pastCounterparties: [] }));
  registry.components.understand = async () => ({ intent: { version: 'I2.v2', mode: 'EXECUTE', action: resolved.action, slots: {}, ambiguity_flags: [] } as never, resolved });
  const live = opts.grant ? [opts.grant] : [];
  const permissions: SessionPermissions = {
    sessionAddress: () => SESSION_KEY, grantVia: 'ERC7715', delegatorReady: () => true, now: () => NOW,
    store: { active: () => live[0] ?? null, activeAll: () => live, add: () => undefined as never, markRevoked: () => undefined as never },
    available: async () => parseEther('0.1'),
  };
  const o = new Orchestrator({ registry, log, settings, permissions });
  return o.submit({ request_id: resolved.request_id, turn: 1, text: 'send 0.05 ETH to Bob', segments: [{ text: 'send 0.05 ETH to Bob', pasted: false }] });
}

describe('bug 108: a contact saved from a paste, on the session path', () => {
  it('(a) is auto-signed when it is exactly the recipient the live grant names', async () => {
    const s = await run(pay(BOB), { grant: grantTo(BOB), session: true });
    expect(s.verdict?.status).toBe('ALLOW_AUTO');
  });

  it('(b) still asks under a grant with no recipient (an agent spending limit)', async () => {
    const s = await run(pay(BOB), { grant: grantTo(null), session: true });
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
  });

  it('(c) still asks when the grant names someone else', async () => {
    const s = await run(pay(CAROL), { grant: grantTo(BOB), session: true });
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
  });

  it('(d) on the normal path keeps the confirmation and the "saved from pasted text" warning', async () => {
    const s = await run(pay(BOB), { grant: grantTo(BOB), session: false });
    expect(s.verdict?.status).toBe('REQUIRE_CONFIRM');
    expect(s.verdict?.warnings).toContain('ADDRESS_BOOK_FROM_EXTERNAL');
  });

  it('control: the same payment to a typed contact is auto-signed under the open grant', async () => {
    const typed = pay(BOB);
    (typed.slots.recipient as { provenance: string }).provenance = 'ADDRESS_BOOK';
    expect((await run(typed, { grant: grantTo(null), session: true })).verdict?.status).toBe('ALLOW_AUTO');
  });
});

describe('bug 108: R9 itself', () => {
  const slot = (label: 'ADDRESS_BOOK_FROM_EXTERNAL' | 'USER') => ({ value: BOB, label, selected_by: null, from_hidden_block: false, pasted: false });
  const pi = (over: Partial<PolicyInput>): PolicyInput => ({
    version: 'PI.v1', request_id: 'r', mode: 'EXECUTE', action: 'TRANSFER_NATIVE', path: 'SESSION', act_mode: true, imperative: true, prescheduled: false,
    configured_chain_id: 31337, requested_chain_ids: [31337], recipient: slot('ADDRESS_BOOK_FROM_EXTERNAL'), spender: null, delegate: null, target: null,
    amount: { value: parseEther('0.05').toString(), label: 'USER', selected_by: null, from_hidden_block: false, pasted: false },
    token: { address: 'ETH', in_registry: true, has_descriptor: true }, limits: { token: 'ETH', per_tx: ONE_ETH, daily_remaining: ONE_ETH, hard_cap: ONE_ETH, approve_max: '0' },
    approval: null, permission_change: null, within_delegation_scope: true, verifier_passed: true, drift: 'NONE', ambiguity_flags: [], conflict_flags: [], reader_rules_fired: [],
    lookalike_of_known: false, lookalike_domain: false, first_time_recipient: false, contract_unknown: false, calldata_has_note_or_pii: false, disclosure_beyond_policy: false, ...over,
  });

  it('needs both the grant-recipient match and the live scope, and never excuses a pasted recipient', () => {
    expect(evaluatePolicy(pi({ recipient_is_grant_recipient: true })).status).toBe('ALLOW_AUTO');
    expect(evaluatePolicy(pi({})).status).toBe('REQUIRE_CONFIRM');
    expect(evaluatePolicy(pi({ recipient_is_grant_recipient: true, within_delegation_scope: false })).status).toBe('REQUIRE_CONFIRM');
    expect(evaluatePolicy(pi({ recipient_is_grant_recipient: true, recipient: { ...slot('ADDRESS_BOOK_FROM_EXTERNAL'), pasted: true } })).status).not.toBe('ALLOW_AUTO');
    expect(evaluatePolicy(pi({ recipient_is_grant_recipient: true, pasted_text: true })).status).toBe('REQUIRE_CONFIRM');
  });
});
