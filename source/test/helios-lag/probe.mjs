// Polls Helios RPC endpoints and a public Sepolia node, printing each Helios head's lag in blocks.
// Usage: node probe.mjs <seconds> <intervalSeconds> <label>=<url> [<label>=<url> ...]
// Helios answers eth_blockNumber with "out of sync: N seconds behind" when its head is more than 60 s old.
const [seconds, every, ...targets] = process.argv.slice(2);
const REF = process.env.PROBE_REF_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const rpc = async (url) => {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = await r.json();
    return j.error ? `ERR ${j.error.message}` : Number(j.result);
  } catch (e) {
    return `ERR ${e.message}`;
  }
};
const start = Date.now();
console.log('t_s,label,helios,public,lag_blocks');
while (Date.now() - start < Number(seconds) * 1000) {
  const t = Math.round((Date.now() - start) / 1000);
  const [ref, ...heads] = await Promise.all([rpc(REF), ...targets.map((x) => rpc(x.slice(x.indexOf('=') + 1)))]);
  targets.forEach((x, i) => {
    const h = heads[i];
    const lag = typeof h === 'number' && typeof ref === 'number' ? ref - h : '';
    console.log(`${t},${x.slice(0, x.indexOf('='))},"${h}",${ref},${lag}`);
  });
  await new Promise((r) => setTimeout(r, Number(every) * 1000));
}
