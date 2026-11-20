import http from 'node:http';

export interface FaultConfig {
  mode:
    | 'healthy'
    | 'down'
    | 'slow'
    | 'stale_block'
    | 'wrong_chain_id'
    | 'rate_limited_429'
    | 'malformed_json'
    | 'unsupported_proof'
    | 'fault';
  status?: number;
  body?: string;
  chainId?: number;
  blockNumber?: bigint;
  slowDelayMs?: number;
}

export class FaultInjectionProxy {
  readonly port: number;
  private server: http.Server | null = null;
  private faultConfig: FaultConfig;
  public requestCount = 0;
  public receivedBodies: string[] = [];

  constructor(port: number, initialFault: FaultConfig = { mode: 'healthy' }) {
    this.port = port;
    this.faultConfig = initialFault;
  }

  setFault(fault: FaultConfig): void {
    this.faultConfig = fault;
  }

  async start(): Promise<void> {
    if (this.faultConfig.mode === 'down') {
      return; // Do not listen on port, simulating down endpoint
    }

    this.server = http.createServer(async (req, res) => {
      this.requestCount++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyStr = Buffer.concat(chunks).toString('utf-8');
      this.receivedBodies.push(bodyStr);

      if (this.faultConfig.mode === 'down') {
        req.destroy();
        return;
      }

      if (this.faultConfig.mode === 'slow') {
        const delay = this.faultConfig.slowDelayMs ?? 6000;
        await new Promise((r) => setTimeout(r, delay));
      }

      if (this.faultConfig.mode === 'fault') {
        res.writeHead(this.faultConfig.status ?? 500, { 'Content-Type': 'application/json' });
        res.end(this.faultConfig.body ?? JSON.stringify({ error: 'fault' }));
        return;
      }

      if (this.faultConfig.mode === 'rate_limited_429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
        res.end(JSON.stringify({ error: { code: -32005, message: 'Rate limit exceeded' } }));
        return;
      }

      if (this.faultConfig.mode === 'malformed_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{{invalid_json_payload');
        return;
      }

      let json: any = {};
      try {
        json = JSON.parse(bodyStr);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad request' }));
        return;
      }

      const method = json.method;
      const id = json.id ?? 1;

      if (method === 'eth_chainId') {
        let chainIdHex = '0xaa36a7'; // Sepolia
        if (this.faultConfig.mode === 'wrong_chain_id') {
          chainIdHex = '0x1'; // Mainnet (wrong!)
        } else if (this.faultConfig.chainId !== undefined) {
          chainIdHex = `0x${this.faultConfig.chainId.toString(16)}`;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: chainIdHex }));
        return;
      }

      if (method === 'eth_blockNumber') {
        let block = 1000000n;
        if (this.faultConfig.mode === 'stale_block') {
          block = 100n; // Far behind
        } else if (this.faultConfig.blockNumber !== undefined) {
          block = this.faultConfig.blockNumber;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: `0x${block.toString(16)}` }));
        return;
      }

      if (method === 'eth_getProof') {
        if (this.faultConfig.mode === 'unsupported_proof') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not supported' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { accountProof: [] } }));
        return;
      }

      // Default response for other calls
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x1' }));
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(this.port, '127.0.0.1', () => resolve());
    });
  }

  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
    }
  }
}

