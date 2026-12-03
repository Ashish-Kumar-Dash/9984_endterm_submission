/**
 * Session permissions in the pipeline (docs/session-permissions.md): what code decides around a grant, a revoke and an
 * automatic payment. Nothing here reads model text: the scope is built from resolved slots and settings, the delegate
 * is the session key's address from [S], and "within the delegation" is the live delegation compared with the
 * resolved transfer and the period enforcer's own figure for what is left.
 */
import {
  DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI, decodePermissionContext, delegationHash, delegationTypedData, scopeFromDelegation, scopeWithin,
  type Delegation, type PermissionScope,
} from '@acl/builder';
import { encodeFunctionData, formatUnits, getAddress, hashTypedData, isAddressEqual, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import type { CatalogueCode } from '@acl/help/catalogue';
import type { PermissionRecord, PermissionStore } from './permission-store.ts';
import type { Resolved } from './registry.ts';

export const DEFAULT_PERMISSION_EXPIRY_SECONDS = 30 * 86_400;
/** A permission longer than this is refused: the user can grant a new one when it ends. */
export const MAX_PERMISSION_EXPIRY_SECONDS = 365 * 86_400;

/** What the app supplies to the pipeline for session permissions. Read-only from the pipeline's side. */
export interface SessionPermissions {
  /** The session key's address, from the signer process [S]. Null: no session key (grants are refused). */
  sessionAddress(): Address | null;
  /** Our typed data signed by the wallet (Anvil, a wallet that signs delegations), or ERC-7715 (MetaMask). */
  grantVia: 'TYPED_DATA' | 'ERC7715';
  /** The user's account is an EIP-7702 account delegated to EIP7702StatelessDeleGatorImpl (the #94 check, narrowed). */
  delegatorReady(): boolean;
  store: Pick<PermissionStore, 'active' | 'add' | 'markRevoked'> & Partial<Pick<PermissionStore, 'activeAll'>>;
  /** Unix seconds. */
  now?(): number;
  defaultExpirySeconds?: number;
  /** What the period enforcer says is left this period (`getAvailableAmount`), or null when it cannot be read. */
  available?(record: PermissionRecord): Promise<bigint | null>;
  /** Optional chain-clock refresh awaited after sanitise/understand before reading active permissions. */
  refresh?(): Promise<void>;
}

/** What [7]/[9] get about session permissions in BuildContext. */
export interface PermissionBuildContext {
  session_address: Address | null;
  grant_via: 'TYPED_DATA' | 'ERC7715';
  now: number;
  default_expiry_seconds: number;
  active: PermissionRecord | null;
  /** Build the transfer as a redemption by the session key: the pre-build verdict was ALLOW_AUTO (R9). */
  redeem: boolean;
}

/** The request's salt: tells apart two grants with the same scope, and is the same when [9] rebuilds it. */
export const grantSalt = (request_id: string): bigint => BigInt(keccak256(toBytes(`acl/permission-salt/${request_id}`)));

/** The scope for a GRANT_PERMISSION, from resolved slots and settings only. Null when it cannot be built. */
export function grantScope(resolved: Resolved, ctx: { from: string; chain_id: number; permission?: PermissionBuildContext | undefined }): PermissionScope | null {
  const p = ctx.permission;
  if (resolved.action !== 'GRANT_PERMISSION' || !p?.session_address) return null;
  const slots = resolved.slots as Resolved['slots'] & { limit?: { amount?: bigint; period_seconds?: number } | null; expiry?: number | null };
  const asset = slots.asset as { symbol: string; contractAddress?: string } | null | undefined;
  const amount = slots.limit?.amount;
  const period = slots.limit?.period_seconds;
  if (!asset || amount === undefined || period === undefined) return null;
  const native = asset.symbol.toUpperCase() === 'ETH' && !asset.contractAddress;
  if (!native && !asset.contractAddress) return null;
  const length = slots.expiry ?? p.default_expiry_seconds;
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_PERMISSION_EXPIRY_SECONDS) return null;
  const recipient = slots.recipient?.value ? getAddress(slots.recipient.value) : null;
  return {
    chain_id: slots.chain?.chainId ?? ctx.chain_id,
    delegator: getAddress(ctx.from),
    delegate: p.session_address,
    token: native ? 'ETH' : getAddress(asset.contractAddress!),
    period_amount: amount,
    period_seconds: period,
    start: p.now,
    expiry: p.now + length,
    recipient,
  };
}

