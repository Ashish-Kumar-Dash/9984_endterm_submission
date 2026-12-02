/**
 * Chain Backend for Linkability Experiment (§PHASE 2A.2).
 * Supports --chain=mock (default; offline zero-latency) and --chain=anvil.
 */

export interface ChainBackendConfig {
  mode: 'mock' | 'anvil';
  anvilRpcUrl?: string;
  simulateRateLimitRate?: number; // e.g. 0.02 (2% 429s)
  simulateTimeoutRate?: number;   // e.g. 0.01 (1% timeouts)
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: any[];
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: any;
  error?: { code: number; message: string };
}

export class ChainBackend {
  private config: ChainBackendConfig;
  private currentBlock = 5_000_000;

  constructor(config: ChainBackendConfig = { mode: 'mock' }) {
    this.config = config;
  }

  async handleRpc(req: JsonRpcRequest): Promise<{ status: number; body: JsonRpcResponse }> {
    if (this.config.mode === 'anvil' && this.config.anvilRpcUrl) {
      try {
        const res = await fetch(this.config.anvilRpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(req),
        });
        const data = (await res.json()) as JsonRpcResponse;
        return { status: res.status, body: data };
      } catch (err: any) {
        return {
          status: 504,
          body: {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32000, message: `Anvil backend error: ${err.message}` },
          },
        };
      }
    }

    // Mock mode: deterministic offline simulation
    return { status: 200, body: this.mockHandle(req) };
  }

  private mockHandle(req: JsonRpcRequest): JsonRpcResponse {
    const { id, method } = req;
    switch (method) {
      case 'eth_blockNumber':
        return { jsonrpc: '2.0', id, result: `0x${(++this.currentBlock).toString(16)}` };
      case 'eth_getBalance':
        return { jsonrpc: '2.0', id, result: '0x1bc16d674ec80000' }; // 2.0 ETH
      case 'eth_getTransactionCount':
        return { jsonrpc: '2.0', id, result: '0x5' }; // nonce 5
      case 'eth_estimateGas':
        return { jsonrpc: '2.0', id, result: '0x5208' }; // 21,000 gas
      case 'eth_gasPrice':
        return { jsonrpc: '2.0', id, result: '0x3b9aca00' }; // 1 gwei
      case 'eth_sendRawTransaction':
        return {
          jsonrpc: '2.0',
          id,
          result: `0x${Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`,
        };
      default:
        return { jsonrpc: '2.0', id, result: '0x0' };
    }
  }
}

