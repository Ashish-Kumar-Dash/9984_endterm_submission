/**
 * Observer Proxy (§PHASE 2A.1).
 *
 * A Node HTTP server (no external frameworks) that forwards JSON-RPC calls
 * (including batch arrays) to the chain backend while logging exactly what an
 * untrusted RPC provider's infrastructure records.
 *
 * Enforces strict separation: logs ONLY ProviderViewRecord (NO ground-truth labels).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ProviderViewRecord } from './types.ts';
import type { ChainBackend, JsonRpcRequest } from './chainBackend.ts';
import type { Clock } from './clock.ts';

export interface ObserverProxyConfig {
  backend: ChainBackend;
  clock: Clock;
  roleName?: string;
  simulateRateLimitRate?: number;
  simulateTimeoutRate?: number;
}

export class ObserverProxy {
  private server: http.Server | null = null;
  private port = 0;
  private records: ProviderViewRecord[] = [];
  private config: ObserverProxyConfig;

  constructor(config: ObserverProxyConfig) {
    this.config = config;
  }

  getRecords(): ProviderViewRecord[] {
    return [...this.records];
  }

  clearRecords(): void {
    this.records = [];
  }

  getPort(): number {
    return this.port;
  }

  getUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        const startTime = this.config.clock.now();
        const clientIp = (req.headers['x-sim-ip'] as string) || req.socket.remoteAddress || '127.0.0.1';
        
        // Extract API key from path (/v1/apiKey) or header
        let apiKey: string | undefined = req.headers['x-api-key'] as string | undefined;
        if (!apiKey && req.url) {
          const match = req.url.match(/\/v[0-9]+\/([^/?#]+)/);
          if (match && match[1] && match[1] !== 'rpc') {
            apiKey = match[1];
          }
        }

        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          const rawBody = Buffer.concat(chunks).toString('utf-8');
          let parsed: any;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
            return;
          }

          // Check simulated failures
          const randomVal = Math.random();
          if (this.config.simulateTimeoutRate && randomVal < this.config.simulateTimeoutRate) {
            // Simulated timeout
            const rec: ProviderViewRecord = {
              id: req.headers['x-request-id'] as string || `req_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
              timestamp: startTime,
              sourceIp: clientIp,
              apiKey,
              method: Array.isArray(parsed) ? 'batch' : parsed.method || 'unknown',
              addressParams: this.extractAddresses(parsed),
              responseSizeBytes: 0,
              latencyMs: 5000,
              statusCode: 504,
              error: 'Gateway Timeout (Simulated)',
            };
            this.records.push(rec);
            res.writeHead(504, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Gateway Timeout' }));
            return;
          }

          if (this.config.simulateRateLimitRate && randomVal < (this.config.simulateRateLimitRate + (this.config.simulateTimeoutRate || 0))) {
            const rec: ProviderViewRecord = {
              id: req.headers['x-request-id'] as string || `req_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
              timestamp: startTime,
              sourceIp: clientIp,
              apiKey,
              method: Array.isArray(parsed) ? 'batch' : parsed.method || 'unknown',
              addressParams: this.extractAddresses(parsed),
              responseSizeBytes: 42,
              latencyMs: 15,
              statusCode: 429,
              error: 'Too Many Requests (Simulated)',
            };
            this.records.push(rec);
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Too Many Requests' }));
            return;
          }

          // Handle batch or single RPC
          let responseBody: any;
          let statusCode = 200;

          if (Array.isArray(parsed)) {
            const results = await Promise.all(
              parsed.map((item: JsonRpcRequest) => this.config.backend.handleRpc(item))
            );
            responseBody = results.map((r) => r.body);
            statusCode = results.some((r) => r.status !== 200) ? 207 : 200;
          } else {
            const result = await this.config.backend.handleRpc(parsed);
            responseBody = result.body;
            statusCode = result.status;
          }

          const responseText = JSON.stringify(responseBody);
          const endTime = this.config.clock.now();
          const latencyMs = Math.max(1, endTime - startTime);

          const reqId = (req.headers['x-request-id'] as string) || (Array.isArray(parsed) ? parsed[0]?.id : parsed.id)?.toString() || `req_${Date.now()}`;

          // Log provider view
          const record: ProviderViewRecord = {
            id: String(reqId),
            timestamp: startTime,
            sourceIp: clientIp,
            apiKey,
            method: Array.isArray(parsed) ? `batch[${parsed.map((p) => p.method).join(',')}]` : parsed.method || 'unknown',
            addressParams: this.extractAddresses(parsed),
            responseSizeBytes: Buffer.byteLength(responseText, 'utf-8'),
            latencyMs,
            statusCode,
          };
          this.records.push(record);

          res.writeHead(statusCode, { 'content-type': 'application/json' });
          res.end(responseText);
        });
      });

      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server?.address() as AddressInfo;
        this.port = addr.port;
        resolve(this.port);
      });

      this.server.on('error', reject);
    });
  }

  async stop(): Promise<void> {
    if (this.server) {
      return new Promise((resolve) => {
        this.server?.close(() => resolve());
        this.server = null;
      });
    }
  }

  private extractAddresses(payload: any): string[] {
    const addresses = new Set<string>();
    const ethAddressRegex = /^0x[0-9a-fA-F]{40}$/;

    const scan = (val: any) => {
      if (!val) return;
      if (typeof val === 'string' && ethAddressRegex.test(val)) {
        addresses.add(val.toLowerCase());
      } else if (Array.isArray(val)) {
        for (const item of val) scan(item);
      } else if (typeof val === 'object') {
        for (const k of Object.keys(val)) scan(val[k]);
      }
    };

    scan(payload);
    // A provider recovers the sender of every raw transaction (ecrecover on its signature). The simulated raw
    // transaction carries the sender in clear in place of a real signature.
    if (payload?.method === 'eth_sendRawTransaction') {
      const sender = String(payload.params?.[0] ?? '').match(/sender_([0-9a-fA-F]{40})/);
      if (sender) addresses.add(`0x${sender[1]!.toLowerCase()}`);
    }
    return Array.from(addresses);
  }
}

