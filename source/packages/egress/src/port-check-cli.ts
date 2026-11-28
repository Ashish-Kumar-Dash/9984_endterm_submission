/**
 * pnpm ports:check [url ...]
 *
 * Probes each internal port the way a web page or another program on this machine would: a plain eth_chainId with no
 * secret. Exit code 1 if any port answers, because then the checking listener can be bypassed through it.
 * With no arguments it probes the local Anvil default, http://127.0.0.1:8545.
 */
import { probeInternalPort } from './internal-port.ts';

const urls = process.argv.slice(2);
if (urls.length === 0) urls.push('http://127.0.0.1:8545');

let open = 0;
for (const url of urls) {
  const state = await probeInternalPort(url);
  if (state === 'open') open++;
  const note = { open: 'answers without the internal secret: the listener can be bypassed here', closed: 'refused', unreachable: 'nothing listening' }[state];
  console.log(`${state.padEnd(11)} ${url}  ${note}`);
}
process.exitCode = open > 0 ? 1 : 0;
