/**
 * The egress DLP and the keys of the user's own accounts (privacy audit 2026-11-19): `containsSecret(bodyStr)` ran with
 * no known addresses, so a raw private key, even the connected account's own, left the machine. A 32-byte value is
 * refused when it derives to a known address; tx hashes, which look the same, still pass.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { privateKeyToAddress } from 'viem/accounts';
import { LAUNCH_TOKEN_HEADER, RpcBackendManager, SEPOLIA_CHAIN_ID, startCheckingRpcListener } from '../src/index.ts';
import { FaultInjectionProxy } from './faultInjectionProxy.ts';

const UPSTREAM = 19651;
const LISTEN = 19652;
const KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const SESSION_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OWN = privateKeyToAddress(`0x${KEY}`);
const SESSION = privateKeyToAddress(`0x${SESSION_KEY}`);
const TX_HASH = '8a7d2f9c3b1e4a6d5c0f9e8b7a6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d';
const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const call = (data: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: '0x0000000000000000000000000000000000000001', data }, 'latest'] });

describe('egress DLP: keys of known accounts', () => {
  let upstream: FaultInjectionProxy;
  beforeAll(async () => {
    upstream = new FaultInjectionProxy(UPSTREAM, { mode: 'healthy', chainId: SEPOLIA_CHAIN_ID, blockNumber: 1000000n });
    await upstream.start();
  });
  afterAll(async () => upstream.close());
  beforeEach(() => upstream.receivedBodies.splice(0));

  const manager = (known?: () => string[]) =>
    new RpcBackendManager({ tierOrder: [2], tier2PublicRpc: { endpoints: [`http://127.0.0.1:${UPSTREAM}`], timeoutMs: 1000 } }, known ? { dlpKnownAddresses: known } : {});

  it('refuses the connected account key and the session key, with or without 0x, and sends nothing', async () => {
    const m = manager(() => [OWN, SESSION]);
    await m.start();
    try {
      for (const data of [`0x${KEY}`, KEY, `0x${SESSION_KEY}`, `0x${'00'.repeat(4)}${KEY}`]) {
        const res = await m.dispatch(call(data));
        expect(res.status, data).toBe(403);
        expect(JSON.parse(res.body).error).toBe('DLP_BLOCKED_SECRET_IN_EGRESS');
      }
      expect(upstream.receivedBodies.some((b) => b.includes(KEY) || b.includes(SESSION_KEY))).toBe(false);
    } finally {
      await m.stop();
    }
  });

  it('refuses Base64 of a known key on egress while allowing Base64 of a public 32-byte hash', async () => {
    const m = manager(() => [OWN, SESSION]);
    await m.start();
    try {
      const ownB64 = Buffer.from(KEY, 'hex').toString('base64');
      const sessionB64 = Buffer.from(SESSION_KEY, 'hex').toString('base64');
      const hashB64 = Buffer.from(TX_HASH, 'hex').toString('base64');
      for (const b64 of [ownB64, sessionB64]) {
        const res = await m.dispatch(call(b64));
        expect(res.status, b64).toBe(403);
        expect(JSON.parse(res.body).error).toBe('DLP_BLOCKED_SECRET_IN_EGRESS');
      }
      expect((await m.dispatch(call(hashB64))).status).toBe(200);
      expect(upstream.receivedBodies.some((b) => b.includes(ownB64) || b.includes(sessionB64))).toBe(false);
    } finally {
      await m.stop();
    }
  });

  it('lets a tx hash through: it is 32 bytes too, and public', async () => {
    const m = manager(() => [OWN, SESSION]);
    await m.start();
    try {
      const res = await m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [`0x${TX_HASH}`] }));
      expect(res.status).toBe(200);
    } finally {
      await m.stop();
    }
  });

  it('reads the known accounts on every request (an account connected after start-up counts)', async () => {
    const known: string[] = [];
    const m = manager(() => known);
    await m.start();
    try {
      expect((await m.dispatch(call(`0x${KEY}`))).status).not.toBe(403);
      known.push(OWN);
      expect((await m.dispatch(call(`0x${KEY}`))).status).toBe(403);
    } finally {
      await m.stop();
    }
  });

  it('the listener hands its known accounts to the manager, so both scans refuse the key', async () => {
    const m = manager();
    await m.start();
    const listener = startCheckingRpcListener({
      listenPort: LISTEN,
      uiOrigin: 'http://127.0.0.1:5173',
      launchToken: 'test-launch-token',
      internalSecret: 'test-internal-secret',
      secretsToBlock: [],
      dlpKnownAddresses: () => [OWN],
      onEgressRecord: () => {},
      backendManager: m,
    } as never);
    try {
      await new Promise<void>((r) => (listener.listening ? r() : listener.once('listening', () => r())));
      const res = await fetch(`http://127.0.0.1:${LISTEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', [LAUNCH_TOKEN_HEADER]: 'test-launch-token' }, body: call(`0x${KEY}`) });
      expect(res.status).toBe(403);
      expect((await m.dispatch(call(`0x${KEY}`))).status).toBe(403);
      expect(upstream.receivedBodies.some((b) => b.includes(KEY))).toBe(false);
    } finally {
      await new Promise<void>((r) => listener.close(() => r()));
      await m.stop();
    }
  });

  it('refuses a seed phrase in the encodings a reader decodes (URL, hex of UTF-8)', async () => {
    const m = manager();
    await m.start();
    try {
      const encoded = [encodeURIComponent(SEED), `0x${Buffer.from(SEED).toString('hex')}`];
      for (const data of encoded) expect((await m.dispatch(call(data))).status, data).toBe(403);
      expect(upstream.receivedBodies.some((b) => encoded.some((e) => b.includes(e)))).toBe(false);
    } finally {
      await m.stop();
    }
  });
});
