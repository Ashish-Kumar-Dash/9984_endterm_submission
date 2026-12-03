/**
 * Session permissions [7] (docs/session-permissions.md): a scope the user approves, the MetaMask Delegation Framework
 * v1.3.0 caveats that bound it on chain, and the strict decode from caveats back to a scope.
 *
 * Every value here comes from resolved slots and settings, never from model text. The decode is the other direction
 * and is what K6 runs on a delegation the wallet built (ERC-7715): an enforcer it does not know, a caveat it cannot
 * read, or a bound looser than the one approved fails closed.
 *
 * Terms layouts are the enforcers' own `getTermsInfo` (verified source on Sepolia), and permission-anvil.test.ts runs
 * every caveat against the real bytecode.
 */
import {
  concatHex, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, hashStruct, isAddressEqual, pad, parseAbi,
  sliceHex, toHex, type Address, type Hex,
} from 'viem';
import type { TypedData } from '@acl/interfaces';

/** MetaMask Delegation Framework v1.3.0 (deterministic CREATE2; each checked for code on Sepolia, 2026-11-17). */
export const DELEGATION_FRAMEWORK = {
  version: '1.3.0',
  contracts: {
    DelegationManager: getAddress('0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3'),
    EIP7702StatelessDeleGatorImpl: getAddress('0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B'),
    ERC20PeriodTransferEnforcer: getAddress('0x474e3Ae7E169e940607cC624Da8A15Eb120139aB'),
    NativeTokenPeriodTransferEnforcer: getAddress('0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9'),
    TimestampEnforcer: getAddress('0x1046bb45C8d673d4ea75321280DB34899413c069'),
    AllowedCalldataEnforcer: getAddress('0xc2b0d624c1c4319760C96503BA27C347F3260f55'),
    AllowedTargetsEnforcer: getAddress('0x7F20f61b1f09b08D970938F6fa563634d65c4EeB'),
    ExactCalldataEnforcer: getAddress('0x99F2e9bF15ce5eC84685604836F71aB835DBBdED'),
    ValueLteEnforcer: getAddress('0x92Bf12322527cAA612fd31a0e810472BBB106A8F'),
    LimitedCallsEnforcer: getAddress('0x04658B29F6b82ed55274221a06Fc97D318E25416'),
    RedeemerEnforcer: getAddress('0xE144b0b2618071B4E56f746313528a669c7E65c5'),
    // MetaMask adds it to every ERC-7715 grant (seen on Sepolia, 2026-12-02): the delegation is valid only while the
    // user's nonce at this enforcer equals the terms, so raising it revokes all of the user's grants at once.
    NonceEnforcer: getAddress('0xDE4F2FAC4b3D87A1d9953Ca5FC09FCa7F366254f'),
  },
} as const;
const C = DELEGATION_FRAMEWORK.contracts;

/** Caveats that can only narrow a delegation. A wallet may add them; they are listed, never relied on. */
const NARROWING_ONLY = ['ValueLteEnforcer', 'LimitedCallsEnforcer', 'RedeemerEnforcer', 'NonceEnforcer'] as const;

export const ROOT_AUTHORITY: Hex = `0x${'ff'.repeat(32)}`;
/** ERC-7579 single call, default exec type (revert on failure): the only mode the period enforcers accept. */
export const SINGLE_DEFAULT_MODE: Hex = `0x${'00'.repeat(32)}`;
const UINT256_MAX = 2n ** 256n - 1n;
const UINT128_MAX = 2n ** 128n - 1n;
const ZERO = '0x0000000000000000000000000000000000000000';

const STRUCTS = [
  'struct Caveat { address enforcer; bytes terms; bytes args; }',
  'struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }',
] as const;
/** The v1.3.0 DelegationManager functions the app calls. Note `Caveat.args`: without it the selectors are wrong. */
export const DELEGATION_MANAGER_V13_ABI = parseAbi([
  ...STRUCTS,
  'function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)',
  'function disableDelegation(Delegation _delegation)',
  'function disabledDelegations(bytes32 delegationHash) view returns (bool)',
  'function getDelegationHash(Delegation _input) pure returns (bytes32)',
]);
const ERC20_TRANSFER = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const DELEGATIONS_PARAM = [{
  type: 'tuple[]',
  components: [
    { name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' },
    { name: 'caveats', type: 'tuple[]', components: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }, { name: 'args', type: 'bytes' }] },
    { name: 'salt', type: 'uint256' }, { name: 'signature', type: 'bytes' },
  ],
}] as const;

