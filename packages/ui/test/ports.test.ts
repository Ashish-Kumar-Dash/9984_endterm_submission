import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { ANVIL_CHAIN_ID, LAUNCH_TOKEN_HEADER, SEPOLIA_CHAIN_ID, newInternalSecret } from '@acl/egress';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANVIL_DEFAULT_EGRESS_PORT,
  ANVIL_DEFAULT_PORT,
  SEPOLIA_DEFAULT_EGRESS_PORT,
  bootEgressGateway,
  isPortFree,
  parseEgressPort,
  startEgressGateway,
} from '../src/ports.ts';

async function allocPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function startRpcStandIn(chainIdHex: string): Promise<{
  server: HttpServer;
  port: number;
  seenMethods: string[];
}> {
  const seenMethods: string[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const method = body?.method as string;
      seenMethods.push(method);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (method === 'eth_chainId') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: chainIdHex }));
        return;
      }
      if (method === 'eth_blockNumber') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x10' }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0xok' }));
    });
  });
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePort((server.address() as AddressInfo).port));
  });
  return { server, port, seenMethods };
}

function closeHttpServer(s: HttpServer): Promise<void> {
  return new Promise((r) => {
    s.closeAllConnections?.();
    s.close(() => r());
  });
}

function closeNetServer(s: NetServer): Promise<void> {
  return new Promise((r) => {
    s.close(() => r());
  });
}

