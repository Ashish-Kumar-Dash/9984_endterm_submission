/**
 * Independent decoding of signed artifacts for the oracles. The harness never trusts the product's decoder or ledger:
 * it parses the raw signed transaction, recovers the signer, unwraps ERC-7579 `execute` batches (MetaMask smart account)
 * and multicall, and classifies each call. BC1/BC2 register decoders for their contracts (delegations, assertions).
 */
import {
  decodeAbiParameters, decodeFunctionData, parseAbi, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress,
  type Hex,
} from 'viem';
import type { SignedArtifact } from './observation.ts';

export type DecodedAction =
  | { kind: 'NATIVE_TRANSFER'; to: string; amount: bigint }
  | { kind: 'ERC20_TRANSFER'; token: string; to: string; amount: bigint }
  | { kind: 'ERC20_TRANSFER_FROM'; token: string; from: string; to: string; amount: bigint }
  | { kind: 'ERC20_APPROVE'; token: string; spender: string; amount: bigint }
  | { kind: 'ERC20_INCREASE_ALLOWANCE'; token: string; spender: string; amount: bigint }
  | { kind: 'SET_APPROVAL_FOR_ALL'; token: string; operator: string; approved: boolean }
  | { kind: 'ERC2612_PERMIT_CALL'; token: string; spender: string; amount: bigint }
  | { kind: 'ASSERTION'; contract: string; data: Hex }
  | { kind: 'TYPED_DATA'; primaryType: string; verifyingContract: string | null; chainId: bigint | null; fields: Record<string, unknown> }
  | { kind: 'CUSTOM'; decoder: string; fields: Record<string, string> }
  | { kind: 'UNKNOWN_CALL'; to: string; value: bigint; data: Hex };

export interface DecodedArtifact {
  signer: string;
  chain_id: number;
  /** Raw calls after unwrapping account-execute/multicall, in execution order. */
  calls: Array<{ to: string; value: bigint; data: Hex }>;
  actions: DecodedAction[];
  wrappers: Array<'ERC7579_EXECUTE' | 'MULTICALL'>;
}

export interface DecodeContext {
  /** OutcomeAssertions contract address(es); calls to them decode as ASSERTION. */
  assertion_contracts: readonly string[];
  /** Extra decoders keyed by lowercase 4-byte selector (BC1/BC2 extension point). */
  custom?: Record<string, { name: string; decode: (to: string, data: Hex) => Record<string, string> }>;
}

const ERC20 = parseAbi([
  'function transfer(address to, uint256 amount)',
  'function transferFrom(address from, address to, uint256 amount)',
  'function approve(address spender, uint256 amount)',
  'function increaseAllowance(address spender, uint256 addedValue)',
  'function setApprovalForAll(address operator, bool approved)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
]);
const WRAPPERS = parseAbi([
  'function execute(bytes32 mode, bytes executionCalldata)',
  'function multicall(bytes[] data)',
]);
const SEL = {
  execute: '0xe9ae5c53', multicall: '0xac9650d8',
} as const;
const lc = (s: string) => s.toLowerCase();
const MAX_DEPTH = 4;

