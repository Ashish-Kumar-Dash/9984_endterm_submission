import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEther, type Hex } from 'viem';
import { ADDR } from '@acl/interfaces';
import { AuditLog, COMPONENT_NAMES, Orchestrator, createRegistry, createStubs, type ComponentConfig, type ComponentName, type Settings, type StubWorld } from '@acl/orchestrator';
import { BroadcastGate } from '../src/broadcast-gate.ts';
import { confirmGate, withBroadcastApproval, type PendingForConfirm } from '../src/confirm-gate.ts';

const D = `0x${'ab'.repeat(32)}`;
const pending = (confirmation: 'NORMAL' | 'TAINT_EXPLICIT', untrusted = false): PendingForConfirm => ({
  digest: D,
  render_model: { confirmation, fields: [{ untrusted: false }, { untrusted }] },
});

describe('/api/confirm approves only what the screen showed', () => {
  it('the digest on the screen, any case, is approved', () => {
    expect(confirmGate(pending('NORMAL'), { digest: D.toUpperCase().replace('0X', '0x'), taint_ack: false })).toBeNull();
  });

  it('a click on an older screen does not approve a rebuilt request', () => {
    expect(confirmGate(pending('NORMAL'), { digest: `0x${'cd'.repeat(32)}`, taint_ack: true })).toEqual({ status: 409, error: 'DIGEST_MISMATCH' });
  });

  it('a value from untrusted content needs the "I checked" box, even from a client that skips the page', () => {
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: false })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: true })).toBeNull();
  });

  // Bug 104: a typed unknown spender (R5) or a typed near look-alike has no untrusted field, but the screen still asks
  // for the box (Chat.tsx). Only the page asked; a client posting taint_ack false signed it.
  it('an explicit confirmation with only typed values needs the box too, unless only "ask twice" raised it', () => {
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: true })).toBeNull();
  });

  it('an explicit confirmation raised only by the user\'s "ask twice" preference has no box to tick (Chat.tsx)', () => {
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false, confirm_twice: true }, { askTwice: true })).toBeNull();
  });

  it('the user\'s "ask me twice" preference needs the second press, even from a client that skips the page', () => {
    // Before, only the page asked twice: a client posting one confirm with the digest signed at once.
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false, confirm_twice: false }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', false), { digest: D, taint_ack: false, confirm_twice: true }, { askTwice: true })).toBeNull();
    // With pasted values too, both the box and the second press are needed.
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: false, confirm_twice: true }, { askTwice: true })).toEqual({ status: 428, error: 'TAINT_ACK_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: true }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
    expect(confirmGate(pending('TAINT_EXPLICIT', true), { digest: D, taint_ack: true, confirm_twice: true }, { askTwice: true })).toBeNull();
    // The digest is checked first: a second press on an old screen approves nothing.
    expect(confirmGate(pending('NORMAL'), { digest: `0x${'cd'.repeat(32)}`, taint_ack: true, confirm_twice: true }, { askTwice: true })).toEqual({ status: 409, error: 'DIGEST_MISMATCH' });
  });

  it('without a matching ask-twice preference one press is enough', () => {
    expect(confirmGate(pending('NORMAL'), { digest: D, taint_ack: false })).toBeNull();
    expect(confirmGate(pending('NORMAL'), { digest: D, taint_ack: false }, { askTwice: false })).toBeNull();
  });
});

