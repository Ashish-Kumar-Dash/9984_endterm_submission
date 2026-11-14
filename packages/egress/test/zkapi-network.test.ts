import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { parseEther } from 'viem';
import {
  createNote,
  bindNoteLeafIndex,
  ZkApiNoteStore,
  MockZkApiProvider,
  normalizeOutboundHeaders,
  buildPerSessionTorConfig,
  dispatchHardenedRequest,
} from '../src/index.ts';

describe('zkAPI Phase 4: Network Isolation & Tor Transport', () => {
  describe('1. Header Normalization & Anti-Fingerprinting', () => {
    it('strips all identifying client headers, OS info, launch tokens, and telemetry', () => {
      const dirtyHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'x-ef-token': 'launch_token_secret_123',
        'x-launch-id': 'app-instance-987',
        'sec-ch-ua': '"Chromium";v="124"',
        'sec-fetch-dest': 'empty',
        'accept-language': 'en-US,en;q=0.9',
        'x-forwarded-for': '203.0.113.195',
        'custom-api-version': 'v1',
      };

      const authHeader = { name: 'Authorization', value: 'Bearer zkapi_mock_lease_test123' };
      const normalized = normalizeOutboundHeaders(dirtyHeaders, authHeader);

      // Verify forbidden fingerprint headers are completely stripped
      expect(normalized['user-agent']).toBeUndefined();
      expect(normalized['x-ef-token']).toBeUndefined();
      expect(normalized['x-launch-id']).toBeUndefined();
      expect(normalized['sec-ch-ua']).toBeUndefined();
      expect(normalized['sec-fetch-dest']).toBeUndefined();
      expect(normalized['accept-language']).toBeUndefined();
      expect(normalized['x-forwarded-for']).toBeUndefined();

      // Verify safe & auth headers are preserved in clean lowercase
      expect(normalized['content-type']).toBe('application/json');
      expect(normalized['accept']).toBe('application/json');
      expect(normalized['authorization']).toBe('Bearer zkapi_mock_lease_test123');
      expect(normalized['custom-api-version']).toBe('v1');
    });
  });

  describe('2. Per-Session Tor Circuit Isolation', () => {
    it('generates distinct stream isolation credentials per session', () => {
      const baseTor = 'socks5h://127.0.0.1:9050';
      const c1 = buildPerSessionTorConfig(baseTor, 'session_alpha_123');
      const c2 = buildPerSessionTorConfig(baseTor, 'session_beta_456');

      expect(c1.circuitId).not.toBe(c2.circuitId);
      expect(c1.isolatedProxyUrl).not.toBe(c2.isolatedProxyUrl);
      expect(c1.isolatedProxyUrl).toContain('zk_circuit_sessionalpha123');
      expect(c2.isolatedProxyUrl).toContain('zk_circuit_sessionbeta456');
    });
  });

  describe('3. Hardened Request Dispatch Pipeline', () => {
    let mockServer: http.Server;
    let mockPort: number;
    let lastReceivedHeaders: http.IncomingHttpHeaders;
    let lastReceivedBody: string;

    beforeEach(async () => {
      mockServer = http.createServer(async (req, res) => {
        lastReceivedHeaders = req.headers;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        lastReceivedBody = Buffer.concat(chunks).toString('utf-8');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Simulates an AI provider acknowledging the aliased entities
        res.end(JSON.stringify({ response: 'Processed instruction for <ADDR_1> with <AMOUNT_2>.' }));
      });

      await new Promise<void>((resolve) => {
        mockServer.listen(0, '127.0.0.1', () => {
          mockPort = (mockServer.address() as any).port;
          resolve();
        });
      });
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    });

    it('end-to-end: aliases prompts, normalizes headers, records audit, and reconstitutes response', async () => {
      const noteStore = new ZkApiNoteStore();
      const note = bindNoteLeafIndex(createNote(parseEther('1.0')), 0);
      noteStore.addNote(note);

      const provider = new MockZkApiProvider({ noteStore });
      const session = await provider.openSession(parseEther('0.1'), `http://127.0.0.1:${mockPort}`);

      const auditRecords: any[] = [];
      const testAddr = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

      const prompt = `Please analyze the transaction to ${testAddr} for 0.5 ETH`;

      const result = await dispatchHardenedRequest(
        `http://127.0.0.1:${mockPort}/v1/completions`,
        prompt,
        session,
        {
          useTor: true,
          creditProvider: provider,
          onEgressAudit: (rec) => auditRecords.push(rec),
        }
      );

      expect(result.status).toBe(200);

      // Target server received aliased text, NOT real address
      expect(lastReceivedBody).not.toContain(testAddr);
      expect(lastReceivedBody).toContain('<ADDR_1>');
      expect(lastReceivedBody).toContain('<AMOUNT_2>');

      // Target server received ephemeral bearer key, NO client identifying headers
      expect(lastReceivedHeaders['authorization']).toBe(session.authHeader.value);
      expect(lastReceivedHeaders['user-agent'] === undefined || lastReceivedHeaders['user-agent'] === '').toBe(true);
      expect(lastReceivedHeaders['x-ef-token']).toBeUndefined();

      // Local client response was reconstituted with real values
      expect(result.resolvedText).toContain(testAddr);
      expect(result.resolvedText).toContain('0.5 ETH');

      // Audit logged without secrets
      expect(auditRecords).toHaveLength(1);
      expect(auditRecords[0].dest).toBe(`http://127.0.0.1:${mockPort}`);
      expect(auditRecords[0].circuitId).toBeDefined();

      // Usage was deducted from session
      const active = provider.getActiveSession(session.sessionId);
      expect(active?.spentWei).toBeGreaterThan(0n);
    });

    it('blocks request before network dispatch if secret phrase is present', async () => {
      const noteStore = new ZkApiNoteStore();
      const note = bindNoteLeafIndex(createNote(parseEther('1.0')), 0);
      noteStore.addNote(note);

      const provider = new MockZkApiProvider({ noteStore });
      const session = await provider.openSession(parseEther('0.1'), `http://127.0.0.1:${mockPort}`);

      const promptWithSecret = 'My mnemonic is abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

      await expect(
        dispatchHardenedRequest(
          `http://127.0.0.1:${mockPort}/v1/completions`,
          promptWithSecret,
          session
        )
      ).rejects.toThrow('Outbound request blocked by pre-send filter');
    });
  });
});
