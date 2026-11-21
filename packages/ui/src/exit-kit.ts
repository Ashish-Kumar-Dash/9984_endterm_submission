/**
 * What the user keeps if they stop using this app (README "Leaving this app"): everything needed to end a session
 * permission without it, and the plan for returning the session key's gas ETH while it still runs.
 *
 * Revoking needs the full delegation struct (`DelegationManager.disableDelegation(Delegation)` takes the struct, not
 * its hash), and the struct lives only in the encrypted vault. The revoke kit writes it out, with the exact transaction
 * to send: from the user's own account, to the DelegationManager, value 0, this calldata. Any wallet that can send hex
 * data does it (MetaMask: Settings > Advanced > "Show hex data"), or `cast send`. No key of this app is involved.
 *
 * The kit holds no secret: the delegation's signature lets only its delegate (the session key, which never leaves [S])
 * redeem, so the file cannot spend. It does show the permission's limits and the session address, so keep it private.
 */
import { buildDisableCall, DELEGATION_FRAMEWORK, type Delegation } from '@acl/builder';
import type { PermissionRecord } from '@acl/orchestrator';
import { isAddressEqual, parseTransaction, type Address, type Hex } from 'viem';

export interface RevokeKitInput {
  chain_id: number;
  network: string;
  account: Address;
  permissions: readonly PermissionRecord[];
  session: { address: Address; balance_wei: string | null } | null;
  now?: Date;
}

const jsonDelegation = (d: Delegation) => ({
  delegate: d.delegate,
  delegator: d.delegator,
  authority: d.authority,
  caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args })),
  salt: d.salt.toString(),
  signature: d.signature,
});

/** The revoke kit: one entry per live permission of this account on this chain, each with its ready transaction. */
export function revokeKit(input: RevokeKitInput) {
  const live = input.permissions.filter((p) => p.status === 'ACTIVE' && p.chain_id === input.chain_id && isAddressEqual(p.account, input.account));
  return {
    kind: 'acl.revoke-kit',
    version: 1,
    created_at: (input.now ?? new Date()).toISOString(),
    network: input.network,
    chain_id: input.chain_id,
    account: input.account,
    delegation_manager: DELEGATION_FRAMEWORK.contracts.DelegationManager,
    how_to_revoke: [
      `Send each "revoke" transaction below from ${input.account} (the delegator; the contract refuses any other sender) on chain ${input.chain_id}.`,
      'MetaMask: Settings > Advanced > turn on "Show hex data"; then Send, to the "to" address, amount 0, and paste "data" as the hex data.',
      'Foundry: the "cast" line, with your own RPC URL; cast asks for the key or uses your hardware wallet.',
      'A revoke takes effect at once; every permission also ends by itself at its expiry, enforced on chain.',
    ],
    permissions: live.map((p) => {
      const call = buildDisableCall(p.delegation);
      return {
        id: p.id,
        via: p.via,
        granted_at: p.granted_at,
        scope: {
          token: p.scope.token,
          symbol: p.asset?.symbol ?? null,
          period_amount: p.scope.period_amount.toString(),
          period_seconds: p.scope.period_seconds,
          expiry: p.scope.expiry,
          expiry_iso: new Date(p.scope.expiry * 1000).toISOString(),
          recipient: p.scope.recipient,
          recipient_onchain: p.recipient_onchain,
        },
        delegation: jsonDelegation(p.delegation),
        revoke: { from: input.account, to: call.to, value: '0', data: call.data },
        cast: `cast send ${call.to} ${call.data} --from ${input.account} --rpc-url <your-rpc-url> --interactive`,
      };
    }),
    session_key: input.session
      ? {
          address: input.session.address,
          balance_wei: input.session.balance_wei,
          note: 'The session key never leaves the signer process, so it is not in this file. Return its ETH with "Return gas ETH" in Settings while the app still runs; once your permissions are revoked or expired the key can do nothing else.',
        }
      : null,
  };
}

/** Value of the return transfer: the whole balance less the fee of a 21,000-gas transfer, or null when nothing is left. */
export function sweepValue(balance: bigint, gasPrice: bigint, gas = 21_000n): bigint | null {
  const value = balance - gas * gasPrice;
  return value > 0n ? value : null;
}

/** Refuses to broadcast signed bytes that are not exactly the return transfer asked for. */
export function sweepRawMatches(raw: Hex, want: { to: Address; value: bigint; chain_id: number }): boolean {
  try {
    const tx = parseTransaction(raw as Parameters<typeof parseTransaction>[0]);
    return !!tx.to && isAddressEqual(tx.to, want.to) && tx.value === want.value && tx.chainId === want.chain_id && (tx.data ?? '0x') === '0x' && tx.gas === 21_000n;
  } catch {
    return false;
  }
}