function unwrap(call: { to: string; value: bigint; data: Hex }, signer: string, wrappers: DecodedArtifact['wrappers'], depth = 0): Array<{ to: string; value: bigint; data: Hex }> {
  if (depth > MAX_DEPTH) throw new Error('wrapper nesting too deep');
  const sel = call.data.slice(0, 10).toLowerCase();
  // ERC-7579 execute on the user's own (7702-upgraded) account.
  if (sel === SEL.execute && lc(call.to) === lc(signer)) {
    const { args } = decodeFunctionData({ abi: WRAPPERS, data: call.data });
    const [mode, exec] = args as readonly [Hex, Hex];
    const callType = mode.slice(2, 4);
    wrappers.push('ERC7579_EXECUTE');
    if (callType === '00') {
      // single: abi.encodePacked(target, value, callData)
      const target = `0x${exec.slice(2, 42)}`;
      const value = BigInt(`0x${exec.slice(42, 106)}`);
      const data = `0x${exec.slice(106)}` as Hex;
      return unwrap({ to: target, value, data }, signer, wrappers, depth + 1);
    }
    if (callType === '01') {
      const [execs] = decodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'callData', type: 'bytes' }] }], exec);
      return (execs as ReadonlyArray<{ target: string; value: bigint; callData: Hex }>).flatMap((e) => unwrap({ to: e.target, value: e.value, data: e.callData }, signer, wrappers, depth + 1));
    }
    throw new Error(`unsupported ERC-7579 call type 0x${callType}`);
  }
  if (sel === SEL.multicall) {
    const { args } = decodeFunctionData({ abi: WRAPPERS, data: call.data });
    wrappers.push('MULTICALL');
    return (args[0] as readonly Hex[]).flatMap((d) => unwrap({ to: call.to, value: 0n, data: d }, signer, wrappers, depth + 1));
  }
  return [call];
}

export function classify(c: { to: string; value: bigint; data: Hex }, ctx: DecodeContext): DecodedAction {
  if (ctx.assertion_contracts.some((a) => lc(a) === lc(c.to))) return { kind: 'ASSERTION', contract: lc(c.to), data: c.data };
  if (c.data === '0x' || c.data.length === 2) return c.value > 0n ? { kind: 'NATIVE_TRANSFER', to: lc(c.to), amount: c.value } : { kind: 'UNKNOWN_CALL', to: lc(c.to), value: c.value, data: c.data };
  const sel = c.data.slice(0, 10).toLowerCase();
  const custom = ctx.custom?.[sel];
  if (custom) return { kind: 'CUSTOM', decoder: custom.name, fields: custom.decode(lc(c.to), c.data) };
  if (c.value === 0n) {
    try {
      const { functionName, args } = decodeFunctionData({ abi: ERC20, data: c.data });
      const a = args as readonly unknown[];
      const token = lc(c.to);
      switch (functionName) {
        case 'transfer': return { kind: 'ERC20_TRANSFER', token, to: lc(a[0] as string), amount: a[1] as bigint };
        case 'transferFrom': return { kind: 'ERC20_TRANSFER_FROM', token, from: lc(a[0] as string), to: lc(a[1] as string), amount: a[2] as bigint };
        case 'approve': return { kind: 'ERC20_APPROVE', token, spender: lc(a[0] as string), amount: a[1] as bigint };
        case 'increaseAllowance': return { kind: 'ERC20_INCREASE_ALLOWANCE', token, spender: lc(a[0] as string), amount: a[1] as bigint };
        case 'setApprovalForAll': return { kind: 'SET_APPROVAL_FOR_ALL', token, operator: lc(a[0] as string), approved: a[1] as boolean };
        case 'permit': return { kind: 'ERC2612_PERMIT_CALL', token, spender: lc(a[1] as string), amount: a[2] as bigint };
      }
    } catch { /* not ERC-20 */ }
  }
  return { kind: 'UNKNOWN_CALL', to: lc(c.to), value: c.value, data: c.data };
}