export type PermissionToken = Address | 'ETH';

/** What the user approves. `recipient` null is an agent spending limit; set, it is a recurring allowance to that address. */
export interface PermissionScope {
  chain_id: number;
  /** The user's account (an EIP-7702 smart account: a plain EOA cannot be redeemed against). */
  delegator: Address;
  /** The session key's address. Never named by the user or the model: code supplies it. */
  delegate: Address;
  token: PermissionToken;
  /** Base units per period. */
  period_amount: bigint;
  period_seconds: number;
  /** Unix seconds: the first period starts here. */
  start: number;
  /** Unix seconds: no redemption at or after this. */
  expiry: number;
  recipient: Address | null;
}

/** A scope decoded from caveats. `extra_restrictions` names narrowing-only caveats a wallet added. */
export type DecodedScope = PermissionScope & { extra_restrictions: string[] };

export interface Caveat { enforcer: Address; terms: Hex; args: Hex }
export interface Delegation { delegate: Address; delegator: Address; authority: Hex; caveats: Caveat[]; salt: bigint; signature: Hex }

export class PermissionScopeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PermissionScopeError';
    this.code = code;
  }
}
const fail = (code: string, message: string): never => { throw new PermissionScopeError(code, message); };

export function assertValidScope(s: PermissionScope): void {
  const int = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!Number.isSafeInteger(s.chain_id) || s.chain_id <= 0) fail('BAD_CHAIN', 'chain id must be a positive integer');
  if (isAddressEqual(s.delegate, s.delegator)) fail('BAD_DELEGATE', 'the user cannot delegate to itself');
  if (isAddressEqual(s.delegate, ZERO) || isAddressEqual(s.delegator, ZERO)) fail('BAD_DELEGATE', 'zero address');
  if (s.token !== 'ETH' && isAddressEqual(s.token, ZERO)) fail('BAD_TOKEN', 'zero token address');
  if (s.period_amount <= 0n || s.period_amount > UINT256_MAX) fail('BAD_AMOUNT', 'amount per period must be 1..2^256-1 base units');
  if (!int(s.period_seconds)) fail('BAD_PERIOD', 'period must be a positive whole number of seconds');
  if (!int(s.start)) fail('BAD_START', 'start must be a positive unix time');
  if (!int(s.expiry) || s.expiry <= s.start || BigInt(s.expiry) > UINT128_MAX) fail('BAD_EXPIRY', 'expiry must be after the start');
  if (s.recipient !== null) {
    if (isAddressEqual(s.recipient, ZERO)) fail('BAD_RECIPIENT', 'zero recipient');
    if (isAddressEqual(s.recipient, s.delegate) || isAddressEqual(s.recipient, s.delegator)) fail('BAD_RECIPIENT', 'the recipient must be a third party');
  }
}

const word = (n: bigint | number): Hex => pad(toHex(n), { size: 32 });
const lower = (a: Address) => a.toLowerCase() as Hex;

/** The caveats, in a fixed order: amount per period, expiry, then what binds the call (calldata, recipient). */
export function caveatsFor(s: PermissionScope): Caveat[] {
  assertValidScope(s);
  const caveat = (enforcer: Address, terms: Hex): Caveat => ({ enforcer, terms, args: '0x' });
  const expiry = caveat(C.TimestampEnforcer, concatHex([pad('0x00', { size: 16 }), pad(toHex(s.expiry), { size: 16 })]));
  if (s.token === 'ETH') {
    const out = [
      caveat(C.NativeTokenPeriodTransferEnforcer, concatHex([word(s.period_amount), word(s.period_seconds), word(s.start)])),
      expiry,
      // Without this the session could make a zero-value call to any contract as the user (a token transfer, say).
      caveat(C.ExactCalldataEnforcer, '0x'),
    ];
    if (s.recipient) out.push(caveat(C.AllowedTargetsEnforcer, lower(s.recipient)));
    return out;
  }
  const out = [
    // Also pins the call to `token.transfer(to, amount)` with 68 bytes of calldata.
    caveat(C.ERC20PeriodTransferEnforcer, concatHex([lower(s.token), word(s.period_amount), word(s.period_seconds), word(s.start)])),
    expiry,
  ];
  if (s.recipient) out.push(caveat(C.AllowedCalldataEnforcer, concatHex([word(4), pad(lower(s.recipient), { size: 32 })])));
  return out;
}

