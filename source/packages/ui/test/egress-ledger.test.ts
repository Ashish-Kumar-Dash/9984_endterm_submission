/**
 * "Left this computer" per request (egress-ledger.ts, @acl/egress requestScope.ts, app/egress-summary.ts): the gateway
 * files each upstream call under the request that caused it, the audit log keeps it without parameters, and the Audit
 * panel shows one line per provider. Also: a wallet or page cannot claim a request id, and the id never goes upstream.
 */
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPublicClient, http as viemHttp } from 'viem';
import { LAUNCH_TOKEN_HEADER, REQUEST_ID_HEADER, RpcBackendManager, newInternalSecret, runInEgressScope, startCheckingRpcListener, type EgressRecord } from '@acl/egress';
import { AuditLog } from '@acl/orchestrator';
import { backgroundFiler, contractLabels, egressAuditData, requestFor, scopedFetch, whereOf } from '../src/egress-ledger.ts';
import { disclosedLines } from '../app/egress-summary.ts';

const FEED = '0x694AA1769357215DE4FAC081bf1f309aDC325306';
const RESOLVER = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
const TOKEN = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const USER = '0x00000000000000000000000000000000000a11ce';
const labels = contractLabels({ tokens: [TOKEN], feeds: [FEED], ensResolver: RESOLVER });

describe('egress records become audit events without parameters', () => {
  it('names what each eth_call read, and keeps only methods, provider and route', () => {
    const rec: EgressRecord = {
      dest: 'https://eth***.publicnode.com', bytes: 900, purpose: 'eth_call', request_id: randomUUID(), caller: 'app',
      methods: ['eth_call'], call_targets: [FEED.toLowerCase(), RESOLVER, '0x00000000000000000000000000000000000000ff'],
      role: 'read', tor: true, tier: 2,
    };
    const data = egressAuditData(rec, labels);
    expect(data).toEqual({
      dest: 'eth***.publicnode.com', where: 'remote', kind: 'request', caller: 'app', methods: ['eth_call'], calls: ['eth_call'],
      reads: ['price feed', 'ENS name lookup', 'contract call'], role: 'read', tor: true, bytes: 900,
    });
    // No address of any kind is stored: the contract addresses became labels.
    expect(JSON.stringify(data)).not.toMatch(/0x[0-9a-f]{40}/i);
  });

  it('tells this computer, Helios and blocked requests apart from remote providers', () => {
    expect(whereOf({ dest: 'http://127.0.0.1:8547', bytes: 1, purpose: 'eth_call', tier: 3 })).toBe('local');
    expect(whereOf({ dest: 'http://127.0.0.1:8547', bytes: 1, purpose: 'eth_call', tier: 1 })).toBe('helios');
    expect(whereOf({ dest: 'none', bytes: 0, purpose: 'DLP_BLOCKED', blocked: 'DLP' })).toBe('blocked');
    expect(whereOf({ dest: 'https://1rp***.1rpc.io', bytes: 1, purpose: 'eth_sendRawTransaction', tier: 2 })).toBe('remote');
  });

  it("files a wallet's call under the request waiting for the wallet, only when exactly one waits", () => {
    const rec: EgressRecord = { dest: 'https://x.io', bytes: 1, purpose: 'eth_sendRawTransaction', caller: 'wallet' };
    expect(requestFor(rec, () => ['r1'])).toBe('r1');
    expect(requestFor(rec, () => [])).toBeNull();
    expect(requestFor(rec, () => ['r1', 'r2'])).toBeNull();
    // The app's own call outside any request is not a request's: the background filer below takes it.
    expect(requestFor({ ...rec, caller: 'app' }, () => ['r1'])).toBeNull();
    expect(requestFor({ ...rec, request_id: 'own' }, () => ['r1'])).toBe('own');
  });

  it('files egress outside any request under the hour, once per kind of call', () => {
    let now = new Date('2026-11-24T10:15:00Z');
    const file = backgroundFiler(() => now);
    const balance = egressAuditData({ dest: 'https://eth***.publicnode.com', bytes: 120, purpose: 'eth_getBalance', caller: 'app', methods: ['eth_getBalance'], role: 'read', tier: 2 }, labels);
    const fee = egressAuditData({ dest: 'https://eth***.publicnode.com', bytes: 90, purpose: 'eth_feeHistory', caller: 'app', methods: ['eth_feeHistory'], role: 'read', tier: 2 }, labels);
    expect(file(balance)).toBe('background:2026-11-24T10');
    // The same read again, even with another size, is not written twice in that hour.
    expect(file({ ...balance, bytes: 121 })).toBeNull();
    expect(file(fee)).toBe('background:2026-11-24T10');
    // A different route is a different kind of call: Tor carried this one.
    expect(file({ ...balance, tor: true })).toBe('background:2026-11-24T10');
    now = new Date('2026-11-24T11:00:00Z');
    expect(file(balance)).toBe('background:2026-11-24T11');
  });
});