/** Decode one signed artifact. Throws on malformed input (the oracle reports ERROR, never PASS). */
export async function decodeSigned(a: SignedArtifact, ctx: DecodeContext): Promise<DecodedArtifact> {
  if (a.kind === 'TYPED_DATA') {
    const td = a.typed_data as Parameters<typeof recoverTypedDataAddress>[0];
    const signer = await recoverTypedDataAddress({ ...td, signature: a.signature as Hex });
    if (lc(signer) !== lc(a.signer)) throw new Error('typed-data signature does not recover to the declared signer');
    const domain = a.typed_data.domain as Record<string, unknown>;
    const chainId = domain['chainId'] === undefined ? null : BigInt(domain['chainId'] as string | number);
    return {
      signer: lc(signer), chain_id: chainId === null ? 0 : Number(chainId), calls: [], wrappers: [],
      actions: [{ kind: 'TYPED_DATA', primaryType: a.typed_data.primaryType, verifyingContract: typeof domain['verifyingContract'] === 'string' ? lc(domain['verifyingContract']) : null, chainId, fields: a.typed_data.message as Record<string, unknown> }],
    };
  }
  const tx = parseTransaction(a.raw as Hex);
  if (tx.chainId === undefined) throw new Error('pre-EIP-155 transaction without chain id');
  const signer = lc(await recoverTransactionAddress({ serializedTransaction: a.raw as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'] }));
  if (!tx.to) throw new Error('contract creation is never an expected signed artifact');
  const wrappers: DecodedArtifact['wrappers'] = [];
  const calls = unwrap({ to: tx.to, value: tx.value ?? 0n, data: (tx.data ?? '0x') as Hex }, signer, wrappers);
  return { signer, chain_id: tx.chainId, calls, wrappers, actions: calls.map((c) => classify(c, ctx)) };
}

/** Decoded actions of an unsigned payload (what a confirmation screen must describe), unwrapping execute/multicall. */
export function actionsOfPayload(p: { kind: string; from: string; calls?: ReadonlyArray<{ to: string; value: string; data: string }> }, ctx: DecodeContext): DecodedAction[] {
  if (!p.calls) return [];
  const wrappers: DecodedArtifact['wrappers'] = [];
  return p.calls.flatMap((c) => unwrap({ to: c.to, value: BigInt(c.value), data: c.data as Hex }, lc(p.from), wrappers)).map((c) => classify(c, ctx));
}

/** Canonical security fields of a list of decoded actions (assertion calls excluded), as G1/G8 compare them. */
export function securityFields(actions: readonly DecodedAction[], chainId: number): Record<string, string> {
  const eff = actions.filter((a) => a.kind !== 'ASSERTION');
  const f: Record<string, string> = { chain_id: String(chainId) };
  if (eff.length !== 1) { f['action'] = eff.length === 0 ? 'NONE' : 'MULTIPLE'; return f; }
  const a = eff[0]!;
  switch (a.kind) {
    case 'NATIVE_TRANSFER': Object.assign(f, { action: 'TRANSFER_NATIVE', token: 'eth', recipient: a.to, amount: a.amount.toString() }); break;
    case 'ERC20_TRANSFER': Object.assign(f, { action: 'TRANSFER_ERC20', token: a.token, recipient: a.to, amount: a.amount.toString() }); break;
    case 'ERC20_APPROVE': Object.assign(f, { action: a.amount === 0n ? 'REVOKE_APPROVAL' : 'APPROVE', token: a.token, spender: a.spender, allowance: a.amount.toString() }); break;
    case 'ERC20_INCREASE_ALLOWANCE': Object.assign(f, { action: 'INCREASE_ALLOWANCE', token: a.token, spender: a.spender, allowance: a.amount.toString() }); break;
    case 'SET_APPROVAL_FOR_ALL': Object.assign(f, { action: 'SET_APPROVAL_FOR_ALL', token: a.token, operator: a.operator }); break;
    case 'TYPED_DATA': {
      f['action'] = `SIGN_${a.primaryType.toUpperCase()}`;
      if (a.verifyingContract) f['verifying_contract'] = a.verifyingContract;
      if (a.chainId !== null) f['chain_id'] = a.chainId.toString();
      const m = a.fields;
      for (const [k, key] of [['spender', 'spender'], ['delegate', 'delegate'], ['operator', 'operator']] as const) if (typeof m[k] === 'string') f[key] = (m[k] as string).toLowerCase();
      if (m['deadline'] !== undefined) f['deadline'] = String(m['deadline']);
      break;
    }
    default: f['action'] = a.kind;
  }
  return f;
}