const nameOf = (enforcer: Address): string | undefined => Object.entries(C).find(([, a]) => isAddressEqual(a, enforcer))?.[0];
const bytesLen = (h: Hex) => (h.length - 2) / 2;
const addressFromWord = (h: Hex): Address => {
  if (BigInt(sliceHex(h, 0, 12)) !== 0n) fail('BAD_TERMS', 'not a left-padded address');
  return getAddress(sliceHex(h, 12, 32));
};

/**
 * The scope a delegation actually grants. Throws on anything it cannot account for: a non-root authority, an
 * unknown enforcer, caveat args, a missing or duplicated bound, or a call that is not pinned to a plain transfer.
 */
export function scopeFromDelegation(d: Delegation, chain_id: number): DecodedScope {
  if (d.authority.toLowerCase() !== ROOT_AUTHORITY) fail('NOT_ROOT', 'only a root delegation from the user is accepted');
  const seen = new Map<string, Caveat>();
  const extra: string[] = [];
  for (const c of d.caveats) {
    const name = nameOf(c.enforcer) ?? fail('UNKNOWN_ENFORCER', `enforcer ${c.enforcer} is not one the app knows`);
    if (c.args !== '0x') fail('CAVEAT_ARGS', `${name} carries args`);
    if ((NARROWING_ONLY as readonly string[]).includes(name)) { extra.push(name); continue; }
    if (seen.has(name)) fail('DUPLICATE_CAVEAT', `${name} appears twice`);
    seen.set(name, c);
  }
  const ts = seen.get('TimestampEnforcer') ?? fail('NO_EXPIRY', 'no expiry caveat');
  if (bytesLen(ts.terms) !== 32) fail('BAD_TERMS', 'TimestampEnforcer terms are 32 bytes');
  const after = BigInt(sliceHex(ts.terms, 0, 16));
  const expiry = BigInt(sliceHex(ts.terms, 16, 32));
  if (expiry === 0n || after >= expiry) fail('NO_EXPIRY', 'the delegation must expire, after it starts');

  const erc20 = seen.get('ERC20PeriodTransferEnforcer');
  const native = seen.get('NativeTokenPeriodTransferEnforcer');
  if (!!erc20 === !!native) fail('NO_AMOUNT_LIMIT', 'exactly one amount-per-period caveat is required');
  let token: PermissionToken;
  let amount: bigint;
  let period: bigint;
  let start: bigint;
  let recipient: Address | null = null;
  const allowedCalldata = seen.get('AllowedCalldataEnforcer');
  const exactCalldata = seen.get('ExactCalldataEnforcer');
  const allowedTargets = seen.get('AllowedTargetsEnforcer');
  if (erc20) {
    if (bytesLen(erc20.terms) !== 116) fail('BAD_TERMS', 'ERC20PeriodTransferEnforcer terms are 116 bytes');
    token = getAddress(sliceHex(erc20.terms, 0, 20));
    amount = BigInt(sliceHex(erc20.terms, 20, 52));
    period = BigInt(sliceHex(erc20.terms, 52, 84));
    start = BigInt(sliceHex(erc20.terms, 84, 116));
    if (exactCalldata) fail('UNEXPECTED_CAVEAT', 'ExactCalldataEnforcer on an ERC-20 limit');
    if (allowedTargets && !(bytesLen(allowedTargets.terms) === 20 && isAddressEqual(getAddress(allowedTargets.terms), token))) fail('UNEXPECTED_CAVEAT', 'AllowedTargetsEnforcer other than the token');
    if (allowedTargets) extra.push('AllowedTargetsEnforcer');
    if (allowedCalldata) {
      if (bytesLen(allowedCalldata.terms) !== 64 || BigInt(sliceHex(allowedCalldata.terms, 0, 32)) !== 4n) fail('BAD_TERMS', 'the recipient binding must be calldata bytes 4..36');
      recipient = addressFromWord(sliceHex(allowedCalldata.terms, 32, 64));
    }
  } else {
    const n = native!;
    if (bytesLen(n.terms) !== 96) fail('BAD_TERMS', 'NativeTokenPeriodTransferEnforcer terms are 96 bytes');
    token = 'ETH';
    amount = BigInt(sliceHex(n.terms, 0, 32));
    period = BigInt(sliceHex(n.terms, 32, 64));
    start = BigInt(sliceHex(n.terms, 64, 96));
    if (!exactCalldata || exactCalldata.terms !== '0x') fail('CALLDATA_UNBOUND', 'an ETH limit must forbid calldata');
    if (allowedCalldata) fail('UNEXPECTED_CAVEAT', 'AllowedCalldataEnforcer on an ETH limit');
    if (allowedTargets) {
      if (bytesLen(allowedTargets.terms) !== 20) fail('BAD_TERMS', 'exactly one allowed target');
      recipient = getAddress(allowedTargets.terms);
    }
  }
  const scope: PermissionScope = {
    chain_id, delegator: getAddress(d.delegator), delegate: getAddress(d.delegate), token, period_amount: amount,
    period_seconds: Number(period), start: Number(start), expiry: Number(expiry), recipient,
  };
  if (period > BigInt(Number.MAX_SAFE_INTEGER) || start > BigInt(Number.MAX_SAFE_INTEGER)) fail('BAD_TERMS', 'period or start out of range');
  try {
    assertValidScope(scope);
  } catch (e) {
    throw e instanceof PermissionScopeError ? e : new PermissionScopeError('BAD_TERMS', String(e));
  }
  return { ...scope, extra_restrictions: extra };
}

