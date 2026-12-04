/**
 * [9] for session permissions (docs/session-permissions.md). Three payloads, each checked against what code resolved:
 *
 *   GRANT    TYPED_DATA (an ERC-7710 delegation) or PERMISSION_REQUEST (ERC-7715): exactly the approved scope
 *   REVOKE   TX `disableDelegation(stored delegation)` from the user
 *   REDEEM   TX `redeemDelegations([stored delegation], [single], [transfer])` from the session key
 *
 * K1 decodes each twice: decoder A is the builder's own (rebuild and compare, then `scopeFromDelegation`), decoder B is
 * written here with ethers against its own table of enforcer addresses, so one bug cannot make both agree on a wrong
 * value. The decoded fields are the confirmation screen's (G8: what you see is what you sign).
 */
import { AbiCoder, Interface, dataLength, dataSlice, getAddress as ethersGetAddress, toBigInt } from 'ethers';
import { getAddress, isAddressEqual, keccak256, toBytes, type Address, type Hex } from 'viem';
import { SimulatedBundle, canonicalJson, type DecodedField, type UnsignedPayload } from '@acl/interfaces';
import {
  DELEGATION_FRAMEWORK, buildDisableCall, buildRedeemCall, delegationTypedData, permissionRequest, scopeFromDelegation, scopeWithin, transferExecution,
  unsignedDelegation, type Delegation, type PermissionScope,
} from '@acl/builder';
import { verifyK1TypedDataDigest, checkK2StateDiff, checkK3EventInvariants } from './verifier.ts';

export type PermissionCheck =
  /** `justification` is required for an ERC-7715 request: it is part of what MetaMask shows. */
  | { kind: 'GRANT'; expected: PermissionScope; salt: bigint; justification?: string }
  | { kind: 'REVOKE'; delegation: Delegation; scope: PermissionScope }
  | { kind: 'REDEEM'; delegation: Delegation; scope: PermissionScope; transfer: { to: Address; amount: bigint } };

export interface VerifyPermissionInput {
  requestId: string;
  payload: UnsignedPayload;
  check: PermissionCheck;
  configuredChainId: number;
  /** Pre-sign simulation of a TX (revoke, redeem). Absent: no state diff to compare (K2 on the decoded call only). */
  simulation?: { reverted: boolean; state_diff: SimulatedBundle['state_diff']; events?: SimulatedBundle['events'] };
}

// ─── decoder B ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** The verifier's own copy of the v1.3.0 addresses (checked for code on Sepolia, 2026-11-17). Not imported on purpose. */
const B_ENFORCERS: Record<string, string> = {
  '0x474e3ae7e169e940607cc624da8a15eb120139ab': 'erc20Period',
  '0x9bc0faf4aca5ae429f4c06aeeac517520cb16bd9': 'nativePeriod',
  '0x1046bb45c8d673d4ea75321280db34899413c069': 'timestamp',
  '0xc2b0d624c1c4319760c96503ba27c347f3260f55': 'allowedCalldata',
  '0x7f20f61b1f09b08d970938f6fa563634d65c4eeb': 'allowedTargets',
  '0x99f2e9bf15ce5ec84685604836f71ab835dbbded': 'exactCalldata',
};
const B_DELEGATION_MANAGER = '0xdb9b1e94b5b69df7e401ddbede43491141047db3';
const B_DELEGATION_TUPLE = 'tuple(address delegate,address delegator,bytes32 authority,tuple(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)';
const B_IFACE = new Interface([
  `function disableDelegation(${B_DELEGATION_TUPLE} _delegation)`,
  'function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)',
  'function transfer(address to, uint256 amount)',
]);

interface BScope { token: string; amount: bigint; period: bigint; start: bigint; expiry: bigint; recipient: string | null }

