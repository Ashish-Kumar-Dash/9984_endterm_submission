import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANVIL_CONFIG } from '@acl/config';
import { DEFAULT_PRIVACY, UserSettings, tokenChoices } from '@acl/settings';
import { newInternalSecret } from '@acl/egress';
import { afterEach, describe, expect, it } from 'vitest';
import { ownNodeFromEnv, resolveOwnNode, startEgressGateway, type StartedEgressGateway } from '../src/ports.ts';
import { SettingsApi } from '../src/settings-api.ts';
import { WalletRouteProbe } from '../src/wallet-route.ts';

const UI_ORIGIN = 'http://127.0.0.1:5173';
const METAMASK = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createNetServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
}

/** A fake Sepolia node standing in for the user's own (geth/reth/...): records every method it is asked. */
async function sepoliaNode(): Promise<{ url: string; calls: string[] }> {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const one = (r: any) => {
        calls.push(r.method);
        const result = r.method === 'eth_chainId' ? '0xaa36a7' : r.method === 'eth_blockNumber' ? '0x10' : r.method === 'eth_syncing' ? false : '0x0';
        return { jsonrpc: '2.0', id: r.id, result };
      };
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

async function gatewayOn(ownNodeUrl: string, probe?: WalletRouteProbe): Promise<StartedEgressGateway> {
  const gw = await startEgressGateway({
    isAnvil: false,
    egressPort: await freePort(),
    uiOrigin: UI_ORIGIN,
    launchToken: 'test-token',
    internalSecret: newInternalSecret(),
    onEgressRecord: () => {},
    ownNodeUrl,
    ...(probe ? { onExtensionRpc: (m: string, p: unknown) => probe.observe(m, p) } : {}),
    backendConfig: { decoy: { enabled: false }, jitter: { enabled: false } },
  });
  cleanups.push(() => gw.stop());
  return gw;
}

const read = (gw: StartedEgressGateway, origin: string, address: string) =>
  fetch(`http://127.0.0.1:${gw.listenPort}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }),
  });

describe('fix #1: SEPOLIA_RPC_URL makes the user node the only upstream', () => {
  it('SEPOLIA_RPC_URL first, LOCAL_EXECUTION_RPC_URL as the older name, blank is unset', () => {
    expect(ownNodeFromEnv({ SEPOLIA_RPC_URL: ' http://127.0.0.1:8547 ', LOCAL_EXECUTION_RPC_URL: 'http://x:1' })).toBe('http://127.0.0.1:8547');
    expect(ownNodeFromEnv({ LOCAL_EXECUTION_RPC_URL: 'http://127.0.0.1:8547' })).toBe('http://127.0.0.1:8547');
    expect(ownNodeFromEnv({ SEPOLIA_RPC_URL: '  ' })).toBeNull();
    expect(ownNodeFromEnv({})).toBeNull();
  });

  it('accepts a node on this machine, on the LAN, or over https', () => {
    expect(resolveOwnNode('http://127.0.0.1:8547', 8545)).toEqual({ url: 'http://127.0.0.1:8547/' });
    expect(resolveOwnNode('http://localhost:9545', 8545)).toEqual({ url: 'http://localhost:9545/' });
    expect(resolveOwnNode('http://192.168.1.20:8545', 8545)).toEqual({ url: 'http://192.168.1.20:8545/' });
    expect(resolveOwnNode('http://sepolia-node.local:8545', 8545)).toEqual({ url: 'http://sepolia-node.local:8545/' });
    expect(resolveOwnNode('https://my-node.example/rpc', 8545)).toEqual({ url: 'https://my-node.example/rpc' });
  });

  it('refuses what cannot be used safely, so the server stops instead of quietly using public nodes', () => {
    expect(() => resolveOwnNode('not a url', 8545)).toThrow(/not a URL/);
    expect(() => resolveOwnNode('ws://127.0.0.1:8546', 8545)).toThrow(/http\(s\)/);
    expect(() => resolveOwnNode('http://203.0.113.9:8545', 8545)).toThrow(/plain http/);
    // The old .env.example used 8545 for the node, which is the gateway's own port: it would forward to itself.
    expect(() => resolveOwnNode('http://127.0.0.1:8545', 8545)).toThrow(/forward to itself/);
    expect(() => resolveOwnNode('http://localhost:8545', 8545)).toThrow(/forward to itself/);
  });

  it('the built-in public provider from the old .env.example line is ignored, keeping the cross-checked pool', () => {
    const r = resolveOwnNode('https://ethereum-sepolia-rpc.publicnode.com', 8545);
    expect(r).toHaveProperty('ignored');
    expect((r as { ignored: string }).ignored).toMatch(/built-in public providers/);
  });

  it('the gateway starts on the user node alone: USER_NODE, no role split, every read answered by that node', async () => {
    const own = await sepoliaNode();
    const gw = await gatewayOn(own.url);
    expect(gw.backendManager.getStatus()).toMatchObject({ tier: 2, mode: 'USER_NODE', trust: 'USER_NODE', roleSplitActive: false });
    const res = await read(gw, UI_ORIGIN, `0x${'11'.repeat(20)}`);
    expect(res.status).toBe(200);
    expect(own.calls).toContain('eth_getBalance');
    // No public host is even allowed: CentralEgress may reach this node and nothing else.
    expect(gw.backendManager.config.tier2PublicRpc.endpoints).toEqual([`${own.url}/`]);
    expect(gw.backendManager.config.roleSplit).toBeUndefined();
  });

  it('a node URL on the gateway port, or with STRICT_HELIOS, refuses to start before anything binds', async () => {
    const port = await freePort();
    const base = { isAnvil: false, egressPort: port, uiOrigin: UI_ORIGIN, launchToken: 't', internalSecret: newInternalSecret(), onEgressRecord: () => {} };
    await expect(startEgressGateway({ ...base, ownNodeUrl: `http://127.0.0.1:${port}` })).rejects.toThrow(/forward to itself/);
    const was = process.env.STRICT_HELIOS;
    process.env.STRICT_HELIOS = '1';
    cleanups.push(() => { if (was === undefined) delete process.env.STRICT_HELIOS; else process.env.STRICT_HELIOS = was; });
    await expect(startEgressGateway({ ...base, ownNodeUrl: 'http://127.0.0.1:8547' })).rejects.toThrow(/STRICT_HELIOS/);
  });

  it('on Anvil the own-node setting is ignored (the chain is already local)', async () => {
    // Validation never runs on Anvil, so even an unusable value cannot stop a local run.
    const port = await freePort();
    const anvil = await freePort();
    const gw = startEgressGateway({ isAnvil: true, egressPort: port, anvilPort: anvil, uiOrigin: UI_ORIGIN, launchToken: 't', internalSecret: newInternalSecret(), onEgressRecord: () => {}, ownNodeUrl: 'not a url' });
    const started = await gw;
    cleanups.push(() => started.stop());
    expect(started.backendManager.config.ownNode).toBeUndefined();
  });
});

