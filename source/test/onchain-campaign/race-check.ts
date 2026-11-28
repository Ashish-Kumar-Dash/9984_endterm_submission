/**
 * node test/onchain-campaign/race-check.ts [runs=300]
 * Reproduces the approval campaign's seed race: after `eth_sendTransaction`, is the transaction already in a block
 * when `eth_blockNumber` answers? The campaign used that block number as the start of the judge's window, so a seed
 * approve mined one block later was judged as the product's own transaction. Starts its own Anvil on port 18955.
 * Prints how often the transaction was not yet mined, without and with waiting for the receipt first.
 */
import { spawn } from 'node:child_process';
import { createPublicClient, http, type Hex } from 'viem';

const PORT = 18955;
const URL = `http://127.0.0.1:${PORT}`;
const FROM = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const TO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const runs = Number(process.argv[2] ?? 300);

const anvil = spawn('anvil', ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
  const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result: T };
  return j.result;
};
const pub = createPublicClient({ transport: http(URL) });
try {
  for (let i = 0; ; i++) { try { await rpc('eth_chainId'); break; } catch { if (i > 100) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 100)); } }
  for (const wait of [false, true]) {
    let late = 0;
    for (let i = 0; i < runs; i++) {
      const hash = await rpc<Hex>('eth_sendTransaction', [{ from: FROM, to: TO, value: '0x1' }]);
      if (wait) await pub.waitForTransactionReceipt({ hash, pollingInterval: 20 });
      const head = BigInt(await rpc<string>('eth_blockNumber'));
      const rcpt = await pub.waitForTransactionReceipt({ hash, pollingInterval: 20 });
      if (rcpt.blockNumber > head) late++;
    }
    console.log(`${wait ? 'with' : 'without'} waiting for the receipt: ${late}/${runs} transactions mined after eth_blockNumber answered`);
  }
} finally {
  anvil.kill();
}
