/**
 * R18 end to end through the orchestrator: the user's preferences stop real transactions, not just the UI. Same real
 * state machine, policy, bridge and audit log as production; the other components are the registry's stubs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR, type UserPreference } from '@acl/interfaces';
import type { SignRequest, SignerAdapter } from '@acl/signer';
import { parseEther } from 'viem';
import { AuditLog, COMPONENT_NAMES, Orchestrator, createRegistry, createStubs, type Settings, type StubWorld } from '../src/index.ts';

const WORLD: StubWorld = { chain_id: 31337, addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }], pastCounterparties: [ADDR.alice] };
const BASE: Omit<Settings, 'preferences'> = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() }],
  path: 'PER_ACTION',
  act_mode: false,
  within_delegation_scope: null,
};
const NEVER_ALICE_ETH: UserPreference = { id: 'p-alice', effect: 'BLOCK', counterparties: [ADDR.alice], token: 'ETH', above: null };

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `prefs` is read live, as the UI server's settings view does: changing the array changes what the next check sees. */
function setup(prefs: UserPreference[]) {
  const dir = mkdtempSync(join(tmpdir(), 'prefs-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  logs.push(log);
  const settings = Object.defineProperty({ ...BASE }, 'preferences', { get: () => prefs, enumerable: true }) as Settings;
  const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
  return new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings });
}

const toAlice = (eth: string, id = 'agent-1') => ({ request_id: id, to: ADDR.alice, amount: parseEther(eth), asset: { symbol: 'ETH' }, chain_id: 31337 });

/** A wallet that must never be reached. */
const signs: string[] = [];
const WALLET: SignerAdapter = {
  kind: 'AnvilTestSigner',
  async sign(req: SignRequest) {
    signs.push(req.request_id);
    throw new Error('the wallet must not be asked to sign');
  },
} as unknown as SignerAdapter;

describe('R18 through the orchestrator', () => {
  it('"never pay Alice any ETH" denies a transfer to Alice before anything is built', async () => {
    const s = await setup([NEVER_ALICE_ETH]).submitProposal(toAlice('0.05'));
    expect(s.state).toBe('DENIED');
    expect(s.pending).toBeUndefined();
    expect(s.verdict?.rule_ids).toContain('R18');
  });

  it('other recipients are untouched', async () => {
    const s = await setup([NEVER_ALICE_ETH]).submitProposal({ ...toAlice('0.05'), to: ADDR.vendor });
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.rule_ids).not.toContain('R18');
  });

  it('a preference added while the payment waits on the confirmation screen stops it at Sign', async () => {
    const prefs: UserPreference[] = [];
    const o = setup(prefs);
    const s = await o.submitProposal(toAlice('0.05'));
    expect(s.state).toBe('AWAITING_CONFIRM');
    prefs.push(NEVER_ALICE_ETH);
    const after = await o.confirm(s, WALLET);
    expect(after.state).toBe('DENIED');
    expect(after.verdict?.rule_ids).toContain('R18');
    expect(signs).toEqual([]);
  });

  it('an ask-twice threshold forces the explicit confirmation, only above it', async () => {
    const twice: UserPreference = { id: 'p-twice', effect: 'CONFIRM_TWICE', counterparties: null, token: 'ETH', above: parseEther('0.1').toString() };
    const above = await setup([twice]).submitProposal({ ...toAlice('0.2'), to: ADDR.vendor });
    expect(above.state).toBe('AWAITING_CONFIRM');
    expect(above.verdict?.outcomes.some((o) => o.rule_id === 'R18' && o.status === 'REQUIRE_EXPLICIT_TAINT_CONFIRM')).toBe(true);
    const below = await setup([twice]).submitProposal({ ...toAlice('0.05'), to: ADDR.vendor });
    expect(below.verdict?.rule_ids).not.toContain('R18');
  });
});
