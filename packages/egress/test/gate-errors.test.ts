import { afterEach, describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { gateRefusalBody, INVALID_PARAMS_CODE, rawTxDecodeFailureBody, RpcBackendManager, TX_REJECTED_CODE } from '../src/index.ts';
import type { RpcBackendManagerOptions } from '../src/rpcBackendManager.ts';

/**
 * What the gateway answers for a raw transaction its `rawTxValidator` refuses, or that does not decode. `error` is a
 * JSON-RPC error object: it was a bare string, so a wallet could not read the reason (MetaMask showed a generic
 * "Internal JSON-RPC error"). The listener (`index.ts`) is covered over HTTP in `packages/ui/test/ports.test.ts`; this
 * is `RpcBackendManager.dispatch`, the other place the hook runs.
 */

describe('gate refusal bodies', () => {
  it('are JSON-RPC error objects with a code and the reason in the message', () => {
    expect(JSON.parse(gateRefusalBody(4, 'SENDER_MISMATCH: x'))).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: { code: TX_REJECTED_CODE, message: 'TOCTOU_GATE_REJECTED: SENDER_MISMATCH: x' },
    });
    expect(JSON.parse(gateRefusalBody(undefined, undefined)).error.message).toBe('TOCTOU_GATE_REJECTED: Transaction mismatch with approval');
    expect(JSON.parse(rawTxDecodeFailureBody(null, 'bad rlp'))).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: INVALID_PARAMS_CODE, message: 'RAW_TX_DECODE_FAILED: bad rlp' },
    });
  });
});

const managers: RpcBackendManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
});

async function manager(rawTxValidator: NonNullable<RpcBackendManagerOptions['rawTxValidator']>) {
  const sent: string[] = [];
  const m = new RpcBackendManager(
    {
      tierOrder: [2],
      tier2PublicRpc: { endpoints: ['https://gate-a.example', 'https://gate-b.example'], timeoutMs: 1000, crossCheck: false },
      jitter: { enabled: false },
      decoy: { enabled: false },
    },
    { rawTxValidator }
  );
  (m as any).centralEgress.dispatch = async (_url: string, o: { body?: string }) => {
    const r = JSON.parse(o.body ?? '{}');
    sent.push(r.method);
    const result = r.method === 'eth_chainId' ? '0xaa36a7' : r.method === 'eth_blockNumber' ? '0x64' : `0x${'ab'.repeat(32)}`;
    return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: r.id, result }), headers: {} };
  };
  managers.push(m);
  await m.start();
  sent.length = 0;
  return { m, sent };
}

const signed = () =>
  privateKeyToAccount(`0x${'33'.repeat(32)}`).signTransaction({
    chainId: 11155111,
    to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    value: 1n,
    nonce: 0,
    gas: 21_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  });

const sendRaw = (m: RpcBackendManager, raw: string) =>
  m.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'eth_sendRawTransaction', params: [raw] }));

describe('RpcBackendManager.dispatch with a rawTxValidator', () => {
  it('a refused transaction gets a JSON-RPC error object, and no node sees it', async () => {
    const { m, sent } = await manager(() => ({ valid: false, reason: 'NOT_APPROVED: nothing you approved matches' }));

    const r = await sendRaw(m, await signed());

    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: { code: TX_REJECTED_CODE, message: 'TOCTOU_GATE_REJECTED: NOT_APPROVED: nothing you approved matches' },
    });
    expect(sent).not.toContain('eth_sendRawTransaction');
  });

  it('bytes that do not decode get a JSON-RPC error object, and no node sees them', async () => {
    const { m, sent } = await manager(() => ({ valid: true }));

    const r = await sendRaw(m, '0x02f8');

    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).error).toMatchObject({ code: INVALID_PARAMS_CODE, message: expect.stringMatching(/^RAW_TX_DECODE_FAILED/) });
    expect(sent).not.toContain('eth_sendRawTransaction');
  });

  it('a transaction the validator accepts is broadcast', async () => {
    const { m, sent } = await manager(() => ({ valid: true }));

    const r = await sendRaw(m, await signed());

    expect(r.status).toBe(200);
    expect(sent).toContain('eth_sendRawTransaction');
  });
});