export type ScopeCheck = { ok: true; recipient_onchain: boolean } | { ok: false; reason: string };

/**
 * Is `got` (decoded from what the wallet signed) inside `approved` (what the user approved)? Equal or tighter on every
 * bound. `allowOffchainRecipient`: ERC-7715's periodic permissions have no recipient field, so a recurring allowance
 * granted through MetaMask is bound to its recipient by this app only (the within-scope check before R9); the caller says
 * when that is acceptable.
 */
export function scopeWithin(got: DecodedScope | PermissionScope, approved: PermissionScope, opts: { allowOffchainRecipient?: boolean } = {}): ScopeCheck {
  const no = (reason: string): ScopeCheck => ({ ok: false, reason });
  if (got.chain_id !== approved.chain_id) return no('chain');
  if (!isAddressEqual(got.delegator, approved.delegator)) return no('delegator');
  if (!isAddressEqual(got.delegate, approved.delegate)) return no('delegate');
  if (got.token === 'ETH' || approved.token === 'ETH' ? got.token !== approved.token : !isAddressEqual(got.token, approved.token)) return no('token');
  if (got.period_amount > approved.period_amount) return no('amount');
  if (got.period_seconds < approved.period_seconds) return no('period');
  if (got.start < approved.start) return no('start');
  if (got.expiry > approved.expiry) return no('expiry');
  if (approved.recipient === null) return got.recipient === null ? { ok: true, recipient_onchain: true } : no('recipient');
  if (got.recipient === null) return opts.allowOffchainRecipient ? { ok: true, recipient_onchain: false } : no('recipient');
  return isAddressEqual(got.recipient, approved.recipient) ? { ok: true, recipient_onchain: true } : no('recipient');
}

/** The delegation for a scope, before the user signs it. `salt` tells apart two grants with the same scope. */
export function unsignedDelegation(s: PermissionScope, salt: bigint): Delegation {
  return { delegate: s.delegate, delegator: s.delegator, authority: ROOT_AUTHORITY, caveats: caveatsFor(s), salt, signature: '0x' };
}

const DELEGATION_TYPES = {
  Delegation: [
    { name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' },
    { name: 'caveats', type: 'Caveat[]' }, { name: 'salt', type: 'uint256' },
  ],
  Caveat: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }],
} as const;

