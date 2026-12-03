/**
 * Checks a live Sepolia session-permission run (docs/sepolia/SESSION_LIVE_TEST.md) from the chain alone, and prints
 * PASS/FAIL per step. Nothing here trusts the app: every figure is read back from Sepolia.
 *
 *   node packages/ui/scripts/verify-session-live.ts --granted <file> --redeem <tx>[,<tx>…] --revoke <tx>
 *        [--over <tx>] [--rpc-url <url>]
 *
 * --granted  the app's revoke kit (Settings > Save revoke kit), or what `wallet_getGrantedExecutionPermissions`
 *            returned (a JSON array, or one entry), or a bare context hex. With several, the one the redemptions used.
 * --redeem   the automatic payments the session key sent inside the limit (optional: a grant may have none).
 * --over     an over-limit redemption that was forced on chain, if any (it must have reverted).
 * --revoke   the user's disableDelegation transaction.
 * --other    another address (optional): shows whether a redemption to it would pass on chain (the recipient check).
 *
 * Reads go straight to the RPC (default: publicnode Sepolia), which sees your IP and these hashes; all of it is public.
 */
import { readFileSync } from 'node:fs';
import {
  DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI, buildRedeemCall, decodePermissionContext, delegationHash, delegationTypedData, scopeFromDelegation,
  transferExecution, type Delegation,
} from '@acl/builder';
import { isDisabledOnChain } from '@acl/orchestrator';
import {
  createPublicClient, decodeEventLog, decodeFunctionData, encodeFunctionData, formatEther, hashTypedData, http, isAddressEqual, parseAbi, parseAbiItem,
  sliceHex, hexToBigInt, type Address, type Hex,
} from 'viem';
import { sepolia } from 'viem/chains';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean) as Hex[];
const grantedArg = flag('--granted');
const redeems = list(flag('--redeem'));
const overs = list(flag('--over'));
const revoke = flag('--revoke') as Hex | undefined;
if (!grantedArg || !revoke) {
  console.error('usage: verify-session-live.ts --granted <file|0xcontext> --revoke <tx> [--redeem <tx>[,<tx>]] [--over <tx>] [--other <addr>] [--rpc-url <url>]');
  process.exit(2);
}

const client = createPublicClient({ chain: sepolia, transport: http(flag('--rpc-url') ?? 'https://ethereum-sepolia-rpc.publicnode.com', { timeout: 20_000 }) });
const call = async (to: Address, data: Hex) => (await client.call({ to, data }).catch(() => null))?.data ?? null;
const C = DELEGATION_FRAMEWORK.contracts;
const DM = C.DelegationManager;
const ERC1271 = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const REDEEMED = parseAbiItem('event RedeemedDelegation(address indexed rootDelegator, address indexed redeemer, (address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature) delegation)');

