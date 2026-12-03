import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEther } from 'viem';
import { ADDR } from '@acl/interfaces';
import { AuditLog, Orchestrator, createRegistry, createStubs, retryRefusal, type Components, type Settings, type StubWorld, type Submission } from '../src/index.ts';

const KEY = 'ab'.repeat(32);
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }];
const WORLD: StubWorld = { chain_id: 31337, addressBook: BOOK, pastCounterparties: [ADDR.alice] };
const LIMIT = { token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() };
const SETTINGS: Settings = { from: ADDR.user, chain_id: 31337, limits: [LIMIT], path: 'PER_ACTION', act_mode: false, within_delegation_scope: null };

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig(over: { verifier?: Components['verifier']; understand?: Components['understand']; book?: () => typeof BOOK } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'retry-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  logs.push(log);
  const stubs = createStubs(WORLD);
  const builder = vi.fn(stubs.builder);
  const settings: Settings = structuredClone(SETTINGS);
  const orch = new Orchestrator({
    registry: createRegistry(
      { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' },
      { ...stubs, builder, ...(over.verifier ? { verifier: over.verifier } : {}), ...(over.understand ? { understand: over.understand } : {}) },
    ),
    log,
    settings,
    addressBook: over.book ?? (() => BOOK),
  });
  const events = (id: string) => log.eventsAfter(id, 0, 200).map((e) => e.event);
  return { orch, builder, settings, events };
}

const send = (orch: Orchestrator, id: string) => orch.submit({ request_id: id, turn: 1, text: 'Send 0.05 ETH to Alice' });

describe('retry', () => {
  it('runs policy again: a still-blocked intent is blocked again, and the original can be retried only once', async () => {
    const { orch, settings, events } = rig();
    settings.limits = [{ ...LIMIT, hard_cap: parseEther('0.01').toString() }];
    const first = await send(orch, 'r-blocked');
    expect(first.state).toBe('DENIED');
    const again = await orch.retry(first, 'r-blocked-2');
    expect(again.state).toBe('DENIED');
    expect(again.retry_of).toBe('r-blocked');
    expect(events('r-blocked-2').filter((e) => e.event === 'request.received' || e.event === 'intent.proposed').map((e) => e.data)).toEqual([
      { source: 'RETRY', retry_of: 'r-blocked' },
      { source: 'RETRY', retry_of: 'r-blocked', action: 'TRANSFER_NATIVE' },
    ]);
    await expect(orch.retry(first, 'r-blocked-3')).rejects.toThrow(/ALREADY_RETRIED/);
    // The retry is a request of its own: once the limit allows it, retrying it reaches the confirmation screen.
    settings.limits = [LIMIT];
    expect((await orch.retry(again, 'r-blocked-4')).state).toBe('AWAITING_CONFIRM');
  });

  it('keeps the first run\'s question without the quoted reply, under the new request id', async () => {
    const { orch, settings } = rig();
    settings.limits = [{ ...LIMIT, hard_cap: parseEther('0.01').toString() }];
    const first = await send(orch, 'r-quote');
    expect(first.state).toBe('DENIED');
    expect(first.question).toBeUndefined();
    // As withoutQuotes leaves it when the message carried a quote: the typed words, no quoted $doc.
    first.question = { ...first.intake, text: 'Send 0.05 ETH to Alice', handles: first.intake.handles.filter((x) => x.kind !== 'DOC') };
    const again = await orch.retry(first, 'r-quote-2');
    expect(again.question).toEqual({ ...first.question, request_id: 'r-quote-2' });
  });

  it('builds and verifies again after a mined revert, and waits for the user with a fresh digest', async () => {
    const { orch, builder } = rig();
    const s = await send(orch, 'r-reverted');
    expect(s.state).toBe('AWAITING_CONFIRM');
    const { payload, assertion_spec, render_model, digest } = s.pending!;
    s.flow.approve({ request_id: s.request_id, digest });
    s.flow.sendToWallet(payload, assertion_spec, render_model);
    s.flow.fail('REVERTED');
    s.tx_hash = `0x${'11'.repeat(32)}`;
    builder.mockClear();
    const r = await orch.retry(s, 'r-reverted-2');
    expect(r.state).toBe('AWAITING_CONFIRM');
    expect(builder).toHaveBeenCalledTimes(1);
    expect(r.pending!.digest).not.toBe(digest);
    expect(r.tx_hash).toBeUndefined();
    expect(r.resolved!.slots.recipient).toMatchObject({ value: s.resolved!.slots.recipient!.value, provenance: s.resolved!.slots.recipient!.provenance });
  });

  it('re-verifies: a request the verifier refused goes through once the simulation passes', async () => {
    let pass = false;
    const stubs = createStubs(WORLD);
    const { orch } = rig({ verifier: async (...a) => { const b = await stubs.verifier(...a); return pass ? b : { ...b, verified: false }; } });
    const s = await send(orch, 'r-verify');
    expect(s.state).toBe('DENIED');
    pass = true;
    expect((await orch.retry(s, 'r-verify-2')).state).toBe('AWAITING_CONFIRM');
  });

  it('keeps the mode: a prepared request stops at VERIFIED again, for the user to sign', async () => {
    const stubs = createStubs(WORLD);
    const { orch, settings } = rig({
      understand: async (intake, ctx) => {
        const r = await stubs.understand(intake, ctx);
        return { intent: { ...r.intent, mode: 'PREPARE' }, resolved: { ...r.resolved, mode: 'PREPARE' } };
      },
    });
    settings.limits = [{ ...LIMIT, hard_cap: parseEther('0.01').toString() }];
    const s = await send(orch, 'r-prepare');
    expect(s.state).toBe('DENIED');
    settings.limits = [LIMIT];
    const r = await orch.retry(s, 'r-prepare-2');
    expect(r.state).toBe('VERIFIED');
    expect(r.pending).toBeUndefined();
  });

  it('is refused when the contact it pays was deleted', async () => {
    let book = BOOK;
    const { orch, settings } = rig({ book: () => book });
    settings.limits = [{ ...LIMIT, hard_cap: parseEther('0.01').toString() }];
    const s = await send(orch, 'r-contact');
    expect(s.state).toBe('DENIED');
    // Same address, but saved now as another contact than the one the user named.
    book = [{ ...BOOK[0]!, contact_id: 'someone-else' }];
    expect(orch.retryBlocked(s)).toBe('CONTACT_CHANGED');
    book = [];
    await expect(orch.retry(s, 'r-contact-2')).rejects.toThrow(/CONTACT_CHANGED/);
  });

  it.each([
    ['POST_VERIFIED', { state: 'POST_VERIFIED', reason: null }, undefined, 'NOT_FAILED'],
    ['CLARIFYING', { state: 'CLARIFYING', reason: null }, undefined, 'NOT_FAILED'],
    ['BLOCKED_SECRET', { state: 'BLOCKED_SECRET', reason: null }, undefined, 'NOT_FAILED'],
    ['EXPLAINED', { state: 'EXPLAINED', reason: null }, undefined, 'NOT_FAILED'],
    ['the user rejected', { state: 'DENIED', reason: 'USER_REJECTED' }, undefined, 'USER_REJECTED'],
    ['a receipt that timed out', { state: 'FAILED', reason: 'RECEIPT_TIMEOUT' }, `0x${'11'.repeat(32)}`, 'MAY_BE_SENT'],
    ['a receipt that could not be read', { state: 'FAILED', reason: 'RECEIPT_UNAVAILABLE' }, `0x${'11'.repeat(32)}`, 'MAY_BE_SENT'],
    ['a K6 mismatch', { state: 'FAILED', reason: 'K6_MISMATCH' }, `0x${'11'.repeat(32)}`, 'MAY_BE_SENT'],
    ['a signer error (it may throw after the node took the transaction)', { state: 'FAILED', reason: 'SIGNER_ERROR' }, undefined, 'MAY_BE_SENT'],
    ['a wallet error (a MetaMask timeout too)', { state: 'FAILED', reason: 'WALLET_ERROR' }, undefined, 'MAY_BE_SENT'],
    ['a failed batch', { state: 'FAILED', reason: 'BATCH_FAILED' }, undefined, 'MAY_BE_SENT'],
    ['a mined revert', { state: 'FAILED', reason: 'REVERTED' }, `0x${'11'.repeat(32)}`, null],
    ['a rejection in the wallet', { state: 'FAILED', reason: 'REJECTED' }, undefined, null],
    ['a fee above the cap', { state: 'FAILED', reason: 'FEE_CAP_EXCEEDED' }, undefined, null],
    ['a block by a check', { state: 'DENIED', reason: null }, undefined, null],
  ])('after %s: %s', (_why, flow, tx_hash, expected) => {
    const s = { flow, tx_hash, resolved: { mode: 'EXECUTE' } } as unknown as Submission;
    expect(retryRefusal(s)).toBe(expected);
  });

  it.each(['R1', 'R5', 'R6', 'R7', 'R10', 'R12', 'R14', 'R15', 'R16', 'R17'])('a %s block is decided by the request itself: no retry', (rule) => {
    const s = { flow: { state: 'DENIED', reason: null }, resolved: { mode: 'EXECUTE' }, verdict: { outcomes: [{ rule_id: 'R4', status: 'REQUIRE_CONFIRM' }, { rule_id: rule, status: 'BLOCK_VIOLATION' }] } } as unknown as Submission;
    expect(retryRefusal(s)).toBe('SECURITY_BLOCK');
  });

  it.each(['R2', 'R4', 'R18'])('a %s block can change with settings: retry allowed', (rule) => {
    const s = { flow: { state: 'DENIED', reason: null }, resolved: { mode: 'EXECUTE' }, verdict: { outcomes: [{ rule_id: rule, status: 'BLOCK_VIOLATION' }] } } as unknown as Submission;
    expect(retryRefusal(s)).toBeNull();
  });

  it('a rule that only asked or confirmed does not count as a security block', () => {
    const s = { flow: { state: 'DENIED', reason: null }, resolved: { mode: 'EXECUTE' }, verdict: { outcomes: [{ rule_id: 'R15', status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM' }, { rule_id: 'R4', status: 'BLOCK_VIOLATION' }] } } as unknown as Submission;
    expect(retryRefusal(s)).toBeNull();
  });

  it('never signs automatically, even where a fresh request would be', async () => {
    const { orch, settings } = rig();
    Object.assign(settings, { path: 'SESSION', act_mode: true, within_delegation_scope: true });
    // The setup does sign automatically: a fresh command inside the session goes to the session key.
    expect((await send(orch, 'r-auto-fresh')).state).toBe('AUTO_REDEEM');
    settings.limits = [{ ...LIMIT, hard_cap: parseEther('0.01').toString() }];
    const s = await send(orch, 'r-auto');
    expect(s.state).toBe('DENIED');
    settings.limits = [LIMIT];
    const r = await orch.retry(s, 'r-auto-2');
    expect(r.state).toBe('AWAITING_CONFIRM');
    expect(r.auto).toBeUndefined();
    expect(r.verdict?.outcomes).toContainEqual(expect.objectContaining({ rule_id: 'R9', status: 'REQUIRE_CONFIRM' }));
  });
});