describe('/api/confirm requires the "Yes, send it" box for a correction, explain request or hedge (BUGS #41)', () => {
  const words = (): PendingForConfirm => ({ digest: D, render_model: { confirmation: 'NORMAL', fields: [], words_check: { kind: 'HEDGE' } } });

  it('refuses without the box, whatever else is ticked', () => {
    expect(confirmGate(words(), { digest: D, taint_ack: true })).toEqual({ status: 428, error: 'WORDS_ACK_REQUIRED' });
    expect(confirmGate(words(), { digest: D, taint_ack: false, words_ack: false, confirm_twice: true })).toEqual({ status: 428, error: 'WORDS_ACK_REQUIRED' });
  });

  it('accepts with it; the digest is still checked first, and ask-twice still applies', () => {
    expect(confirmGate(words(), { digest: D, taint_ack: false, words_ack: true })).toBeNull();
    expect(confirmGate(words(), { digest: `0x${'cd'.repeat(32)}`, taint_ack: false, words_ack: true })).toEqual({ status: 409, error: 'DIGEST_MISMATCH' });
    expect(confirmGate(words(), { digest: D, taint_ack: false, words_ack: true }, { askTwice: true })).toEqual({ status: 428, error: 'SECOND_CONFIRM_REQUIRED' });
  });

  it('a request without words_check needs no box', () => {
    expect(confirmGate(pending('NORMAL'), { digest: D, taint_ack: false, words_ack: false })).toBeNull();
  });
});

describe('withBroadcastApproval', () => {
  const dirs: string[] = [];
  const logs: AuditLog[] = [];
  afterEach(() => {
    for (const l of logs.splice(0)) l.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function setup(perTxEth = '1') {
    const dir = mkdtempSync(join(tmpdir(), 'confirm-gate-'));
    dirs.push(dir);
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'ab'.repeat(32) });
    logs.push(log);
    const world: StubWorld = {
      chain_id: 31337,
      addressBook: [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }],
      pastCounterparties: [ADDR.alice],
    };
    const settings: Settings = {
      from: ADDR.user,
      chain_id: 31337,
      limits: [{
        token: 'ETH',
        per_tx: parseEther(perTxEth).toString(),
        daily_remaining: parseEther('5').toString(),
        hard_cap: parseEther('10').toString(),
        approve_max: parseEther('1').toString(),
      }],
      path: 'PER_ACTION',
      act_mode: false,
      within_delegation_scope: null,
    };
    const config = Object.fromEntries(COMPONENT_NAMES.map((n) => [n, 'stub'])) as ComponentConfig;
    const orch = new Orchestrator({ registry: createRegistry(config, createStubs(world)), log, settings });
    const gate = new BroadcastGate({ chainId: 31337, account: () => ADDR.user });
    const baseSigner = {
      kind: 'AnvilTestSigner' as const,
      sign: vi.fn(async () => ({ status: 'REJECTED' as const })),
    };
    return { orch, settings, gate, baseSigner };
  }

  it('leaves BroadcastGate empty when confirm() denies with POLICY_CHANGED', async () => {
    const { orch, settings, gate, baseSigner } = setup('1');
    const sub = await orch.submit({
      request_id: '00000000-0000-4000-8000-000000000001',
      turn: 1,
      text: 'Send 0.5 ETH to Alice',
    });
    expect(sub.state).toBe('AWAITING_CONFIRM');

    // Lower per_tx limit while the confirmation screen is open so confirm() denies with POLICY_CHANGED.
    settings.limits[0]!.per_tx = parseEther('0.1').toString();
    const out = await orch.confirm(sub, withBroadcastApproval(baseSigner, gate));

    expect(out.state).toBe('DENIED');
    expect(baseSigner.sign).not.toHaveBeenCalled();
    expect(gate.pending).toBe(0);
    expect(gate.validate({ chainId: 31337, to: ADDR.alice, value: parseEther('0.5'), data: '0x' }).valid).toBe(false);
  });

  it('records the verified payload in BroadcastGate once confirm() reaches sign()', async () => {
    const { orch, gate, baseSigner } = setup('1');
    const sub = await orch.submit({
      request_id: '00000000-0000-4000-8000-000000000002',
      turn: 1,
      text: 'Send 0.5 ETH to Alice',
    });
    expect(sub.state).toBe('AWAITING_CONFIRM');

    const out = await orch.confirm(sub, withBroadcastApproval(baseSigner, gate));

    expect(baseSigner.sign).toHaveBeenCalledOnce();
    expect(gate.pending).toBe(1);
    expect(gate.validate({ chainId: 31337, to: ADDR.alice, value: parseEther('0.5'), data: '0x' })).toEqual({ valid: true });
    expect(out.state).not.toBe('DENIED');
  });
});
