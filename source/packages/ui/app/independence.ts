/**
 * The independence check (Settings, "Independence check"): for the model, chain access, the wallet and the exit kit,
 * whether it runs on this computer, and how to remove what does not. Built by the server from the running config
 * (`/api/independence` in src/server.ts), never from a fixed list, so it changes when the config does. Pure.
 */

/** SELF: on this computer. PARTLY: on this computer, with an outside service it still needs. OTHERS: an outside service. OFF: not running. */
export type Hosting = 'SELF' | 'PARTLY' | 'OTHERS' | 'OFF';

export interface IndependenceInput {
  /** The model behind the planner; null when this server runs with stubbed components. */
  model: { provider: string; leavesDevice: boolean } | null;
  /** [13]: a local Anvil chain, or the egress gateway's mode on Sepolia (`ModeType` in @acl/egress). */
  chain: {
    local: boolean;
    mode: string | null;
    tor: 'off' | 'connected' | 'unreachable';
    accountProofs: boolean;
    /** The node in SEPOLIA_RPC_URL: on this computer, on the user's network (LAN), or a hosted service elsewhere. */
    ownNode?: { host: string; where: 'LOCAL' | 'PRIVATE' | 'REMOTE' } | null;
  };
  wallet: { kind: 'metamask' | 'anvil-test'; route: 'WALLET_DEFAULT' | 'GATEWAY_ONLY'; gatewayUrl: string };
  /** Live session permissions of the connected account on this chain. */
  livePermissions: number;
}

export interface IndependenceRow {
  part: 'model' | 'chain' | 'wallet' | 'exit';
  title: string;
  hosting: Hosting;
  /** What runs now, in words. */
  now: string;
  /** How to remove the outside dependency; null when there is none. */
  remove: string | null;
}

const OWN_NODE = 'Run your own Sepolia node and set SEPOLIA_RPC_URL to it: it then answers every read and broadcast in place of public providers.';

function modelRow(m: IndependenceInput['model']): IndependenceRow {
  const base = { part: 'model' as const, title: 'Language model' };
  if (!m) return { ...base, hosting: 'OFF', now: 'No model: this server runs with stubbed components, so no request reaches a model.', remove: null };
  // The app starts the model with localOnly (llmConfigFromEnv), so this is only for a setup that changed that.
  if (m.leavesDevice) return { ...base, hosting: 'OTHERS', now: `A remote provider (${m.provider}) gets each request.`, remove: 'Run llama-server on this computer (pnpm llama) and point ACL_LLM_URL at it.' };
  return { ...base, hosting: 'SELF', now: `${m.provider === 'ollama' ? 'Ollama' : 'llama-server'} on 127.0.0.1. Your words never leave this computer to reach a model.`, remove: null };
}

function chainRow(c: IndependenceInput['chain']): IndependenceRow {
  const base = { part: 'chain' as const, title: 'Chain access (RPC)' };
  const seen = c.tor === 'connected' ? 'what you read, but not your IP address (Tor)' : 'your IP address and what you read';
  if (c.local) return { ...base, hosting: 'SELF', now: 'A local Anvil chain on this computer. Nothing leaves it, but it is a test chain.', remove: null };
  if (c.mode === 'USER_NODE') {
    const node = c.ownNode;
    if (node?.where === 'LOCAL') return { ...base, hosting: 'SELF', now: 'Your own node on this computer (SEPOLIA_RPC_URL) answers every read and takes every broadcast. No public provider is used.', remove: null };
    if (node?.where === 'PRIVATE') return { ...base, hosting: 'PARTLY', now: `Your node on your own network (${node.host}, SEPOLIA_RPC_URL) answers every read and takes every broadcast. No public provider is used, but it is not this computer.`, remove: null };
    return { ...base, hosting: 'OTHERS', now: `The node you named${node ? `, ${node.host},` : ''} answers every read and takes every broadcast, and sees ${seen}.`, remove: OWN_NODE };
  }
  if (c.mode === 'HELIOS') {
    return { ...base, hosting: 'PARTLY', now: `The Helios light client on this computer checks every answer against the chain's consensus, but fetches the data from public RPC and beacon endpoints, which see ${seen}.`, remove: OWN_NODE };
  }
  if (c.mode === 'PUBLIC_RPC') {
    const checked = c.accountProofs ? ' Balance and nonce reads are checked with proofs against a block two providers agree on.' : '';
    return { ...base, hosting: 'OTHERS', now: `Public Sepolia RPC providers answer reads and take broadcasts. They see ${seen}.${checked}`, remove: c.tor === 'connected' ? OWN_NODE : `${OWN_NODE} Until then, Settings, Privacy, How transactions are sent, Through Tor hides your IP address from them.` };
  }
  return { ...base, hosting: 'OFF', now: 'No node is answering, so requests are paused until one does.', remove: OWN_NODE };
}

