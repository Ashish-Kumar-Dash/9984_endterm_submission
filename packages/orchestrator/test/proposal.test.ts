/**
 * `submitProposal` (an external agent's transfer, via the MCP gateway). Same real state machine, policy, bridge and audit log
 * as `submit`; the other components are the registry's stubs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { getAddress, parseEther } from 'viem';
import { AuditLog, COMPONENT_NAMES, Orchestrator, createRegistry, createStubs, type Settings, type StubWorld } from '../src/index.ts';

const WORLD: StubWorld = { chain_id: 31337, addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }], pastCounterparties: [ADDR.alice] };
const PER_ACTION: Settings = {
  from: ADDR.user,
  chain_id: 31337,
  limits: [{ token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() }],
  path: 'PER_ACTION',
  act_mode: false,
  within_delegation_scope: null,
};
// The most permissive settings there are: a session that may act on its own.
const SESSION_AUTO: Settings = { ...PER_ACTION, path: 'SESSION', act_mode: true, within_delegation_scope: true };

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(settings: Settings = PER_ACTION, addressBook?: () => StubWorld['addressBook']) {
  const dir = mkdtempSync(join(tmpdir(), 'proposal-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
  logs.push(log);
  const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub']));
  const orchestrator = new Orchestrator({ registry: createRegistry(config, createStubs(WORLD)), log, settings, ...(addressBook ? { addressBook } : {}) });
  const events = () => [...log.exportJsonl()].slice(0, -1).map((l) => (JSON.parse(l) as { event: { event: string; data: Record<string, unknown> } }).event);
  return { orchestrator, events };
}

const proposal = (over: Record<string, unknown> = {}) => ({
  request_id: 'agent-1',
  to: ADDR.vendor,
  amount: parseEther('0.05'),
  asset: { symbol: 'ETH' },
  chain_id: 31337,
  ...over,
});

describe('submitProposal', () => {
  it('ends at AWAITING_CONFIRM with an explicit-confirm screen and a digest', async () => {
    const s = await setup().orchestrator.submitProposal(proposal());
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.status).toBe('REQUIRE_EXPLICIT_TAINT_CONFIRM');
    expect(s.pending?.render_model.confirmation).toBe('TAINT_EXPLICIT');
    const recipientField = s.pending?.render_model.fields.find((f) => f.key === 'recipient');
    expect(recipientField?.source).toEqual({ kind: 'AGENT_PROPOSED' });
    expect(recipientField?.untrusted).toBe(true);
    expect(s.pending?.render_model.fields.every((f) => f.source.kind === 'AGENT_PROPOSED' && f.untrusted)).toBe(true);
    expect(s.pending?.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('is never signed automatically, even in a session that may act on its own', async () => {
    const s = await setup(SESSION_AUTO).orchestrator.submitProposal(proposal());
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.state).not.toBe('AUTO_REDEEM');
    expect(s.verdict?.status).not.toBe('ALLOW_AUTO');
  });

  it('is denied above the hard cap and on another chain', async () => {
    expect((await setup().orchestrator.submitProposal(proposal({ amount: parseEther('11') }))).state).toBe('DENIED');
    expect((await setup().orchestrator.submitProposal(proposal({ chain_id: 1 }))).state).toBe('DENIED');
  });

  it('is denied when the gateway found an address look-alike', async () => {
    const s = await setup().orchestrator.submitProposal(proposal({ resolver_flags: ['LOOKALIKE_ADDRESS'] }));
    expect(s.state).toBe('DENIED');
    expect(s.pending).toBeUndefined();
  });

  // Bug 31: the gateway runs in the agent's process and never sees the user's address book, and the bridge passed no flags,
  // so a poisoned look-alike of a saved contact reached the confirm screen. The orchestrator now checks it itself.
  it('is denied when the address looks like a saved contact, with no flag from the gateway', async () => {
    const twin = getAddress(`${ADDR.alice.slice(0, 5)}${'0'.repeat(34)}${ADDR.alice.slice(-3)}`);
    const { orchestrator } = setup(PER_ACTION, () => WORLD.addressBook);
    const s = await orchestrator.submitProposal(proposal({ to: twin }));
    expect(s.state).toBe('DENIED');
    expect(s.verdict?.rule_ids).toContain('R15');
    expect(s.pending).toBeUndefined();
  });

  it('is denied when the address looks like the user’s own account', async () => {
    const twin = getAddress(`${ADDR.user.slice(0, 5)}${'0'.repeat(34)}${ADDR.user.slice(-3)}`);
    const s = await setup(PER_ACTION, () => []).orchestrator.submitProposal(proposal({ to: twin }));
    expect(s.state).toBe('DENIED');
    expect(s.verdict?.rule_ids).toContain('R15');
  });

  it('still reaches AWAITING_CONFIRM for a saved contact and for an unrelated new address', async () => {
    const { orchestrator } = setup(PER_ACTION, () => WORLD.addressBook);
    expect((await orchestrator.submitProposal(proposal({ to: ADDR.alice }))).state).toBe('AWAITING_CONFIRM');
    expect((await orchestrator.submitProposal(proposal({ request_id: 'agent-2' }))).state).toBe('AWAITING_CONFIRM');
  });

  it('is labelled AGENT_PROPOSED and logs no user text', async () => {
    const { orchestrator, events } = setup();
    const s = await orchestrator.submitProposal(proposal());
    expect(s.resolved?.slots.recipient?.provenance).toBe('AGENT_PROPOSED');
    expect(s.resolved?.slots.amount?.provenance).toBe('AGENT_PROPOSED');
    const log = events();
    expect(log.find((e) => e.event === 'request.received')?.data).toEqual({ source: 'MCP_AGENT' });
    expect(log.some((e) => e.event === 'intent.proposed' && e.data.source === 'MCP_AGENT')).toBe(true);
    expect(log.some((e) => 'text' in e.data || 'text_hash' in e.data)).toBe(false);
  });

  it('cannot reach the signer without the user: nothing is signed until confirm', async () => {
    const { orchestrator, events } = setup();
    await orchestrator.submitProposal(proposal());
    expect(events().some((e) => e.event === 'signed' || e.event === 'approved')).toBe(false);
  });
});