describe('option 2: strict wallet route (walletRoute: GATEWAY_ONLY)', () => {
  it('the probe passes only for the exact address it handed out, and only for two minutes', () => {
    let now = 1_000;
    const probe = new WalletRouteProbe(() => now);
    expect(probe.onGateway()).toBe(false);
    const address = probe.start();
    probe.observe('eth_getBalance', [`0x${'00'.repeat(20)}`, 'latest']);
    probe.observe('eth_getTransactionCount', [address, 'latest']);
    expect(probe.onGateway()).toBe(false);
    probe.observe('eth_getBalance', [address.toUpperCase().replace('0X', '0x'), 'latest']);
    expect(probe.onGateway()).toBe(true);
    now += 120_001;
    expect(probe.onGateway()).toBe(false);
    probe.observe('eth_getBalance', [address, 'latest']);
    expect(probe.onGateway()).toBe(true);
    probe.start(); // a new probe forgets the old pass: a wallet switched back to its own RPC must pass again
    expect(probe.onGateway()).toBe(false);
  });

  it('through the real gateway: the page reading the probe address does not count, MetaMask reading it does', async () => {
    const own = await sepoliaNode();
    const probe = new WalletRouteProbe();
    const gw = await gatewayOn(own.url, probe);
    const address = probe.start();

    expect((await read(gw, UI_ORIGIN, address)).status).toBe(200);
    expect(probe.onGateway()).toBe(false);

    expect((await read(gw, METAMASK, address)).status).toBe(200);
    expect(probe.onGateway()).toBe(true);
  });

  it('the setting defaults to MetaMask\'s own provider, saves GATEWAY_ONLY, and a file without it stays valid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acl-wallet-route-'));
    const path = join(dir, 'settings.json');
    const tokens = tokenChoices(ANVIL_CONFIG);
    const api = new SettingsApi({ path, tokens, isBusy: () => false });
    expect(api.walletRoute()).toBe('WALLET_DEFAULT');
    expect((api.handle('/api/settings/get', '{}')!.body as any).walletRoute).toBe('WALLET_DEFAULT');

    const body = { permission: 'CONFIRM_ALL', limits: [], privacy: DEFAULT_PRIVACY };
    expect(api.handle('/api/settings/save', JSON.stringify({ ...body, walletRoute: 'GATEWAY_ONLY' }))!.status).toBe(200);
    expect(api.walletRoute()).toBe('GATEWAY_ONLY');
    expect(JSON.parse(readFileSync(path, 'utf8')).walletRoute).toBe('GATEWAY_ONLY');
    // A save that does not mention it (an older panel) keeps the strict choice; it is changed only on purpose.
    expect(api.handle('/api/settings/save', JSON.stringify(body))!.status).toBe(200);
    expect(new SettingsApi({ path, tokens, isBusy: () => false }).walletRoute()).toBe('GATEWAY_ONLY');
    expect(api.handle('/api/settings/save', JSON.stringify({ ...body, walletRoute: 'NOWHERE' }))!.status).toBe(400);

    // Back to the default: the field is removed again, so the file is what an older app (strict schema) can read.
    expect(api.handle('/api/settings/save', JSON.stringify({ ...body, walletRoute: 'WALLET_DEFAULT' }))!.status).toBe(200);
    expect(api.walletRoute()).toBe('WALLET_DEFAULT');
    expect(JSON.parse(readFileSync(path, 'utf8'))).not.toHaveProperty('walletRoute');
    expect(api.handle('/api/settings/save', JSON.stringify({ ...body, walletRoute: 'GATEWAY_ONLY' }))!.status).toBe(200);

    const old = JSON.parse(readFileSync(path, 'utf8'));
    delete old.walletRoute;
    expect(UserSettings.safeParse(old).success).toBe(true);
  });
});