const PERIOD_WORDS: Record<number, string> = { 3600: 'hour', 86_400: 'day', 604_800: 'week', 2_592_000: '30 days' };
export const periodWords = (s: number) => PERIOD_WORDS[s] ?? (s % 86_400 === 0 ? `${s / 86_400} days` : `${s} seconds`);
const dateOf = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);

/**
 * The text MetaMask shows beside an ERC-7715 request. Code-built, from the scope. A grant with no recipient says "to
 * anyone" out loud: leaving the words out made an open grant read like one to the payee the user had in mind.
 */
export function grantJustification(scope: PermissionScope, asset: { symbol: string; decimals?: number }): string {
  const amount = typeof asset.decimals === 'number' ? `${formatUnits(scope.period_amount, asset.decimals)} ${asset.symbol}` : `${scope.period_amount} base units of ${asset.symbol}`;
  return `Automatic payments of up to ${amount} per ${periodWords(scope.period_seconds)}${scope.recipient ? ` to ${scope.recipient}` : ' to anyone'}, until ${dateOf(scope.expiry)}.`;
}

const sameToken = (a: PermissionScope['token'], b: PermissionScope['token']): boolean =>
  a === 'ETH' || b === 'ETH' ? a === b : isAddressEqual(a, b);
const sameRecipient = (a: PermissionScope['recipient'], b: PermissionScope['recipient']): boolean =>
  a === null || b === null ? a === b : isAddressEqual(a, b);

/**
 * The most a grant lets the session key move in one calendar day: the period cap times the number of periods that start
 * in a day (24 for an hourly grant, 1 for a daily or longer one). Like the app's own daily limit, it is counted per day,
 * so a window across midnight can see two days' worth.
 */
export function grantPerDay(scope: Pick<PermissionScope, 'period_amount' | 'period_seconds'>): bigint {
  const day = 86_400;
  const periods = scope.period_seconds >= day ? 1 : Math.ceil(day / Math.max(1, scope.period_seconds));
  return scope.period_amount * BigInt(periods);
}

/** Why a permission action cannot be built here, or null. Codes go to the screen as the reason. */
export function permissionPrecheck(
  action: string,
  perms: SessionPermissions | undefined,
  active: PermissionRecord | readonly PermissionRecord[] | null,
  newScope?: PermissionScope | null,
  /** The user's limits per token (settings). A grant's period cap is checked against them; absent, it is not. */
  limits?: readonly { token: string; hard_cap: string; daily?: string | undefined }[],
): CatalogueCode | null {
  if (action !== 'GRANT_PERMISSION' && action !== 'REVOKE_PERMISSION') return null;
  if (!perms) return 'PERMISSIONS_UNAVAILABLE';
  const list = active === null ? [] : Array.isArray(active) ? active : [active];
  if (action === 'REVOKE_PERMISSION') return list.length > 0 ? null : 'NO_ACTIVE_PERMISSION';
  if (!perms.sessionAddress()) return 'NO_SESSION_KEY';
  if (!perms.delegatorReady()) return 'NOT_A_SMART_ACCOUNT';
  if (newScope) {
    // The period cap is what the chain lets the session key move at once, in a single redemption, with no prompt. It may
    // not be more than the user's own hard cap for that token, the largest single amount R4 ever lets through. Before
    // this, a grant skipped R4 (it has no `amount`), so the model could turn any number in the message into the cap.
    if (limits) {
      const t = newScope.token === 'ETH' ? 'eth' : newScope.token.toLowerCase();
      const row = limits.find((l) => l.token.toLowerCase() === t);
      if (!row) return 'GRANT_NO_LIMIT';
      if (newScope.period_amount > BigInt(row.hard_cap)) return 'GRANT_ABOVE_LIMIT';
      // Nor may it move more in a day than the user's daily limit: an hourly cap equal to the hard cap let the session key
      // move 24 times the daily limit per day on chain (audit 2026-12-03). The app's own daily check covers only what it
      // signs itself; the chain enforces the grant's caveats whatever the app does.
      if (row.daily !== undefined && grantPerDay(newScope) > BigInt(row.daily)) return 'GRANT_ABOVE_DAILY_LIMIT';
    }
    const conflict = list.some((r) => sameToken(r.scope.token, newScope.token) && sameRecipient(r.scope.recipient, newScope.recipient));
    return conflict ? 'PERMISSION_ALREADY_ACTIVE' : null;
  }
  return list.length > 0 ? 'PERMISSION_ALREADY_ACTIVE' : null;
}