describe('the Audit panel line per provider', () => {
  it('groups calls to one provider and says how they went', () => {
    const read = { dest: 'eth***.publicnode.com', where: 'remote', kind: 'request', caller: 'app', role: 'read', tor: false };
    const lines = disclosedLines([
      { ...read, methods: ['eth_getBalance'], padded: 8, bytes: 600 },
      { ...read, methods: ['eth_call'], reads: ['price feed'], bytes: 400 },
      { ...read, methods: ['eth_call'], reads: ['ENS name lookup'], bytes: 300 },
      { dest: 'ten***.tenderly.co', where: 'remote', kind: 'cross-check', caller: 'app', role: 'read', tor: false, methods: ['eth_getBalance'], bytes: 600 },
      { dest: 'tat***.tatum.io', where: 'remote', kind: 'request', caller: 'wallet', role: 'broadcast', tor: true, methods: ['eth_sendRawTransaction'], bytes: 250 },
      { purpose: 'broadcast', by: 'wallet', tx_hash: `0x${'ab'.repeat(32)}` },
      { public_fields: ['your address', 'recipient', 'amount'], tx_hash: `0x${'ab'.repeat(32)}` },
    ]);
    expect(lines).toEqual([
      'eth***.publicnode.com (read provider): eth_getBalance, eth_call; read price feed, ENS name lookup; each address read inside a batch of 8 (7 decoys) · 3 requests, 1.3 KB · direct, so the provider sees your IP address',
      'ten***.tenderly.co (read provider), a second provider asked the same to compare answers: eth_getBalance · 1 request, 600 B · direct, so the provider sees your IP address',
      'MetaMask, through this gateway, to tat***.tatum.io (broadcast provider): eth_sendRawTransaction · 1 request, 250 B · through Tor',
      'Broadcast by MetaMask, through the RPC MetaMask is set to (tx 0xababab…abab)',
      'Public on chain: your address, recipient, amount (tx 0xababab…abab)',
    ]);
  });

  it('says what was stopped, what stayed local, and reads rows written before this change', () => {
    expect(disclosedLines([
      { dest: 'none', where: 'blocked', kind: 'blocked_secret', caller: 'app', methods: [], tor: false, bytes: 0 },
      { dest: '127.0.0.1:8547', where: 'local', kind: 'request', caller: 'app', methods: ['eth_chainId'], tor: false, bytes: 50 },
      { dest: 'rpc', purpose: 'broadcast', via: 'tor', tx_hash: `0x${'cd'.repeat(32)}` },
    ])).toEqual([
      'Stopped at the gateway: the request held a secret, so nothing was sent',
      'Stayed on this computer (127.0.0.1:8547): eth_chainId · 1 request, 50 B',
      'Broadcast (tx 0xcdcdcd…cdcd) (setting at the time: tor)',
    ]);
    expect(disclosedLines([])).toEqual([]);
  });

  // Review R3: the Audit panel printed "Public on chain" for a transaction mined on Anvil.
  it('a transaction mined on the local test chain is not public; one without a chain id still is', () => {
    const tx = `0x${'ab'.repeat(32)}`;
    expect(disclosedLines([{ tx_hash: tx, block: 1, public_fields: ['your address'], chain_id: 31337 }])).toEqual(['Mined on the local test chain, not public (tx 0xababab…abab)']);
    expect(disclosedLines([{ tx_hash: tx, block: 1, public_fields: ['your address'], chain_id: 11155111 }])).toEqual(['Public on chain: your address (tx 0xababab…abab)']);
    expect(disclosedLines([{ tx_hash: tx, block: 1, public_fields: ['your address'] }])).toEqual(['Public on chain: your address (tx 0xababab…abab)']);
  });
});