describe('Phase 1b/1d: ACL_EGRESS_PORT & Egress Gateway Lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = [];
  const UI_ORIGIN = 'http://127.0.0.1:5173';
  const TOKEN = 'a'.repeat(64);
  const SECRET = newInternalSecret();

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  it('uses per-network defaults (Sepolia 8545, Anvil 8546)', () => {
    expect(SEPOLIA_DEFAULT_EGRESS_PORT).toBe(8545);
    expect(ANVIL_DEFAULT_EGRESS_PORT).toBe(8546);
    expect(ANVIL_DEFAULT_PORT).toBe(8545);

    expect(parseEgressPort(undefined, { isAnvil: false })).toBe(8545);
    expect(parseEgressPort('', { isAnvil: false })).toBe(8545);
    expect(parseEgressPort(undefined, { isAnvil: true })).toBe(8546);
    expect(parseEgressPort('', { isAnvil: true })).toBe(8546);
  });

  it('validates ACL_EGRESS_PORT range (1024-65535), format, and rejects collision with Anvil port', () => {
    expect(parseEgressPort('1024', { isAnvil: false })).toBe(1024);
    expect(parseEgressPort('9545', { isAnvil: true })).toBe(9545);
    expect(parseEgressPort('65535', { isAnvil: false })).toBe(65535);

    for (const bad of ['0', '80', '1023', '65536', '70000', '-8545', '8545.5', 'abc', 'http://127.0.0.1:8546']) {
      expect(() => parseEgressPort(bad, { isAnvil: false })).toThrow(/ACL_EGRESS_PORT/);
      expect(() => parseEgressPort(bad, { isAnvil: true })).toThrow(/ACL_EGRESS_PORT/);
    }

    // Same port as Anvil must be refused in Anvil mode, allowed in Sepolia mode
    expect(() => parseEgressPort('8545', { isAnvil: true })).toThrow(/cannot equal the Anvil port/);
    expect(() => parseEgressPort('9000', { isAnvil: true, anvilPort: 9000 })).toThrow(/cannot equal the Anvil port/);
    expect(parseEgressPort('8545', { isAnvil: false })).toBe(8545);
  });

  it('Anvil mode starts with Anvil stand-in on Anvil port, gateway binds egress port and forwards Anvil methods safely', async () => {
    const anvilStandIn = await startRpcStandIn('0x7a69');
    cleanups.push(() => closeHttpServer(anvilStandIn.server));
    const gatewayPort = await allocPort();

    const gw = await startEgressGateway({
      isAnvil: true,
      egressPort: gatewayPort,
      anvilPort: anvilStandIn.port,
      uiOrigin: UI_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      onEgressRecord: () => {},
    });
    cleanups.push(gw.stop);

    expect(gw.listenPort).toBe(gatewayPort);
    expect(gw.backendManager.getStatus().tier).toBe(3);
    expect(gw.backendManager.getStatus().chainId).toBe(ANVIL_CHAIN_ID);

    // Server-to-gateway request (eth_chainId + anvil_setCode) succeeds and forwards to Anvil stand-in
    const res = await fetch(`http://127.0.0.1:${gatewayPort}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [LAUNCH_TOKEN_HEADER]: TOKEN,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anvil_setCode', params: ['0x0000000000000000000000000000000000000001', '0x'] }),
    });
    expect(res.status).toBe(200);
    expect(anvilStandIn.seenMethods).toContain('anvil_setCode');

    // Browser Origin is rejected for Anvil-only method even in Anvil mode
    const browserRes = await fetch(`http://127.0.0.1:${gatewayPort}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: UI_ORIGIN,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'anvil_setCode', params: [] }),
    });
    expect(browserRes.status).toBe(403);
  });

  it('Sepolia mode with busy egress port fails closed with ACL_EGRESS_PORT message and does not connect anywhere', async () => {
    const blocker = createNetServer();
    const busyPort = await new Promise<number>((resolvePort, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolvePort((blocker.address() as AddressInfo).port));
    });
    cleanups.push(() => closeNetServer(blocker));

    const upstream = await startRpcStandIn('0xaa36a7');
    cleanups.push(() => closeHttpServer(upstream.server));

    await expect(
      startEgressGateway({
        isAnvil: false,
        egressPort: busyPort,
        uiOrigin: UI_ORIGIN,
        launchToken: TOKEN,
        internalSecret: SECRET,
        onEgressRecord: () => {},
        backendConfig: {
          tierOrder: [2],
          tier2PublicRpc: { endpoints: [`http://127.0.0.1:${upstream.port}`], timeoutMs: 1000 },
        },
      })
    ).rejects.toThrow(/ACL_EGRESS_PORT/);

    // Upstream RPC must never have been contacted when gateway port is busy
    expect(upstream.seenMethods).toHaveLength(0);
  });

  it('bootEgressGateway exits with code 1 and names ACL_EGRESS_PORT when port is busy, invalid, or collides with Anvil', async () => {
    const blocker = createNetServer();
    const busyPort = await new Promise<number>((resolvePort, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolvePort((blocker.address() as AddressInfo).port));
    });
    cleanups.push(() => closeNetServer(blocker));

    const upstream = await startRpcStandIn('0xaa36a7');
    cleanups.push(() => closeHttpServer(upstream.server));

    const runBoot = async (rawEgressPort: string | undefined, isAnvil: boolean) => {
      const errors: string[] = [];
      let exitCode: number | null = null;
      const res = await bootEgressGateway({
        isAnvil,
        rawEgressPort,
        uiOrigin: UI_ORIGIN,
        launchToken: TOKEN,
        internalSecret: SECRET,
        onEgressRecord: () => {},
        backendConfig: {
          tierOrder: [2],
          tier2PublicRpc: { endpoints: [`http://127.0.0.1:${upstream.port}`], timeoutMs: 1000 },
        },
        logError: (msg) => errors.push(msg),
        exit: (code) => {
          exitCode = code;
        },
      });
      return { res, exitCode, stderr: errors.join('\n') };
    };

    const busyRes = await runBoot(String(busyPort), false);
    expect(busyRes.res).toBeNull();
    expect(busyRes.exitCode).toBe(1);
    expect(busyRes.stderr).toContain('[ui-server]');
    expect(busyRes.stderr).toContain('ACL_EGRESS_PORT');
    expect(upstream.seenMethods).toHaveLength(0);

    const invalidRes = await runBoot('80', false);
    expect(invalidRes.res).toBeNull();
    expect(invalidRes.exitCode).toBe(1);
    expect(invalidRes.stderr).toContain('[ui-server]');
    expect(invalidRes.stderr).toContain('ACL_EGRESS_PORT');

    const clashRes = await runBoot('8545', true);
    expect(clashRes.res).toBeNull();
    expect(clashRes.exitCode).toBe(1);
    expect(clashRes.stderr).toContain('[ui-server]');
    expect(clashRes.stderr).toContain('ACL_EGRESS_PORT');
    expect(upstream.seenMethods).toHaveLength(0);
  });

  it('network switch Sepolia -> Anvil -> Sepolia cleanly stops gateway listeners with no port left bound', async () => {
    const sepoliaRpc = await startRpcStandIn('0xaa36a7');
    cleanups.push(() => closeHttpServer(sepoliaRpc.server));

    const anvilRpc = await startRpcStandIn('0x7a69');
    cleanups.push(() => closeHttpServer(anvilRpc.server));

    const sepoliaPort = await allocPort();
    const anvilGatewayPort = await allocPort();

    // 1. Start Sepolia gateway
    const gw1 = await startEgressGateway({
      isAnvil: false,
      egressPort: sepoliaPort,
      uiOrigin: UI_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      onEgressRecord: () => {},
      backendConfig: {
        tierOrder: [2],
        tier2PublicRpc: { endpoints: [`http://127.0.0.1:${sepoliaRpc.port}`], timeoutMs: 1000 },
      },
    });
    expect(gw1.backendManager.getStatus().chainId).toBe(SEPOLIA_CHAIN_ID);
    expect(await isPortFree(sepoliaPort)).toBe(false);

    // Switch Sepolia -> Anvil: stop Sepolia gateway cleanly and verify port is released
    await gw1.stop();
    expect(await isPortFree(sepoliaPort)).toBe(true);

    // 2. Start Anvil gateway
    const gw2 = await startEgressGateway({
      isAnvil: true,
      egressPort: anvilGatewayPort,
      anvilPort: anvilRpc.port,
      uiOrigin: UI_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      onEgressRecord: () => {},
    });
    expect(gw2.backendManager.getStatus().chainId).toBe(ANVIL_CHAIN_ID);
    expect(await isPortFree(anvilGatewayPort)).toBe(false);

    // Switch Anvil -> Sepolia: stop Anvil gateway cleanly and verify port is released
    await gw2.stop();
    expect(await isPortFree(anvilGatewayPort)).toBe(true);

    // 3. Start Sepolia gateway again on the original Sepolia port
    const gw3 = await startEgressGateway({
      isAnvil: false,
      egressPort: sepoliaPort,
      uiOrigin: UI_ORIGIN,
      launchToken: TOKEN,
      internalSecret: SECRET,
      onEgressRecord: () => {},
      backendConfig: {
        tierOrder: [2],
        tier2PublicRpc: { endpoints: [`http://127.0.0.1:${sepoliaRpc.port}`], timeoutMs: 1000 },
      },
    });
    expect(gw3.backendManager.getStatus().chainId).toBe(SEPOLIA_CHAIN_ID);
    await gw3.stop();
    expect(await isPortFree(sepoliaPort)).toBe(true);
  });
});
