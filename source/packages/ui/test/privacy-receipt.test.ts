/**
 * The per-request privacy receipt (app/privacy-receipt.ts, app/PrivacyReceipt.tsx), built from the same `egress` and
 * `on_chain` audit events as "Left this computer" (src/egress-ledger.ts), plus the model request record the LLM client
 * now reports (`onModelCall`, @acl/wallet-access-layer llm.ts). The screen's crash guard: privacy-receipt-screen.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EgressRecord } from '@acl/egress';
import { HardenedLLMClient, type ModelCallRecord } from '@acl/wallet-access-layer';
import { contractLabels, egressAuditData, modelAuditData } from '../src/egress-ledger.ts';
import { privacyReceipt, receiptSummary, torLine } from '../app/privacy-receipt.ts';

const FEED = '0x694AA1769357215DE4FAC081bf1f309aDC325306';
const RESOLVER = '0xc8af999e38273d658be1b921b88a9ddf005769cc';
const TOKEN = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const labels = contractLabels({ ensResolver: RESOLVER, feeds: [FEED], tokens: [TOKEN] });
const ev = (data: Record<string, unknown>, event = 'egress') => ({ seq: 1, event, ts: '2026-12-03T00:00:00Z', stub: false, data });
const rpc = (r: Partial<EgressRecord>) => ev(egressAuditData({ dest: 'https://rpc.example.org', bytes: 120, purpose: 'rpc:eth_getBalance', ...r }, labels));

describe('privacy receipt', () => {
  // MetaMask on Anvil: its broadcast is local only when the route probe proved it reached this app's gateway.
  it('lists MetaMask\'s own RPC unless the route probe proved the gateway route', () => {
    const mined = ev({ tx_hash: '0xabc', block: 1, public_fields: ['from'], chain_id: 31337 }, 'on_chain');
    const viaGateway = ev(egressAuditData({ dest: 'http://127.0.0.1:8545', bytes: 300, purpose: 'eth_sendRawTransaction', caller: 'wallet', tier: 3 }, labels));
    const proven = privacyReceipt([ev({ purpose: 'broadcast', by: 'wallet', tx_hash: '0xabc', wallet_route: 'gateway' }), viaGateway, mined]);
    expect(proven.nothingLeft).toBe(true);
    expect(receiptSummary(proven)).toBe('Privacy receipt: nothing left this machine');
    const unproven = privacyReceipt([ev({ purpose: 'broadcast', by: 'wallet', tx_hash: '0xabc' }), mined]);
    expect(unproven.nothingLeft).toBe(false);
    expect(unproven.parties[0]).toMatchObject({ who: 'MetaMask’s own RPC', tag: 'set in MetaMask' });
  });

  // A balance answer: one eth_getBalance and a batch of two token balanceOf eth_calls, counted from the real rows.
  it('counts each chain call made, repeats included, from the egress rows', () => {
    const r = privacyReceipt([
      rpc({ purpose: 'rpc:eth_getBalance' }),
      rpc({ purpose: 'rpc:eth_call,eth_call', methods: ['eth_call'], call_targets: [TOKEN] }),
      rpc({ purpose: 'rpc:eth_call', blocked: 'HOST' }),
    ]);
    expect(r.calls).toEqual(['eth_getBalance ×1', 'eth_call ×2']);
    expect(privacyReceipt([]).calls).toEqual([]);
  });

  it('a request with no outside calls says nothing left this machine', () => {
    const r = privacyReceipt([ev({ action: 'balance' }, 'intent'), ev(modelAuditData({ dest: 'http://127.0.0.1:8080', bytes: 900, leavesDevice: false, provider: 'llamacpp', channel: 'AI1_PLANNER', ok: true }))]);
    expect(r.nothingLeft).toBe(true);
    expect(r.parties).toEqual([]);
    expect(r.tor).toBe('unused');
    expect(r.local.join()).toContain('the model');
    expect(receiptSummary(r)).toBe('Privacy receipt: nothing left this machine');
    expect(privacyReceipt([]).nothingLeft).toBe(true);
  });

  it('names the provider, what it saw, why, and the Tor route', () => {
    const r = privacyReceipt([
      rpc({ methods: ['eth_call'], call_targets: [RESOLVER], tor: true }),
      rpc({ methods: ['eth_call'], call_targets: [FEED], tor: true }),
      rpc({ methods: ['eth_getBalance'], padded: 4, tor: true }),
    ]);
    expect(r.parties).toHaveLength(1);
    const p = r.parties[0]!;
    expect(p).toMatchObject({ who: 'rpc.example.org', role: 'reads the chain', tag: '', ip: false });
    expect(p.saw).toEqual(['The ENS name you looked up.', 'That a price was read (not for whom).', 'Your address, hidden among 3 decoys.']);
    expect(p.why).toBe('to resolve an ENS name; to price the amount; to read the chain for this request');
    expect(r.tor).toBe('on');
    expect(torLine(r)).toContain('not yours');
    expect(receiptSummary(r)).toBe('Privacy receipt: 1 outside party · Tor on');
  });

  it('every recorded outbound kind appears in the receipt', () => {
    const cases: Array<[string, ReturnType<typeof ev>, (r: ReturnType<typeof privacyReceipt>) => void]> = [
      ['request', rpc({}), (r) => expect(r.parties[0]!.why).toBe('to read the chain for this request')],
      ['cross-check', rpc({ purpose: 'cross-check:eth_getBalance' }), (r) => expect(r.parties[0]!.why).toContain('second provider')],
      ['fallback', rpc({ purpose: 'fallback:eth_getBalance' }), (r) => expect(r.parties[0]!.why).toContain('refused')],
      ['proof', rpc({ purpose: 'account-proof:eth_getProof' }), (r) => expect(r.parties[0]!.why).toContain('account proof')],
      ['role', rpc({ role: 'broadcast', methods: ['eth_sendRawTransaction'] }), (r) => { expect(r.parties[0]!.role).toBe('sends your transaction'); expect(r.parties[0]!.why).toContain('signed transaction'); }],
      ['helios', ev(egressAuditData({ dest: 'http://127.0.0.1:8546', bytes: 1, purpose: 'rpc:eth_getBalance', tier: 1 }, labels)), (r) => expect(r.parties[0]!.who).toContain('Helios on this computer')],
      ['wallet via gateway', rpc({ caller: 'wallet' }), (r) => expect(r.parties[0]!.tag).toBe('via MetaMask')],
      ['blocked secret', ev(egressAuditData({ dest: 'https://rpc.example.org', bytes: 0, purpose: 'blocked', blocked: 'DLP' }, labels)), (r) => { expect(r.parties[0]!.stopped).toBe(true); expect(r.nothingLeft).toBe(true); }],
      ['blocked host', ev(egressAuditData({ dest: 'https://evil.example', bytes: 0, purpose: 'blocked', blocked: 'HOST' }, labels)), (r) => expect(r.parties[0]!.why).toContain('allowlist')],
      ['remote model', ev(modelAuditData({ dest: 'https://api.example.ai', bytes: 2000, leavesDevice: true, provider: 'remote', ok: true })), (r) => { expect(r.parties[0]).toMatchObject({ who: 'api.example.ai', role: 'runs the AI model' }); expect(r.parties[0]!.saw[0]).toContain('prompt'); }],
      ['wallet broadcast', ev({ purpose: 'broadcast', by: 'wallet', tx_hash: '0xabc' }), (r) => expect(r.parties[0]!.who).toContain('MetaMask')],
      ['on chain', ev({ tx_hash: '0xabc', block: 1, public_fields: ['from', 'to', 'value'] }, 'on_chain'), (r) => expect(r.parties[0]!.who).toBe('Everyone (the public chain)')],
    ];
    for (const [name, event, check] of cases) {
      const r = privacyReceipt([event]);
      expect(r.parties.length, name).toBeGreaterThan(0);
      check(r);
    }
  });

  it('says the IP once, in the Tor line, not in every row; mixed routes mark the rows that saw it', () => {
    const off = privacyReceipt([rpc({ tor: false }), rpc({ dest: 'https://other.example', tor: false })]);
    expect(off.parties.flatMap((p) => p.saw).join()).not.toContain('IP');
    expect(torLine(off)).toBe('Tor is off, so each provider here saw your IP address.');
    const r = privacyReceipt([rpc({ tor: false }), rpc({ dest: 'https://other.example', tor: true })]);
    expect(r.parties.map((p) => p.ip)).toEqual([true, false]);
    expect(r.tor).toBe('partly');
  });

  // The user's screenshot: publicnode three times, blockreq twice, each with "your IP address" and a long role suffix.
  it('merges rows for the same provider and job, keeps every saw-item, and counts distinct parties', () => {
    const r = privacyReceipt([
      rpc({ dest: 'https://publicnode.example', role: 'read', purpose: 'rpc:eth_blockNumber' }),
      rpc({ dest: 'https://publicnode.example', role: 'read', methods: ['eth_getBalance'], padded: 8 }),
      rpc({ dest: 'https://publicnode.example', role: 'read', methods: ['eth_getBalance'], padded: 8, caller: 'wallet' }),
      rpc({ dest: 'https://publicnode.example', role: 'read', purpose: 'cross-check:eth_getBalance', padded: 8 }),
      rpc({ dest: 'https://blockreq.example', role: 'verify', purpose: 'rpc:eth_estimateGas' }),
      rpc({ dest: 'https://blockreq.example', role: 'verify', purpose: 'rpc:eth_gasPrice' }),
      rpc({ dest: 'https://tx.example', role: 'broadcast', purpose: 'rpc:eth_sendRawTransaction' }),
    ]);
    expect(r.parties.map((p) => [p.who, p.role, p.tag, p.saw, p.why])).toEqual([
      ['publicnode.example', 'reads the chain', 'also via MetaMask', ['Your address, hidden among 7 decoys.'], 'to read the chain for this request'],
      ['publicnode.example', 'checks answers', '', ['Your address, hidden among 7 decoys.'], 'a second provider, to compare answers'],
      ['blockreq.example', 'estimates the fee', '', ['The draft transaction: from, to, amount.'], 'to estimate the fee'],
      ['tx.example', 'sends your transaction', '', ['Your signed transaction (public once mined).'], 'to send your signed transaction'],
    ]);
    expect(receiptSummary(r)).toBe('Privacy receipt: 3 outside parties · Tor off');
    expect(privacyReceipt([rpc({ purpose: 'rpc:eth_blockNumber' })]).parties[0]!.saw).toEqual(['Only general network info (block, fees). Nothing about you.']);
  });

  it('holds no address, amount or secret: only kinds and labels', () => {
    const secret = '0x' + 'ab'.repeat(32);
    const r = privacyReceipt([rpc({ methods: ['eth_call'], call_targets: [TOKEN] }), ev({ text: secret, to: TOKEN, amount: '5' }, 'intent')]);
    const text = JSON.stringify(r);
    expect(text).not.toContain(secret);
    expect(text.toLowerCase()).not.toContain(TOKEN.toLowerCase());
  });

  // GPU tester on Anvil: "1 outside party · Tor off" next to "Tor: not needed, nothing went to an outside party", and
  // "the transaction's your address".
  it('a transaction mined on the local test chain stays on this computer; the summary and Tor line agree', () => {
    const local = ev(egressAuditData({ dest: 'http://127.0.0.1:8545', bytes: 1, purpose: 'rpc:eth_getBalance' }, labels));
    const r = privacyReceipt([local, ev({ tx_hash: '0xabc', block: 1, public_fields: ['your address', 'the recipient'], chain_id: 31337 }, 'on_chain')]);
    expect(r.parties).toEqual([]);
    expect(r.nothingLeft).toBe(true);
    expect(r.local).toContain('the transaction, on the local test chain (not public)');
    expect(receiptSummary(r)).toBe('Privacy receipt: nothing left this machine');
    expect(torLine(r)).toBe('Tor was not needed: nothing went to an outside party.');
  });

  it('a public chain lists the fields as phrases, and the Tor line does not claim nothing left', () => {
    const r = privacyReceipt([ev({ tx_hash: '0xabc', block: 1, public_fields: ['your address', 'the recipient'], chain_id: 11155111 }, 'on_chain')]);
    expect(r.parties[0]!.saw).toEqual(['Your address, the recipient.']);
    // Review R2: the folded summary and the open receipt's Tor line say the same thing.
    expect(receiptSummary(r)).toBe('Privacy receipt: 1 outside party · Tor not used');
    expect(torLine(r)).toBe('Tor was not used: this app sent nothing out itself.');
    const metamaskOnAnvil = privacyReceipt([ev({ purpose: 'broadcast', by: 'wallet', tx_hash: '0xabc' }), ev({ tx_hash: '0xabc', block: 1, public_fields: ['your address'], chain_id: 31337 }, 'on_chain')]);
    expect(metamaskOnAnvil.parties.map((p) => p.who)).toEqual(['MetaMask’s own RPC']);
    expect(receiptSummary(metamaskOnAnvil)).toBe('Privacy receipt: 1 outside party · Tor not used');
    const generic = privacyReceipt([ev({ tx_hash: '0xabc', block: 1, public_fields: ['from', 'to', 'value', 'gas', 'time'] }, 'on_chain')]);
    expect(generic.parties[0]!.saw).toEqual(['Your address, the recipient, the amount, the fee you paid, when it was sent.']);
    expect(JSON.stringify(generic)).not.toContain("transaction's");
  });
});

describe('model requests are recorded (onModelCall)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports the endpoint origin only, the size, and whether it left this machine', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 })));
    const calls: ModelCallRecord[] = [];
    const client = new HardenedLLMClient({ provider: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', apiKey: 'test-key' }, onModelCall: (c) => calls.push(c) });
    await client.complete({ messages: [{ role: 'user', content: 'hi' }], schema: z.object({ ok: z.boolean() }), channel: 'AI1_PLANNER' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ dest: 'http://127.0.0.1:8080', leavesDevice: false, provider: 'llamacpp', channel: 'AI1_PLANNER', ok: true });
    expect(calls[0]!.bytes).toBeGreaterThan(0);
    expect(modelAuditData(calls[0]!)).toMatchObject({ where: 'local', kind: 'model', dest: '127.0.0.1:8080' });
  });

  it('reports a failed request too: the prompt may already have left', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 500 })));
    const calls: ModelCallRecord[] = [];
    const client = new HardenedLLMClient({ provider: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', apiKey: 'test-key' }, onModelCall: (c) => calls.push(c) });
    await expect(client.complete({ messages: [{ role: 'user', content: 'hi' }], schema: z.object({ ok: z.boolean() }) })).rejects.toThrow();
    expect(calls[0]?.ok).toBe(false);
  });
});