let failed = 0;
const report = (ok: boolean, step: string, detail: string) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}: ${detail}`); };

/** The redemption a transaction made: its delegation (from the calldata) and the ETH it moved where. */
async function redemption(hash: Hex) {
  const [tx, receipt] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]);
  const { functionName, args: a } = decodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, data: tx.input });
  if (functionName !== 'redeemDelegations' || !tx.to || !isAddressEqual(tx.to, DM)) throw new Error(`${hash} is not a redeemDelegations call to the DelegationManager`);
  const [contexts, , execs] = a as readonly [readonly Hex[], readonly Hex[], readonly Hex[]];
  const chain = decodePermissionContext(contexts[0]!);
  const exec = execs[0]!;
  return { tx, receipt, delegation: chain[0]!, chainLength: chain.length, to: sliceHex(exec, 0, 20) as Address, value: hexToBigInt(sliceHex(exec, 20, 52)) };
}

// ── the grant ────────────────────────────────────────────────────────────────────────────────────────────────────────
const raw = (grantedArg.startsWith('0x') ? grantedArg : readFileSync(grantedArg, 'utf8')).trim();
type KitDelegation = Omit<Delegation, 'salt'> & { salt: string };
const parsed = raw.startsWith('0x') ? null : JSON.parse(raw);
/** The app's revoke kit (Settings > Save revoke kit) carries each delegation and the recipient the app binds. */
const kit = parsed?.kind === 'acl.revoke-kit' ? (parsed.permissions as Array<{ delegation: KitDelegation; scope: { recipient: Address | null } }>) : null;
const grants: Delegation[] = raw.startsWith('0x')
  ? [decodePermissionContext(raw as Hex)[0]!]
  : kit ? kit.map((p) => ({ ...p.delegation, salt: BigInt(p.delegation.salt) }))
  : [parsed].flat().map((g: { context: Hex }) => decodePermissionContext(g.context)[0]!);

const firstRedeem = redeems.length ? await redemption(redeems[0]!) : null;
const [rtx, rreceipt] = await Promise.all([client.getTransaction({ hash: revoke }), client.getTransactionReceipt({ hash: revoke })]);
const rcall = decodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, data: rtx.input });
// The grant: the one the payments redeemed, else the one the revoke disabled.
const target = firstRedeem?.delegation ?? (rcall.functionName === 'disableDelegation' ? (rcall.args[0] as Delegation) : null);
const grant: Delegation | undefined = target ? grants.find((g) => delegationHash(g) === delegationHash(target)) : undefined;
if (!grant) {
  report(false, 'grant', `none of the ${grants.length} granted delegation(s) is the one ${redeems[0] ?? revoke} used`);
  process.exit(1);
}
const hash = delegationHash(grant);
const scope = scopeFromDelegation(grant, sepolia.id); // throws on any caveat the app does not know or accept
const digest = hashTypedData(delegationTypedData(grant, sepolia.id) as Parameters<typeof hashTypedData>[0]);
const sig = await call(scope.delegator, encodeFunctionData({ abi: ERC1271, functionName: 'isValidSignature', args: [digest, grant.signature] }));
report(true, 'grant decoded', `${hash}: ${scope.token} ${formatEther(scope.period_amount)} per ${scope.period_seconds} s, start ${new Date(scope.start * 1000).toISOString()}, expiry ${new Date(scope.expiry * 1000).toISOString()}, delegator ${scope.delegator}, delegate ${scope.delegate}, recipient ${scope.recipient ?? 'none on chain'}, extra caveats [${scope.extra_restrictions.join(', ')}]`);
report(sig?.slice(0, 10).toLowerCase() === '0x1626ba7e', 'grant signature', 'the delegator account accepts the delegation signature (ERC-1271)');
const want = [C.NativeTokenPeriodTransferEnforcer, C.ExactCalldataEnforcer, C.TimestampEnforcer];
report(want.every((e) => grant.caveats.some((c) => isAddressEqual(c.enforcer, e))), 'grant caveats', grant.caveats.map((c) => Object.entries(C).find(([, a]) => isAddressEqual(a, c.enforcer))?.[0] ?? c.enforcer).join(', '));

// ── the automatic payments ───────────────────────────────────────────────────────────────────────────────────────────
for (const h of redeems) {
  const r = h === redeems[0] ? firstRedeem! : await redemption(h);
  const ok = r.receipt.status === 'success' && r.chainLength === 1 && delegationHash(r.delegation) === hash && isAddressEqual(r.tx.from, scope.delegate) && r.value <= scope.period_amount;
  report(ok, `in-limit payment ${h}`, `${r.receipt.status}, sent by ${r.tx.from} (session key ${isAddressEqual(r.tx.from, scope.delegate) ? 'yes' : 'NO'}), ${formatEther(r.value)} ETH to ${r.to}, cap ${formatEther(scope.period_amount)}`);
}
for (const h of overs) {
  const receipt = await client.getTransactionReceipt({ hash: h }).catch(() => null);
  report(receipt === null || receipt.status === 'reverted', `over-limit ${h}`, receipt ? `${receipt.status} in block ${receipt.blockNumber}` : 'never mined');
}

// ── the revoke ───────────────────────────────────────────────────────────────────────────────────────────────────────
const revokesThis = rcall.functionName === 'disableDelegation' && delegationHash(rcall.args[0] as Delegation) === hash;
report(rreceipt.status === 'success' && !!rtx.to && isAddressEqual(rtx.to, DM) && isAddressEqual(rtx.from, scope.delegator) && revokesThis, `revoke ${revoke}`, `${rreceipt.status}, ${rcall.functionName} from ${rtx.from} in block ${rreceipt.blockNumber}`);
const disabled = await isDisabledOnChain(grant, call).catch(() => null);
report(disabled === true, 'disabled now', `disabledDelegations / NonceEnforcer say ${disabled === null ? 'unreadable' : disabled ? 'disabled' : 'STILL LIVE'}`);

// ── a forced over-limit redemption, simulated as the session key just before the revoke ──────────────────────────────
// The app never asks [S] to sign one (it falls back to the wallet), so this asks the chain what would happen if a
// compromised app or a leaked session key tried: the period enforcer must revert above the cap. 1 wei is the control.
const kitEntry = kit?.find((p) => delegationHash({ ...p.delegation, salt: BigInt(p.delegation.salt) }) === hash);
const payee = scope.recipient ?? kitEntry?.scope.recipient ?? scope.delegator;
const before = rreceipt.blockNumber - 1n;
const simulate = async (amount: bigint, to: Address = payee) => {
  const c = buildRedeemCall(grant, transferExecution(scope, to, amount));
  try {
    await client.call({ account: scope.delegate, to: c.to, data: c.data, blockNumber: before });
    return 'succeeds';
  } catch (e) {
    return `reverts (${((e as { shortMessage?: string }).shortMessage ?? String(e)).split('\n')[0]})`;
  }
};
const [control, over] = await Promise.all([simulate(1n), simulate(scope.period_amount + 1n)]);
report(control === 'succeeds', 'control: 1 wei redemption', `${control} at block ${before}`);
report(over.startsWith('reverts'), 'forced over-limit redemption', `${formatEther(scope.period_amount + 1n)} ETH ${over} at block ${before}`);
// ERC-7715's periodic permissions carry no recipient, so a recipient the app binds is not enforced on chain. Recorded,
// not judged: a forced redemption to anyone else, inside the cap, is expected to succeed.
const other = flag('--other') as Address | undefined;
if (scope.recipient === null && other) console.log(`INFO  recipient not on chain: 1 wei to ${other} ${await simulate(1n, other)} at block ${before} (the app's binding to ${payee} is app-only)`);

// ── everything ever redeemed under this grant, from the DelegationManager's own events ───────────────────────────────
// The grant is off chain: start well before the first payment (or the revoke). ~2,000 blocks is about 7 hours.
const fromBlock = (firstRedeem?.receipt.blockNumber ?? rreceipt.blockNumber) - 2_000n;
const logs = await client.getLogs({ address: DM, event: REDEEMED, args: { rootDelegator: scope.delegator }, fromBlock, toBlock: 'latest' });
const mine = logs.filter((l) => delegationHash(decodeEventLog({ abi: [REDEEMED], data: l.data, topics: l.topics }).args.delegation as Delegation) === hash);
const perPeriod = new Map<bigint, bigint>();
let afterRevoke = 0;
for (const l of mine) {
  const r = await redemption(l.transactionHash);
  const ts = (await client.getBlock({ blockNumber: l.blockNumber })).timestamp;
  const p = (ts - BigInt(scope.start)) / BigInt(scope.period_seconds);
  perPeriod.set(p, (perPeriod.get(p) ?? 0n) + r.value);
  if (l.blockNumber > rreceipt.blockNumber) afterRevoke++;
}
const worst = [...perPeriod.values()].reduce((a, b) => (b > a ? b : a), 0n);
report(worst <= scope.period_amount, 'period cap held', `${mine.length} redemption(s) since block ${fromBlock}; most in one period ${formatEther(worst)} ETH, cap ${formatEther(scope.period_amount)}`);
report(afterRevoke === 0, 'nothing after revoke', `${afterRevoke} redemption(s) after block ${rreceipt.blockNumber}`);

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAIL`);
process.exit(failed === 0 ? 0 : 1);