/**
 * A part that reaches the chain through the chain access row (the wallet through the gateway, the exit kit's revoke)
 * is no more local than that row: SELF only when the chain row is, otherwise PARTLY (the key stays on this computer).
 */
const throughChain = (chain: Hosting): Hosting => (chain === 'SELF' ? 'SELF' : 'PARTLY');

function walletRow(w: IndependenceInput['wallet'], local: boolean, chain: Hosting): IndependenceRow {
  const base = { part: 'wallet' as const, title: 'Wallet' };
  if (w.kind === 'anvil-test') return { ...base, hosting: 'SELF', now: "Anvil's test account, signed on this computer. Its key is public: test chains only.", remove: null };
  if (local) return { ...base, hosting: 'SELF', now: 'MetaMask keeps your key on this computer and uses the local Anvil chain.', remove: null };
  if (w.route === 'GATEWAY_ONLY') {
    const hosting = throughChain(chain);
    return {
      ...base,
      hosting,
      now: hosting === 'SELF'
        ? "MetaMask keeps your key on this computer, and signing waits until a test read shows MetaMask reads through this computer's gateway, so it uses the chain access above, which is on this computer too."
        : "MetaMask keeps your key on this computer and reads through this computer's gateway, so it reaches the chain through the chain access above, which is not only on this computer.",
      remove: hosting === 'SELF' ? null : 'Remove the outside service from chain access above; the wallet then follows.',
    };
  }
  return {
    ...base,
    hosting: 'PARTLY',
    now: 'MetaMask keeps your key on this computer, but reads and broadcasts through the RPC it is set to (Infura for its built-in Sepolia), which sees your IP address and balance reads.',
    remove: `In MetaMask, add ${w.gatewayUrl} as the RPC URL of Sepolia and select it; then choose Settings, Privacy, MetaMask's traffic, Only through this computer's gateway.`,
  };
}

function exitRow(live: number, chain: Hosting, wallet: Hosting): IndependenceRow {
  const base = { part: 'exit' as const, title: 'Exit kit' };
  if (live === 0) {
    return { ...base, hosting: 'SELF', now: 'No live session permission, so there is nothing to revoke. The app never holds your account key: your funds stay in your wallet if you stop using it.', remove: null };
  }
  // The in-app Revoke is confirmed in the wallet, which sends it through the RPC it uses: local only when both the
  // wallet row and the chain access row are.
  const hosting: Hosting = chain === 'SELF' && wallet === 'SELF' ? 'SELF' : 'PARTLY';
  const kit = `${live} live session permission${live === 1 ? '' : 's'}. Save the revoke kit (Session permissions, Save revoke kit, or pnpm exit:kit export): it is the only copy of the delegation outside the encrypted vault. Each permission also ends at its expiry, on chain.`;
  return {
    ...base,
    hosting,
    now: hosting === 'SELF'
      ? `${kit} The revoke is sent by your wallet, through the RPC it uses, which is on this computer.`
      : `${kit} The revoke is sent by your wallet, through the RPC it uses, which is not only on this computer.`,
    remove: 'Sending the revoke needs a wallet that can send hex data and a node to broadcast it. With cast send and your own node, nothing else is involved.',
  };
}

export function independenceCheck(i: IndependenceInput): IndependenceRow[] {
  const chain = chainRow(i.chain);
  const wallet = walletRow(i.wallet, i.chain.local, chain.hosting);
  return [modelRow(i.model), chain, wallet, exitRow(i.livePermissions, chain.hosting, wallet.hosting)];
}

/** "3 of 4 run on this computer" for the section's heading line. */
export function independenceSummary(rows: readonly IndependenceRow[]): string {
  const self = rows.filter((r) => r.hosting === 'SELF').length;
  return `${self} of ${rows.length} run only on this computer.`;
}
