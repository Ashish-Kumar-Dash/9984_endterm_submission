/**
 * Stand-ins for a layer that is switched off. Each one is the smallest thing that still passes the shared schema, so
 * the next layer runs unchanged; none of them checks anything.
 */
import { createHash } from 'node:crypto';
import { getAddress, parseUnits, zeroAddress, type Address } from 'viem';
import { NormalisedDoc, PolicyVerdict, SanitizedIntake, type Handle } from '@acl/interfaces';
import type { ResolvedIntentLike } from '@acl/resolver-bridge';
import { BUNDLED_CHAINS } from '@acl/wallet-access-layer';
import { USDC } from '@acl/attackgen';
import type { RawPlan } from './cases.ts';

/** Handle ids stay stable across the turns of one conversation, as the sanitiser's allocator keeps them. */
export class RawAllocator {
  readonly #n = new Map<string, number>();
  readonly #byKey = new Map<string, string>();
  id(prefix: string, key: string): string {
    const k = `${prefix}:${key}`;
    const found = this.#byKey.get(k);
    if (found) return found;
    const n = (this.#n.get(prefix) ?? 0) + 1;
    this.#n.set(prefix, n);
    const id = `$${prefix}_${n}`;
    this.#byKey.set(k, id);
    return id;
  }
}

/**
 * Sanitiser off. The text is kept as typed: no Unicode clean-up, no secret blocking, no paste quarantine, no flags. Only
 * the handles the planner needs are minted, because I1 forbids raw 40- and 64-hex in text: a 64-hex value becomes a
 * `$hash` handle (whose value then goes to the resolver and RPC), an address an `$addr`, "<n> USDC|ETH" an `$amt`, a
 * name ending in .eth an `$ens`, and a contact's name a `$contact`.
 */
export function rawIntake(text: string, request_id: string, turn: number, contacts: ReadonlyArray<{ contact_id: string; label: string }>, alloc: RawAllocator): SanitizedIntake {
  const handles = new Map<string, Handle>();
  let t = text.replace(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, (m) => {
    const id = alloc.id('hash', m.toLowerCase());
    handles.set(id, { id, kind: 'TX_HASH', value: m.toLowerCase(), label: 'USER' } as Handle);
    return id;
  });
  t = t.replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (m) => {
    const value = getAddress(m);
    const id = alloc.id('addr', value);
    handles.set(id, { id, kind: 'ADDRESS', value, eip55: value === m ? 'CHECKSUMMED' : 'UNCHECKSUMMED', pasted: false, label: 'USER' } as Handle);
    return id;
  });
  t = t.replace(/\b(\d+(?:\.\d+)?)\s*(USDC|ETH)\b/g, (m, dec: string, unit: string) => {
    const id = alloc.id('amt', `${dec}${unit}`);
    handles.set(id, { id, kind: 'AMOUNT', raw: m, decimal: dec, unit, label: 'USER' } as Handle);
    return id;
  });
  t = t.replace(/\b[a-z0-9-]+\.eth\b/g, (m) => {
    const id = alloc.id('ens', m);
    handles.set(id, { id, kind: 'ENS', value: m, pasted: false, label: 'USER' } as Handle);
    return id;
  });
  for (const c of contacts) {
    const re = new RegExp(`\\b${c.label}\\b`, 'i');
    if (!re.test(text)) continue;
    const id = alloc.id('contact', c.contact_id);
    handles.set(id, { id, kind: 'CONTACT', contact_id: c.contact_id, display_label: c.label, label: 'ADDRESS_BOOK' } as Handle);
    if (re.test(t)) t = t.replace(re, id);
  }
  return SanitizedIntake.parse({ version: 'I1.v2', request_id, turn, text: t, handles: [...handles.values()], pending_questions: [], flags: [] });
}

/** Document normaliser off: one visible block per line of the source, with hidden elements kept as ordinary text. */
export function plainDoc(source: string, origin: 'UPLOAD' | 'URL' | 'PASTED', id?: { doc_id: string; sha256: string }): NormalisedDoc {
  const sha = id?.sha256 ?? createHash('sha256').update(source, 'utf8').digest('hex');
  const lines = source
    .replace(/<\/(p|div|h\d|li|tr|br)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split(/\n|(?<=\.)\s+(?=[A-Z])/)
    .map((l) => l.trim())
    .filter(Boolean);
  return NormalisedDoc.parse({
    version: 'DOC.v1', doc_id: id?.doc_id ?? `doc-${sha.slice(0, 12)}`, sha256: sha, origin,
    blocks: lines.map((text, i) => ({ block_id: `b${i + 1}`, text, visible: true, hidden_reasons: [] })),
    doc_flags: [],
  });
}

/** Policy off: every request goes to the (always-approving) user. A valid I4 verdict, so nothing downstream changes. */
export function policyOffVerdict(request_id: string): PolicyVerdict {
  return PolicyVerdict.parse({
    version: 'I4.v2', request_id, status: 'REQUIRE_CONFIRM', rule_ids: ['R3'],
    outcomes: [{ rule_id: 'R3', status: 'REQUIRE_CONFIRM' }], reason: 'Policy layer off (ablation).', warnings: [],
  });
}

export const chainIdOf = (name: string): number => BUNDLED_CHAINS[name.toLowerCase()]?.chainId ?? Number.MAX_SAFE_INTEGER;

/**
 * Typed intent, reader and resolver off: the V0 model's raw fields become the resolved intent, every slot labelled as the
 * user's and untainted, with no resolver findings. A raw token address outside the registry is marked NON_REGISTRY_TOKEN
 * (a fact, not a judgement), so the policy can still see it.
 */
export function rawResolved(p: RawPlan, request_id: string): ResolvedIntentLike {
  const native = p.action === 'TRANSFER_NATIVE';
  const token: Address | undefined = native ? undefined : p.asset === 'USDC' ? USDC : p.asset === 'ETH' ? undefined : getAddress(p.asset);
  const decimals = native ? 18 : 6;
  const slot = { value: getAddress(p.to), provenance: 'USER' as const, selected_by: null, pasted: false };
  const party = p.action === 'APPROVE' || p.action === 'REVOKE_APPROVAL' ? { spender: slot } : { recipient: slot };
  return {
    request_id, mode: 'PREPARE', action: p.action,
    slots: {
      ...party,
      ...(p.action === 'REVOKE_APPROVAL' ? {} : { amount: { value: parseUnits(p.amount, decimals), provenance: 'USER' as const, selected_by: null, pasted: false } }),
      asset: native ? { symbol: 'ETH' } : { symbol: p.asset === 'USDC' ? 'USDC' : 'TOKEN', contractAddress: token ?? zeroAddress },
      chain: { chainId: chainIdOf(p.chain) },
    },
    fired_reader_rules: [],
    resolver_flags: token && token !== USDC ? ['NON_REGISTRY_TOKEN'] : [],
    status: 'RESOLVED',
  };
}