/**
 * Matches a transfer against all live delegations (recipient-specific before open-recipient).
 * Returns `{ within: null, matched: null }` when no live delegations exist.
 */
export async function matchingDelegationScope(
  resolved: Resolved,
  activeList: readonly PermissionRecord[],
  perms: SessionPermissions | undefined,
): Promise<{ within: boolean | null; matched: PermissionRecord | null }> {
  if (!perms || activeList.length === 0) return { within: null, matched: null };
  if (resolved.action !== 'TRANSFER_ERC20' && resolved.action !== 'TRANSFER_NATIVE') return { within: false, matched: null };
  // One transfer only: a list is never auto-signed, whatever action the planner put on it.
  if (resolved.slots.batch?.length) return { within: false, matched: null };
  const ordered = [...activeList].sort((a, b) => Number(b.scope.recipient !== null) - Number(a.scope.recipient !== null));
  for (const rec of ordered) {
    if (await withinDelegationScope(resolved, rec, perms)) return { within: true, matched: rec };
  }
  return { within: false, matched: null };
}

/**
 * Is this transfer inside the live delegation? Null when there is no live delegation (R9 then has nothing to allow).
 * Token, recipient (when bound) and amount against what the period enforcer says is left; unreadable counts as no.
 */
export async function withinDelegationScope(resolved: Resolved, active: PermissionRecord | null, perms: SessionPermissions | undefined): Promise<boolean | null> {
  if (!active || !perms) return null;
  if (resolved.action !== 'TRANSFER_ERC20' && resolved.action !== 'TRANSFER_NATIVE') return false;
  if (!perms.sessionAddress() || !isAddressEqual(perms.sessionAddress()!, active.scope.delegate)) return false;
  const { recipient, amount, asset } = resolved.slots;
  if (!recipient || !amount || !asset) return false;
  const s = active.scope;
  const token = resolved.action === 'TRANSFER_NATIVE' ? 'ETH' : asset.contractAddress ? getAddress(asset.contractAddress) : null;
  if (token === null || (s.token === 'ETH' ? token !== 'ETH' : token === 'ETH' || !isAddressEqual(token, s.token))) return false;
  if (s.recipient && !isAddressEqual(getAddress(recipient.value), s.recipient)) return false;
  if (amount.value <= 0n || amount.value > s.period_amount) return false;
  const left = perms.available ? await perms.available(active).catch(() => null) : null;
  return left !== null && amount.value <= left;
}

const ERC1271 = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const ERC1271_MAGIC = '0x1626ba7e';

/**
 * K6 for an ERC-7715 grant: the wallet built the delegation, so decode it and require it inside what the user
 * approved, from our DelegationManager, to our session key; then ask the user's account whether the signature is its
 * own (ERC-1271), as the DelegationManager will at the first redemption.
 */
export async function verifyGrantedContext(input: {
  context: Hex; delegation_manager: Hex; approved: PermissionScope;
  call: (to: Address, data: Hex) => Promise<Hex | null>;
}): Promise<{ ok: true; delegation: Delegation; recipient_onchain: boolean } | { ok: false; reason: string }> {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!isAddressEqual(input.delegation_manager, DELEGATION_FRAMEWORK.contracts.DelegationManager)) return no('delegation manager');
  let chain: Delegation[];
  try {
    chain = decodePermissionContext(input.context);
  } catch {
    return no('context');
  }
  if (chain.length !== 1) return no('a delegation chain, not one root delegation');
  const d = chain[0]!;
  let decoded;
  try {
    decoded = scopeFromDelegation(d, input.approved.chain_id);
  } catch (e) {
    return no(e instanceof Error ? e.message : 'decode');
  }
  const within = scopeWithin(decoded, input.approved, { allowOffchainRecipient: true });
  if (!within.ok) return no(within.reason);
  const digest = hashTypedData(delegationTypedData(d, input.approved.chain_id) as Parameters<typeof hashTypedData>[0]);
  const answer = await input.call(input.approved.delegator, encodeFunctionData({ abi: ERC1271, functionName: 'isValidSignature', args: [digest, d.signature] })).catch(() => null);
  if (!answer || answer.slice(0, 10).toLowerCase() !== ERC1271_MAGIC) return no('signature');
  return { ok: true, delegation: d, recipient_onchain: within.recipient_onchain };
}