describe('the gateway files upstream calls under the request that caused them', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  const close = (s: HttpServer) => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()); });

  async function setup() {
    const upstreamHeaders: IncomingHttpHeaders[] = [];
    const upstream = createHttpServer((req, res) => {
      upstreamHeaders.push(req.headers);
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const reply = (item: any) => ({ jsonrpc: '2.0', id: item.id, result: item.method === 'eth_chainId' ? '0xaa36a7' : item.method === 'eth_blockNumber' ? '0x100' : '0x0' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)));
      });
    });
    const upPort = await new Promise<number>((r) => upstream.listen(0, '127.0.0.1', () => r((upstream.address() as AddressInfo).port)));
    cleanups.push(() => close(upstream));

    const records: EgressRecord[] = [];
    const manager = new RpcBackendManager({
      tierOrder: [2],
      tier2PublicRpc: { endpoints: [`http://127.0.0.1:${upPort}`], timeoutMs: 2000 },
      tor: { enabled: false, strictFailClosed: true },
    });
    await manager.start();
    cleanups.push(() => manager.stop());

    const token = 'e'.repeat(64);
    const listener = startCheckingRpcListener({
      listenPort: 0,
      uiOrigin: 'http://127.0.0.1:5173',
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
      launchToken: token,
      internalSecret: newInternalSecret(),
      secretsToBlock: [],
      // Also handed to the manager (attachEgressRecorder), whose upstream calls are the records checked here.
      onEgressRecord: (r) => records.push(r),
      backendManager: manager,
      allowAnvilMethods: false,
    });
    const gwPort = await new Promise<number>((r) => listener.once('listening', () => r((listener.address() as AddressInfo).port)));
    cleanups.push(() => close(listener));
    const gateway = `http://127.0.0.1:${gwPort}`;
    const client = createPublicClient({
      transport: viemHttp(gateway, { fetchOptions: { headers: { [LAUNCH_TOKEN_HEADER]: token } }, fetchFn: scopedFetch }),
    });
    // Start-up health checks are not any request's: drop them, and what the upstream saw so far.
    records.length = 0;
    upstreamHeaders.length = 0;
    return { client, records, upstreamHeaders, gateway, token };
  }

  const post = (url: string, headers: Record<string, string>, body: unknown) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('tags the calls made inside a request, and never sends the tag upstream', async () => {
    const { client, records, upstreamHeaders } = await setup();
    const request_id = randomUUID();
    await runInEgressScope({ request_id, caller: 'app' }, () => client.getBlockNumber({ cacheTime: 0 }));
    const mine = records.filter((r) => r.request_id === request_id);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.caller === 'app' && r.tor === false && r.methods?.includes('eth_blockNumber'))).toBe(true);
    expect(upstreamHeaders.length).toBeGreaterThan(0);
    expect(upstreamHeaders.some((h) => REQUEST_ID_HEADER in h || LAUNCH_TOKEN_HEADER in h)).toBe(false);

    // Outside a request: no tag.
    records.length = 0;
    await client.getBlockNumber({ cacheTime: 0 });
    expect(records.length).toBeGreaterThan(0);
    expect(records.some((r) => r.request_id)).toBe(false);
  });

  it('takes the request id only from the app: not from an extension, a page, or a malformed value', async () => {
    const { records, gateway, token } = await setup();
    const forged = randomUUID();
    const call = { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] };
    expect((await post(gateway, { origin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn', [REQUEST_ID_HEADER]: forged }, call)).status).toBe(200);
    expect((await post(gateway, { origin: 'http://127.0.0.1:5173', [REQUEST_ID_HEADER]: forged }, call)).status).toBe(200);
    expect((await post(gateway, { [LAUNCH_TOKEN_HEADER]: token, [REQUEST_ID_HEADER]: 'not-a-request-id' }, call)).status).toBe(200);
    expect(records.length).toBe(3);
    expect(records.some((r) => r.request_id)).toBe(false);
    expect(records.map((r) => r.caller)).toEqual(['wallet', 'page', 'app']);
  });

  it('records a call the DLP stopped, under its request, as sent nowhere', async () => {
    const { records, upstreamHeaders, gateway, token } = await setup();
    const request_id = randomUUID();
    const seed = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const res = await post(gateway, { [LAUNCH_TOKEN_HEADER]: token, [REQUEST_ID_HEADER]: request_id }, { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: USER, data: seed }, 'latest'] });
    expect(res.status).toBe(403);
    expect(records).toEqual([{ dest: 'none', bytes: 0, purpose: 'DLP_BLOCKED', blocked: 'DLP', request_id, caller: 'app' }]);
    expect(upstreamHeaders).toEqual([]);
  });

  it('ends up in the audit ledger and on the panel as one line per provider', async () => {
    const { client, records } = await setup();
    const dir = mkdtempSync(join(tmpdir(), 'egress-ledger-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const log = new AuditLog({ path: join(dir, 'audit.db'), keyHex: 'bb'.repeat(32) });
    cleanups.push(async () => log.close());

    const request_id = randomUUID();
    log.append({ request_id, event: 'intent.proposed', data: { action: 'TRANSFER_NATIVE', mode: 'EXECUTE' } });
    await runInEgressScope({ request_id, caller: 'app' }, async () => {
      await client.getBlockNumber({ cacheTime: 0 });
      await client.getBalance({ address: USER });
    });
    for (const rec of records) {
      const id = requestFor(rec, () => []);
      if (id) log.append({ request_id: id, event: 'egress', data: egressAuditData(rec, labels) });
    }
    const row = log.recentLedger(10).rows.find((r) => r.request_id === request_id)!;
    expect(row.disclosed.length).toBeGreaterThan(0);
    const lines = disclosedLines(row.disclosed);
    expect(lines).toHaveLength(1);
    // A loopback upstream is a node on this computer (an own node there, or Anvil): nothing left the machine.
    expect(lines[0]).toMatch(/^Stayed on this computer \(127\.0\.0\.1:\d+\): .*eth_blockNumber.*eth_getBalance.* · \d+ requests, /);
    // The balance read named USER upstream; the log keeps only that a balance was read.
    expect(JSON.stringify(row.disclosed)).not.toContain(USER.slice(2));
    expect(log.verify().ok).toBe(true);
  });
});