/** Reads the caveats as the enforcers' `getTermsInfo` do. Null for anything it does not recognise. */
function bDecodeCaveats(caveats: ReadonlyArray<{ enforcer: string; terms: string }>): BScope | null {
  const out: Partial<BScope> = { recipient: null };
  let calldataForbidden = false;
  for (const c of caveats) {
    const kind = B_ENFORCERS[c.enforcer.toLowerCase()];
    const t = c.terms;
    const len = (t.length - 2) / 2;
    if (kind === 'erc20Period' && len === 116) {
      out.token = ethersGetAddress(dataSlice(t, 0, 20)).toLowerCase();
      out.amount = toBigInt(dataSlice(t, 20, 52)); out.period = toBigInt(dataSlice(t, 52, 84)); out.start = toBigInt(dataSlice(t, 84, 116));
    } else if (kind === 'nativePeriod' && len === 96) {
      out.token = 'ETH';
      out.amount = toBigInt(dataSlice(t, 0, 32)); out.period = toBigInt(dataSlice(t, 32, 64)); out.start = toBigInt(dataSlice(t, 64, 96));
    } else if (kind === 'timestamp' && len === 32) {
      if (toBigInt(dataSlice(t, 0, 16)) !== 0n) return null;
      out.expiry = toBigInt(dataSlice(t, 16, 32));
    } else if (kind === 'allowedCalldata' && len === 64 && toBigInt(dataSlice(t, 0, 32)) === 4n) {
      out.recipient = ethersGetAddress(dataSlice(t, 44, 64)).toLowerCase();
    } else if (kind === 'allowedTargets' && len === 20) {
      out.recipient = ethersGetAddress(t).toLowerCase();
    } else if (kind === 'exactCalldata' && len === 0) {
      calldataForbidden = true;
    } else {
      return null;
    }
  }
  if (out.token === undefined || out.expiry === undefined) return null;
  if (out.token === 'ETH' && !calldataForbidden) return null;
  return out as BScope;
}

const bMatches = (b: BScope | null, s: PermissionScope) =>
  b !== null && b.token === (s.token === 'ETH' ? 'ETH' : s.token.toLowerCase()) && b.amount === s.period_amount && b.period === BigInt(s.period_seconds) &&
  b.start === BigInt(s.start) && b.expiry === BigInt(s.expiry) && b.recipient === (s.recipient?.toLowerCase() ?? null);

type BDelegation = { delegate: string; delegator: string; authority: string; caveats: Array<{ enforcer: string; terms: string; args: string }>; salt: bigint; signature: string };
const bFromTuple = (d: unknown): BDelegation => {
  const x = d as { delegate: string; delegator: string; authority: string; caveats: Array<{ enforcer: string; terms: string; args: string }>; salt: bigint; signature: string };
  return { delegate: x.delegate, delegator: x.delegator, authority: x.authority, salt: x.salt, signature: x.signature, caveats: x.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args })) };
};
const bSameDelegation = (a: BDelegation, d: Delegation) =>
  a.delegate.toLowerCase() === d.delegate.toLowerCase() && a.delegator.toLowerCase() === d.delegator.toLowerCase() && a.authority.toLowerCase() === d.authority.toLowerCase() &&
  a.salt === d.salt && a.signature.toLowerCase() === d.signature.toLowerCase() && a.caveats.length === d.caveats.length &&
  a.caveats.every((c, i) => c.enforcer.toLowerCase() === d.caveats[i]!.enforcer.toLowerCase() && c.terms.toLowerCase() === d.caveats[i]!.terms.toLowerCase() && c.args.toLowerCase() === d.caveats[i]!.args.toLowerCase());

// ─── the checks ──────────────────────────────────────────────────────────────────────────────────────────────────────
const safe = (f: () => boolean) => { try { return f(); } catch { return false; } };
const same = (a: unknown, b: unknown) => safe(() => canonicalJson(a) === canonicalJson(b));

