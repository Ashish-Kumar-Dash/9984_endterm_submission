import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEther, stringToHex } from 'viem';
import { ADDR, type UnsignedPayload } from '@acl/interfaces';
import { AuditLog, Orchestrator, createRegistry, createStubs, retryRefusal, type Components, type Settings, type StubWorld } from '../src/index.ts';
import { calldataCarriesText, disclosurePhrases, MIN_TEXT_RUN } from '../src/disclosure.ts';

// R10 used to receive a constant false ("unreachable by construction"). It now reads the built calldata.
const KEY = 'ab'.repeat(32);
const BOOK = [{ contact_id: 'alice', label: 'Alice', address: ADDR.alice }];
const WORLD: StubWorld = { chain_id: 31337, addressBook: BOOK, pastCounterparties: [ADDR.alice] };
const LIMIT = { token: 'ETH', per_tx: parseEther('1').toString(), daily_remaining: parseEther('1').toString(), hard_cap: parseEther('10').toString(), approve_max: parseEther('1').toString() };
const SETTINGS: Settings = { from: ADDR.user, chain_id: 31337, limits: [LIMIT], path: 'PER_ACTION', act_mode: false, within_delegation_scope: null };

const tx = (data: `0x${string}`): UnsignedPayload => ({ kind: 'TX', chain_id: 31337, from: ADDR.user, calls: [{ to: ADDR.alice, value: '0', data }] });
// transfer(address,uint256) to a test address made of printable bytes (0x4444…), as fixtures and vanity addresses are.
const TRANSFER = `0xa9059cbb000000000000000000000000${'44'.repeat(20)}${'0'.repeat(62)}64` as const;

describe('calldataCarriesText', () => {
  it('passes plain transfers, empty calldata, and an address of printable bytes', () => {
    expect(calldataCarriesText(tx('0x'), ['salary'])).toBe(false);
    expect(calldataCarriesText(tx(TRANSFER), ['salary', 'alice'])).toBe(false);
    // Two printable addresses packed side by side (40 bytes) stay under the run length.
    expect(calldataCarriesText(tx(`0x${'44'.repeat(20)}${'33'.repeat(20)}`), [])).toBe(false);
  });

  it('flags a long printable run', () => {
    const memo = stringToHex('x'.repeat(MIN_TEXT_RUN)).slice(2);
    expect(calldataCarriesText(tx(`${TRANSFER}${memo}`), [])).toBe(true);
  });

  it('flags a word of the user message or a contact name, whatever its case', () => {
    expect(calldataCarriesText(tx(`${TRANSFER}${stringToHex('SaLaRy').slice(2)}`), ['salary'])).toBe(true);
    expect(calldataCarriesText(tx(`${TRANSFER}${stringToHex('alice').slice(2)}`), ['alice'])).toBe(true);
  });

  it('does not look at signatures or wallet permission requests', () => {
    expect(calldataCarriesText({ kind: 'TYPED_DATA', chain_id: 31337, from: ADDR.user } as unknown as UnsignedPayload, ['salary'])).toBe(false);
  });
});

describe('disclosurePhrases', () => {
  it('takes words of five letters or more and the contact names, never the handles', () => {
    const p = disclosurePhrases({
      text: 'send $amt_1 to $contact_1 for March salary',
      handles: [{ id: '$contact_1', kind: 'CONTACT', contact_id: 'alice', display_label: 'Alice', label: 'ADDRESS_BOOK' }],
    } as never);
    expect(p.sort()).toEqual(['alice', 'march', 'salary']);
  });
});

const dirs: string[] = [];
const logs: AuditLog[] = [];
afterEach(() => {
  for (const l of logs.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig(builder?: Components['builder']) {
  const dir = mkdtempSync(join(tmpdir(), 'r10-'));
  dirs.push(dir);
  const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: KEY });
  logs.push(log);
  const stubs = createStubs(WORLD);
  return new Orchestrator({
    registry: createRegistry(
      { sanitizer: 'stub', understand: 'stub', assertions: 'stub', builder: 'stub', verifier: 'stub', postVerify: 'stub' },
      { ...stubs, ...(builder ? { builder } : {}) },
    ),
    log,
    settings: structuredClone(SETTINGS),
    addressBook: () => BOOK,
  });
}

describe('R10 in the pipeline', () => {
  it('an honest build reaches the confirmation screen', async () => {
    const s = await rig().submit({ request_id: 'r10-ok', turn: 1, text: 'Send 0.05 ETH to Alice for March salary' });
    expect(s.state).toBe('AWAITING_CONFIRM');
    expect(s.verdict?.rule_ids).not.toContain('R10');
  });

  it('a build that puts the user\'s note in calldata is refused, and cannot be retried', async () => {
    const stubs = createStubs(WORLD);
    const leaky: Components['builder'] = (resolved, ctx) => {
      const p = stubs.builder(resolved, ctx);
      if (!p || (p.kind !== 'TX' && p.kind !== 'BATCH')) return p;
      return { ...p, calls: p.calls.map((c) => ({ ...c, data: `${c.data}${stringToHex('March salary').slice(2)}` as `0x${string}` })) } as UnsignedPayload;
    };
    const s = await rig(leaky).submit({ request_id: 'r10-leak', turn: 1, text: 'Send 0.05 ETH to Alice for March salary' });
    expect(s.state).toBe('DENIED');
    expect(s.verdict?.rule_ids).toContain('R10');
    expect(retryRefusal(s)).toBe('SECURITY_BLOCK');
  });
});