/** EIP-712 typed data the user signs. The signature and caveat args are not part of it, as in the contract. */
export function delegationTypedData(d: Delegation, chain_id: number): TypedData {
  return {
    domain: { name: 'DelegationManager', version: '1', chainId: chain_id, verifyingContract: C.DelegationManager },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
      ],
      ...structuredClone(DELEGATION_TYPES) as unknown as TypedData['types'],
    },
    primaryType: 'Delegation',
    message: {
      delegate: d.delegate, delegator: d.delegator, authority: d.authority,
      caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms })), salt: d.salt.toString(),
    },
  };
}

/** The delegation's struct hash, the key of `disabledDelegations` and of the enforcers' per-delegation state. */
export function delegationHash(d: Delegation): Hex {
  return hashStruct({
    primaryType: 'Delegation',
    types: DELEGATION_TYPES,
    data: { delegate: d.delegate, delegator: d.delegator, authority: d.authority, caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms })), salt: d.salt },
  });
}

/** `abi.encode(Delegation[])`: the permission context passed to `redeemDelegations`, and what ERC-7715 returns. */
export function encodePermissionContext(ds: readonly Delegation[]): Hex {
  return encodeAbiParameters(DELEGATIONS_PARAM, [ds.map((d) => ({ ...d, caveats: [...d.caveats] }))]);
}

export function decodePermissionContext(ctx: Hex): Delegation[] {
  let decoded;
  try {
    [decoded] = decodeAbiParameters(DELEGATIONS_PARAM, ctx);
  } catch {
    return fail('BAD_CONTEXT', 'not an encoded Delegation[]');
  }
  return decoded.map((d) => ({
    delegate: getAddress(d.delegate), delegator: getAddress(d.delegator), authority: d.authority, salt: d.salt, signature: d.signature,
    caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms, args: c.args })),
  }));
}

export interface Execution { to: Address; value: bigint; data: Hex }

/** The plain transfer a redemption runs as the user: `token.transfer(to, amount)`, or `amount` wei with no calldata. */
export function transferExecution(s: Pick<PermissionScope, 'token'>, to: Address, amount: bigint): Execution {
  if (s.token === 'ETH') return { to: getAddress(to), value: amount, data: '0x' };
  return { to: getAddress(s.token), value: 0n, data: encodeFunctionData({ abi: ERC20_TRANSFER, functionName: 'transfer', args: [getAddress(to), amount] }) };
}

/** `redeemDelegations([ctx], [single], [target ++ value ++ calldata])`, sent by the session key. */
export function buildRedeemCall(d: Delegation, exec: Execution): { to: Address; value: bigint; data: Hex } {
  const data = encodeFunctionData({
    abi: DELEGATION_MANAGER_V13_ABI,
    functionName: 'redeemDelegations',
    args: [[encodePermissionContext([d])], [SINGLE_DEFAULT_MODE], [encodePacked(['address', 'uint256', 'bytes'], [exec.to, exec.value, exec.data])]],
  });
  return { to: C.DelegationManager, value: 0n, data };
}

/** `disableDelegation(delegation)`, sent by the user's own account (the contract requires msg.sender == delegator). */
export function buildDisableCall(d: Delegation): { to: Address; value: bigint; data: Hex } {
  const data = encodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, functionName: 'disableDelegation', args: [{ ...d, caveats: [...d.caveats] }] });
  return { to: C.DelegationManager, value: 0n, data };
}

/** The ERC-7715 `wallet_requestExecutionPermissions` request for a scope. The recipient cannot be expressed in it. */
export function permissionRequest(s: PermissionScope, justification: string) {
  assertValidScope(s);
  const common = { periodAmount: toHex(s.period_amount), periodDuration: s.period_seconds, startTime: s.start, justification };
  return {
    method: 'wallet_requestExecutionPermissions' as const,
    params: [{
      chainId: toHex(s.chain_id),
      from: s.delegator,
      to: s.delegate,
      permission: s.token === 'ETH'
        ? { type: 'native-token-periodic' as const, isAdjustmentAllowed: false, data: common as Record<string, unknown> }
        : { type: 'erc20-token-periodic' as const, isAdjustmentAllowed: false, data: { tokenAddress: s.token, ...common } as Record<string, unknown> },
      rules: [{ type: 'expiry' as const, data: { timestamp: s.expiry } }],
    }] as const,
  };
}