function k1Grant(p: UnsignedPayload, c: Extract<PermissionCheck, { kind: 'GRANT' }>, chainId: number): boolean {
  const s = c.expected;
  if (p.chain_id !== chainId || s.chain_id !== chainId || !isAddressEqual(p.from as Address, s.delegator)) return false;
  if (p.kind === 'TYPED_DATA') {
    const td = p.typed_data;
    // A: our builder makes byte-for-byte this typed data, and it decodes back to exactly the scope.
    const a = same(td, delegationTypedData(unsignedDelegation(s, c.salt), chainId));
    const msg = td.message as { delegate?: string; delegator?: string; authority?: string; caveats?: Array<{ enforcer: string; terms: string }>; salt?: string };
    const decodedA = safe(() => {
      const d: Delegation = { delegate: getAddress(msg.delegate!), delegator: getAddress(msg.delegator!), authority: msg.authority as Hex, salt: BigInt(msg.salt!), signature: '0x', caveats: msg.caveats!.map((x) => ({ enforcer: getAddress(x.enforcer), terms: x.terms as Hex, args: '0x' })) };
      const got = scopeFromDelegation(d, chainId);
      return got.extra_restrictions.length === 0 && same({ ...got, extra_restrictions: undefined, period_amount: got.period_amount.toString() }, { ...s, period_amount: s.period_amount.toString() });
    });
    // B: the domain and the caveats read independently.
    const dom = td.domain as { verifyingContract?: string; chainId?: unknown; name?: unknown };
    const b = safe(() => String(dom.verifyingContract).toLowerCase() === B_DELEGATION_MANAGER && Number(dom.chainId) === chainId && dom.name === 'DelegationManager' &&
      String(msg.delegate).toLowerCase() === s.delegate.toLowerCase() && bMatches(bDecodeCaveats(msg.caveats ?? []), s));
    return a && decodedA && b && verifyK1TypedDataDigest(td).k1Pass;
  }
  if (p.kind === 'PERMISSION_REQUEST') {
    if (c.justification === undefined) return false;
    // A: the builder's request for this scope, exactly. The recipient travels beside it (ERC-7715 cannot carry it).
    const a = same(p.request, permissionRequest(s, c.justification).params[0]) && (p.recipient?.toLowerCase() ?? null) === (s.recipient?.toLowerCase() ?? null);
    // B: the request's fields read one by one.
    const r = p.request;
    const data = r.permission.data as Record<string, unknown>;
    const b = safe(() => toBigInt(String(data.periodAmount)) === s.period_amount && Number(data.periodDuration) === s.period_seconds && Number(data.startTime) === s.start &&
      r.rules[0]!.data.timestamp === s.expiry && r.to.toLowerCase() === s.delegate.toLowerCase() && toBigInt(r.chainId) === BigInt(chainId) &&
      (s.token === 'ETH' ? r.permission.type === 'native-token-periodic' && !('tokenAddress' in data) : r.permission.type === 'erc20-token-periodic' && String(data.tokenAddress).toLowerCase() === s.token.toLowerCase()));
    return a && b;
  }
  return false;
}

function k1Revoke(p: UnsignedPayload, c: Extract<PermissionCheck, { kind: 'REVOKE' }>, chainId: number): boolean {
  if (p.kind !== 'TX' || p.chain_id !== chainId) return false;
  const call = p.calls[0]!;
  const want = buildDisableCall(c.delegation);
  const a = isAddressEqual(p.from as Address, c.delegation.delegator) && isAddressEqual(call.to as Address, want.to) && call.value === '0' && call.data.toLowerCase() === want.data.toLowerCase();
  const b = safe(() => {
    const parsed = B_IFACE.parseTransaction({ data: call.data });
    return parsed?.name === 'disableDelegation' && call.to.toLowerCase() === B_DELEGATION_MANAGER && bSameDelegation(bFromTuple(parsed.args[0]), c.delegation);
  });
  return a && b;
}

function k1Redeem(p: UnsignedPayload, c: Extract<PermissionCheck, { kind: 'REDEEM' }>, chainId: number): boolean {
  if (p.kind !== 'TX' || p.chain_id !== chainId) return false;
  const call = p.calls[0]!;
  const { to, amount } = c.transfer;
  const want = buildRedeemCall(c.delegation, transferExecution(c.scope, to, amount));
  const a = isAddressEqual(p.from as Address, c.scope.delegate) && isAddressEqual(call.to as Address, want.to) && call.value === '0' && call.data.toLowerCase() === want.data.toLowerCase() &&
    safe(() => scopeWithin(scopeFromDelegation(c.delegation, chainId), c.scope, { allowOffchainRecipient: true }).ok);
  const b = safe(() => {
    const parsed = B_IFACE.parseTransaction({ data: call.data });
    if (parsed?.name !== 'redeemDelegations' || call.to.toLowerCase() !== B_DELEGATION_MANAGER) return false;
    const [contexts, modes, execs] = parsed.args as unknown as [string[], string[], string[]];
    if (contexts.length !== 1 || modes.length !== 1 || execs.length !== 1 || toBigInt(modes[0]!) !== 0n) return false;
    const [chain] = AbiCoder.defaultAbiCoder().decode([`${B_DELEGATION_TUPLE}[]`], contexts[0]!) as unknown as [unknown[]];
    if (chain.length !== 1 || !bSameDelegation(bFromTuple(chain[0]), c.delegation)) return false;
    const exec = execs[0]!;
    const target = ethersGetAddress(dataSlice(exec, 0, 20)).toLowerCase();
    const value = toBigInt(dataSlice(exec, 20, 52));
    const inner = dataSlice(exec, 52);
    if (c.scope.token === 'ETH') return target === to.toLowerCase() && value === amount && inner === '0x';
    // parseTransaction ignores bytes after the two words, so the length is checked too: a selector and two words.
    if (dataLength(inner) !== 4 + 32 + 32) return false;
    const t = B_IFACE.parseTransaction({ data: inner });
    return target === c.scope.token.toLowerCase() && value === 0n && t?.name === 'transfer' && String(t.args[0]).toLowerCase() === to.toLowerCase() && toBigInt(t.args[1]) === amount;
  });
  return a && b;
}

