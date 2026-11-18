import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { newInternalSecret } from '@acl/egress';
import { afterEach, describe, expect, it } from 'vitest';
import { startEgressGateway, type StartedEgressGateway } from '../src/ports.ts';
import { WalletRouteProbe } from '../src/wallet-route.ts';

const UI_ORIGIN = 'http://127.0.0.1:5173';
const METAMASK = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';

describe('WalletRouteProbe', () => {
  it('passes only for the exact address it handed out, and only for two minutes', () => {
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
});

describe('the gateway reports the wallet extension, and only it', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  });

  async function gateway(probe: WalletRouteProbe): Promise<StartedEgressGateway> {
    const upstream: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { id, method } = JSON.parse(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0xaa36a7' : method === 'eth_blockNumber' ? '0x10' : '0x0' }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise((r) => upstream.close(() => r())));
    const port = await new Promise<number>((r) => {
      const s = createNetServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    const gw = await startEgressGateway({
      isAnvil: false,
      egressPort: port,
      uiOrigin: UI_ORIGIN,
      launchToken: 'test-token',
      internalSecret: newInternalSecret(),
      onEgressRecord: () => {},
      onExtensionRpc: (m, p) => probe.observe(m, p),
      backendConfig: {
        tierOrder: [2],
        tier2PublicRpc: { endpoints: [`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`], timeoutMs: 1000 },
      },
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

  it('the probe read from the page itself does not count; from MetaMask it does', async () => {
    const probe = new WalletRouteProbe();
    const gw = await gateway(probe);
    const address = probe.start();

    expect((await read(gw, UI_ORIGIN, address)).status).toBe(200);
    expect(probe.onGateway()).toBe(false);

    expect((await read(gw, METAMASK, address)).status).toBe(200);
    expect(probe.onGateway()).toBe(true);
  });
});