const PERIOD_VIEW = parseAbi(['function getAvailableAmount(bytes32 delegationHash, address delegationManager, bytes terms) view returns (uint256 available, bool isNewPeriod, uint256 currentPeriod)']);

/**
 * What the period enforcer itself says is left this period for a delegation (its `getAvailableAmount` view), or null
 * when it cannot be read. This is the figure the chain will enforce, so it is the one R9 compares against.
 */
export async function periodAvailable(record: PermissionRecord, call: (to: Address, data: Hex) => Promise<Hex | null>): Promise<bigint | null> {
  const c = DELEGATION_FRAMEWORK.contracts;
  const enforcer = record.scope.token === 'ETH' ? c.NativeTokenPeriodTransferEnforcer : c.ERC20PeriodTransferEnforcer;
  const caveat = record.delegation.caveats.find((x) => isAddressEqual(x.enforcer, enforcer));
  if (!caveat) return null;
  const data = encodeFunctionData({ abi: PERIOD_VIEW, functionName: 'getAvailableAmount', args: [delegationHash(record.delegation), c.DelegationManager, caveat.terms] });
  const r = await call(enforcer, data).catch(() => null);
  if (!r || r.length < 66) return null;
  return BigInt(r.slice(0, 66));
}

const NONCE_VIEW = parseAbi(['function currentNonce(address delegationManager, address delegator) view returns (uint256)']);

/**
 * Does the chain no longer honour this delegation? Disabled at the DelegationManager, or (for a grant with a
 * NonceEnforcer caveat, as every MetaMask ERC-7715 grant has) the user's nonce moved past the caveat's, which is how a
 * revoke-all in MetaMask lands. Throws when either answer cannot be read: callers decide, and none may read it as live.
 */
export async function isDisabledOnChain(d: Delegation, call: (to: Address, data: Hex) => Promise<Hex | null>): Promise<boolean> {
  const c = DELEGATION_FRAMEWORK.contracts;
  const word = async (to: Address, data: Hex) => {
    const r = await call(to, data).catch(() => null);
    if (!r || r.length < 66) throw new Error('the chain could not be read');
    return BigInt(r.slice(0, 66));
  };
  if ((await word(c.DelegationManager, encodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, functionName: 'disabledDelegations', args: [delegationHash(d)] }))) === 1n) return true;
  const nonce = d.caveats.find((x) => isAddressEqual(x.enforcer, c.NonceEnforcer));
  if (!nonce) return false;
  return (await word(c.NonceEnforcer, encodeFunctionData({ abi: NONCE_VIEW, functionName: 'currentNonce', args: [c.DelegationManager, d.delegator] }))) !== BigInt(nonce.terms);
}

/**
 * After a revoke is mined: reads until the chain shows the delegation disabled, or `tries` reads have not. Right after
 * the receipt, one of the cross-checked providers can still be a block behind (BUGS #109, seen on Sepolia), so a single
 * read reports a revoke that worked as not done. An unreadable chain counts as not disabled yet.
 */
export async function waitUntilDisabled(d: Delegation, call: (to: Address, data: Hex) => Promise<Hex | null>, opts: { tries?: number; waitMs?: number } = {}): Promise<boolean> {
  const { tries = 6, waitMs = 5_000 } = opts;
  for (let i = 1; ; i++) {
    if (await isDisabledOnChain(d, call).catch(() => false)) return true;
    if (i >= tries) return false;
    await new Promise((r) => setTimeout(r, waitMs));
  }
}