function decodedFor(c: PermissionCheck, chainId: number): DecodedField[] {
  const s = c.kind === 'GRANT' ? c.expected : c.scope;
  const tokenCanonical = s.token === 'ETH' ? 'ETH' : s.token.toLowerCase();
  const f = (key: DecodedField['key'], canonical: string, display = canonical): DecodedField => ({ key, canonical, display });
  const fields: DecodedField[] = [f('chain_id', String(chainId), `Chain ID: ${chainId}`)];
  if (c.kind === 'REDEEM') {
    fields.push(
      f('action', s.token === 'ETH' ? 'transfer_native' : 'transfer_erc20'),
      f('token', tokenCanonical), f('recipient', c.transfer.to.toLowerCase()), f('amount', c.transfer.amount.toString()), f('delegate', s.delegate.toLowerCase()),
    );
    return fields;
  }
  fields.push(
    f('action', c.kind === 'GRANT' ? 'grant_permission' : 'revoke_permission'),
    f('delegate', s.delegate.toLowerCase()), f('token', tokenCanonical), f('period_cap', s.period_amount.toString()),
    f('period', String(s.period_seconds)), f('expiry', String(s.expiry)),
  );
  if (s.recipient) fields.push(f('recipient', s.recipient.toLowerCase()));
  if (c.kind === 'GRANT') fields.push(f('verifying_contract', DELEGATION_FRAMEWORK.contracts.DelegationManager.toLowerCase()));
  return fields;
}

export async function verifyPermission(input: VerifyPermissionInput): Promise<SimulatedBundle> {
  const { payload: p, check: c, configuredChainId: chainId } = input;
  const k1 = c.kind === 'GRANT' ? k1Grant(p, c, chainId) : c.kind === 'REVOKE' ? k1Revoke(p, c, chainId) : k1Redeem(p, c, chainId);
  const sim = input.simulation;
  type Diff = Parameters<typeof checkK2StateDiff>[0];
  type Events = Parameters<typeof checkK3EventInvariants>[0];
  const diff = (sim?.state_diff ?? []) as Diff;
  const scope = c.kind === 'GRANT' ? c.expected : c.scope;
  // K2: a grant is a signature and moves nothing; a revoke may only cost gas; a redemption moves at most its amount of
  // the user's token (the session key pays the gas).
  const k2: 'PASS' | 'FAIL' | 'SKIPPED' = !sim
    ? 'SKIPPED'
    : sim.reverted ? 'FAIL'
      : c.kind === 'REDEEM' ? checkK2StateDiff(diff, scope.delegator, scope.token === 'ETH' ? 'ETH' : scope.token, c.transfer.amount)
        : c.kind === 'REVOKE' ? checkK2StateDiff(diff.filter((d) => d.asset !== 'ETH'), scope.delegator, 'ETH', 0n)
          : 'PASS';
  const k3: 'PASS' | 'FAIL' | 'SKIPPED' = !sim
    ? 'SKIPPED'
    : checkK3EventInvariants((sim.events ?? []) as Events, c.kind === 'REDEEM' ? (scope.token === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20') : undefined);
  const checks = { K1: k1 ? 'PASS' as const : 'FAIL' as const, K2: k2, K3: k3, K4: 'SKIPPED' as const };
  const k23Valid = (k2 === 'PASS' && k3 === 'PASS') || (k2 === 'SKIPPED' && k3 === 'SKIPPED');
  return SimulatedBundle.parse({
    version: 'I5.v2',
    request_id: input.requestId,
    payload: p,
    decoded: decodedFor(c, chainId),
    untrusted_strings: [],
    state_diff: sim?.state_diff ?? [],
    allowance_diff: [],
    events: sim?.events ?? [],
    assertion_spec: null,
    public_disclosure: c.kind === 'REDEEM'
      ? ['your address', 'session key address', 'recipient', 'amount', 'time', 'gas']
      : c.kind === 'GRANT'
        ? ['your address', 'session key address', 'token', 'limit, period and expiry (on chain at the first automatic payment)']
        : ['your address', 'session key address', 'the permission being revoked', 'time', 'gas'],
    cast_decode_match: k1,
    // One transaction, or a signature: never an atomic batch, so no on-chain assertion (K4) can apply.
    atomic_capability: 'unsupported',
    risk_flags: c.kind === 'GRANT' ? ['DELEGATION_GRANT'] : [],
    simulation_mode: sim ? 'local' : 'skipped',
    checks,
    verified: k1 && k23Valid,
  });
}
