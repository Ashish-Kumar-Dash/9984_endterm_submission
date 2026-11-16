/**
 * Pre-sign simulation for [9]: runs the exact payload on the node with `eth_simulateV1` (no fork, no signature) and
 * turns what happened into the inputs K2 and K3 check.
 *
 * - Balance changes come from Transfer logs. `traceTransfers` makes the node log every ETH movement as a Transfer from
 *   a marker address (Anvil: 0xeeee…eeee, geth after EIP-7708: 0xffff…fffe), so ETH and ERC-20 read the same way.
 * - `before` is read at `latest`, `after = before + delta`.
 * - A batch is simulated as the smart account runs it: the account calls itself with ERC-7579 `execute`, so the
 *   transient storage `assertPre` writes is still there for `assertPost`.
 * - `validation: false` simulates with no gas price, so a balance change is the value moved, never gas.
 *
 * Returns null when the node cannot simulate (no `eth_simulateV1`, an RPC error, an answer that does not add up). The
 * caller then verifies without a simulation, as before. A simulated revert is a result, not a failure to simulate.
 */
import type { UnsignedPayload } from '@acl/interfaces';
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, parseAbiParameters, toEventSelector, toHex, type Address, type Hex } from 'viem';

export interface Simulation {
  reverted: boolean;
  state_diff: Array<{ account: Address; asset: Address | 'ETH'; before: string; after: string; delta: string }>;
  events: Array<{ address: Address; name: string; args: Record<string, string> }>;
}

type Request = (args: { method: string; params?: unknown[] }) => Promise<unknown>;
interface Log { address: string; topics: string[]; data: string }

const ETH_MARKERS = new Set(['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0xfffffffffffffffffffffffffffffffffffffffe']);
const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const EVENT_NAMES = new Map<string, string>([
  [TRANSFER, 'Transfer'],
  [toEventSelector('Approval(address,address,uint256)'), 'Approval'],
  [toEventSelector('ApprovalForAll(address,address,bool)'), 'ApprovalForAll'],
  [toEventSelector('OwnershipTransferred(address,address)'), 'OwnershipTransferred'],
  [toEventSelector('Upgraded(address)'), 'Upgraded'],
  [toEventSelector('RoleGranted(bytes32,address,address)'), 'RoleGranted'],
  [toEventSelector('RoleAdminChanged(bytes32,bytes32,bytes32)'), 'RoleAdminChanged'],
  [toEventSelector('Paused(address)'), 'Paused'],
]);
const BATCH_MODE = `0x01${'00'.repeat(31)}` as Hex;
const EXECUTE = parseAbi(['function execute(bytes32 mode, bytes executionCalldata)']);
const BALANCE_OF = parseAbi(['function balanceOf(address) view returns (uint256)']);

const topicAddress = (t: string) => getAddress(`0x${t.slice(-40)}`);

/** The one call the node runs for this payload. */
function callFor(payload: Exclude<UnsignedPayload, { kind: 'TYPED_DATA' }>) {
  if (payload.kind === 'TX') {
    const c = payload.calls[0]!;
    return { from: payload.from, to: c.to, value: toHex(BigInt(c.value)), data: c.data };
  }
  const executions = payload.calls.map((c) => ({ target: c.to as Address, value: BigInt(c.value), callData: c.data as Hex }));
  const data = encodeFunctionData({ abi: EXECUTE, functionName: 'execute', args: [BATCH_MODE, encodeAbiParameters(parseAbiParameters('(address target, uint256 value, bytes callData)[]'), [executions])] });
  return { from: payload.from, to: payload.from, value: '0x0', data };
}

async function balanceOf(request: Request, account: Address, asset: Address | 'ETH'): Promise<bigint> {
  if (asset === 'ETH') return BigInt((await request({ method: 'eth_getBalance', params: [account, 'latest'] })) as string);
  const data = encodeFunctionData({ abi: BALANCE_OF, functionName: 'balanceOf', args: [account] });
  return BigInt((await request({ method: 'eth_call', params: [{ to: asset, data }, 'latest'] })) as string);
}

export async function simulatePayload(request: Request, payload: UnsignedPayload): Promise<Simulation | null> {
  if (payload.kind === 'TYPED_DATA') return null;
  try {
    const blocks = (await request({
      method: 'eth_simulateV1',
      params: [{ blockStateCalls: [{ calls: [callFor(payload)] }], traceTransfers: true, validation: false }, 'latest'],
    })) as Array<{ calls?: Array<{ status?: string; logs?: Log[] }> }> | null;
    const call = blocks?.[0]?.calls?.[0];
    if (!call || typeof call.status !== 'string') return null;
    if (call.status !== '0x1') return { reverted: true, state_diff: [], events: [] };

    const deltas = new Map<string, { account: Address; asset: Address | 'ETH'; delta: bigint }>();
    const move = (account: Address, asset: Address | 'ETH', by: bigint) => {
      const key = `${account}|${asset}`;
      const d = deltas.get(key) ?? { account, asset, delta: 0n };
      d.delta += by;
      deltas.set(key, d);
    };
    const events: Simulation['events'] = [];
    for (const log of call.logs ?? []) {
      const topic = log.topics[0]?.toLowerCase() ?? '';
      const isEth = ETH_MARKERS.has(log.address.toLowerCase());
      // An ERC-20 Transfer has from and to as topics and the value as data; ERC-721's tokenId is a fourth topic.
      if (topic === TRANSFER && log.topics.length === 3) {
        const [from, to, value] = [topicAddress(log.topics[1]!), topicAddress(log.topics[2]!), BigInt(log.data)];
        const asset = isEth ? 'ETH' : getAddress(log.address);
        move(from, asset, -value);
        move(to, asset, value);
        if (isEth) continue; // the node's own marker, not an event a contract emitted
        events.push({ address: getAddress(log.address), name: 'Transfer', args: { from, to, value: value.toString() } });
      } else if (!isEth) {
        events.push({ address: getAddress(log.address), name: EVENT_NAMES.get(topic) ?? 'Unknown', args: {} });
      }
    }

    const moved = [...deltas.values()].filter((d) => d.delta !== 0n);
    const befores = await Promise.all(moved.map((d) => balanceOf(request, d.account, d.asset)));
    const state_diff: Simulation['state_diff'] = [];
    for (const [i, d] of moved.entries()) {
      const after = befores[i]! + d.delta;
      if (after < 0n) return null; // the chain moved since the simulation, or the answer is wrong
      state_diff.push({ account: d.account, asset: d.asset, before: befores[i]!.toString(), after: after.toString(), delta: d.delta.toString() });
    }
    return { reverted: false, state_diff, events };
  } catch {
    return null;
  }
}
