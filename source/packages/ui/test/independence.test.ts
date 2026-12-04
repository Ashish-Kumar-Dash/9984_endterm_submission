import { describe, expect, it } from 'vitest';
import { independenceCheck, independenceSummary, type IndependenceInput } from '../app/independence.ts';

const sepolia: IndependenceInput = {
  model: { provider: 'llamacpp', leavesDevice: false },
  chain: { local: false, mode: 'PUBLIC_RPC', tor: 'off', accountProofs: true },
  wallet: { kind: 'metamask', route: 'WALLET_DEFAULT', gatewayUrl: 'http://127.0.0.1:8545' },
  livePermissions: 0,
};
const row = (i: IndependenceInput, part: string) => independenceCheck(i).find((r) => r.part === part)!;

describe('independenceCheck (to-do 9)', () => {
  it('lists the model, chain access, wallet and exit kit, in that order', () => {
    expect(independenceCheck(sepolia).map((r) => r.part)).toEqual(['model', 'chain', 'wallet', 'exit']);
  });

  it('a local model is on this computer; a remote one is an outside service with a way back; none is off', () => {
    expect(row(sepolia, 'model')).toMatchObject({ hosting: 'SELF', remove: null });
    const remote = row({ ...sepolia, model: { provider: 'remote', leavesDevice: true } }, 'model');
    expect(remote.hosting).toBe('OTHERS');
    expect(remote.now).not.toContain('preview');
    expect(remote.remove).toContain('pnpm llama');
    expect(row({ ...sepolia, model: null }, 'model').hosting).toBe('OFF');
  });

  it('chain access follows the egress mode, and Tor changes what providers see', () => {
    const pub = row(sepolia, 'chain');
    expect(pub.hosting).toBe('OTHERS');
    expect(pub.now).toContain('your IP address');
    expect(pub.now).toContain('proofs');
    expect(pub.remove).toContain('SEPOLIA_RPC_URL');
    expect(pub.remove).toContain('Through Tor');
    const tor = row({ ...sepolia, chain: { ...sepolia.chain, tor: 'connected' } }, 'chain');
    expect(tor.now).toContain('not your IP address');
    expect(tor.remove).not.toContain('Through Tor');
    expect(row({ ...sepolia, chain: { ...sepolia.chain, mode: 'HELIOS' } }, 'chain').hosting).toBe('PARTLY');
    expect(row({ ...sepolia, chain: { ...sepolia.chain, mode: 'NONE' } }, 'chain').hosting).toBe('OFF');
    expect(row({ ...sepolia, chain: { ...sepolia.chain, local: true, mode: 'LOCAL_MODE' } }, 'chain').hosting).toBe('SELF');
  });

  it('SEPOLIA_RPC_URL counts as this computer only on a loopback host (review R1)', () => {
    const node = (host: string, where: 'LOCAL' | 'PRIVATE' | 'REMOTE') => row({ ...sepolia, chain: { ...sepolia.chain, mode: 'USER_NODE', ownNode: { host, where } } }, 'chain');
    expect(node('127.0.0.1', 'LOCAL')).toMatchObject({ hosting: 'SELF', remove: null });
    const lan = node('192.168.1.20', 'PRIVATE');
    expect(lan).toMatchObject({ hosting: 'PARTLY', remove: null });
    expect(lan.now).toContain('192.168.1.20');
    const hosted = node('sepolia.infura.io', 'REMOTE');
    expect(hosted.hosting).toBe('OTHERS');
    expect(hosted.now).toContain('sepolia.infura.io');
    expect(hosted.now).toContain('your IP address');
    expect(hosted.remove).toContain('SEPOLIA_RPC_URL');
    // A hosted node never makes it 4 of 4, nor counts a gateway-only wallet that reads through it as local.
    expect(independenceSummary(independenceCheck({ ...sepolia, chain: { ...sepolia.chain, mode: 'USER_NODE', ownNode: { host: 'sepolia.infura.io', where: 'REMOTE' } }, wallet: { ...sepolia.wallet, route: 'GATEWAY_ONLY' } }))).toBe('2 of 4 run only on this computer.');
  });

  it("MetaMask's own RPC is partly outside until the strict gateway route is on; a test account and a local chain are not", () => {
    const def = row(sepolia, 'wallet');
    expect(def.hosting).toBe('PARTLY');
    expect(def.remove).toContain('http://127.0.0.1:8545');
    expect(row({ ...sepolia, wallet: { ...sepolia.wallet, kind: 'anvil-test' } }, 'wallet').hosting).toBe('SELF');
    expect(row({ ...sepolia, chain: { ...sepolia.chain, local: true } }, 'wallet').now).toContain('local Anvil chain');
  });

  // GPU tester: the summary counted a gateway-only wallet as local while the chain row said "Outside service".
  it('a gateway-only wallet is no more local than the chain access it reads through', () => {
    const gateway = { ...sepolia.wallet, route: 'GATEWAY_ONLY' as const };
    const onPublic = row({ ...sepolia, wallet: gateway }, 'wallet');
    expect(onPublic.hosting).toBe('PARTLY');
    expect(onPublic.remove).toContain('chain access');
    expect(row({ ...sepolia, wallet: gateway, chain: { ...sepolia.chain, mode: 'HELIOS' } }, 'wallet').hosting).toBe('PARTLY');
    const ownNode = { ...sepolia.chain, mode: 'USER_NODE', ownNode: { host: '127.0.0.1', where: 'LOCAL' as const } };
    expect(row({ ...sepolia, wallet: gateway, chain: ownNode }, 'wallet')).toMatchObject({ hosting: 'SELF', remove: null });
  });

  it('the exit kit asks for the revoke kit only while a permission is live, and is local only with a local node', () => {
    expect(row(sepolia, 'exit')).toMatchObject({ hosting: 'SELF', remove: null });
    const live = row({ ...sepolia, livePermissions: 2 }, 'exit');
    expect(live.now).toContain('2 live session permissions');
    expect(live.now).toContain('Save revoke kit');
    expect(live.now).toContain('sent by your wallet, through the RPC it uses, which is not only on this computer');
    expect(live.now).not.toMatch(/outside (node|service)/);
    expect(live.hosting).toBe('PARTLY');
    expect(live.remove).toContain('cast send');
    const ownNode = { ...sepolia.chain, mode: 'USER_NODE', ownNode: { host: '127.0.0.1', where: 'LOCAL' as const } };
    const gateway = { ...sepolia.wallet, route: 'GATEWAY_ONLY' as const };
    expect(row({ ...sepolia, livePermissions: 1, chain: ownNode, wallet: gateway }, 'exit').hosting).toBe('SELF');
    expect(row({ ...sepolia, livePermissions: 1, chain: { ...sepolia.chain, local: true, mode: 'LOCAL_MODE' } }, 'exit').hosting).toBe('SELF');
  });

  // Review R1: the in-app Revoke is confirmed in the wallet, which sends it through its own RPC.
  it('the exit kit is no more local than the wallet that sends the revoke', () => {
    const ownNode = { ...sepolia.chain, mode: 'USER_NODE', ownNode: { host: '127.0.0.1', where: 'LOCAL' as const } };
    const rows = independenceCheck({ ...sepolia, livePermissions: 1, chain: ownNode });
    expect(rows.find((r) => r.part === 'wallet')!.hosting).toBe('PARTLY');
    expect(rows.find((r) => r.part === 'exit')!.hosting).toBe('PARTLY');
    expect(independenceSummary(rows)).toBe('2 of 4 run only on this computer.');
  });

  it('a gateway-only wallet on a partly-outside or missing chain is not called an outside service', () => {
    for (const mode of ['HELIOS', 'NONE']) {
      const wallet = row({ ...sepolia, livePermissions: 1, wallet: { ...sepolia.wallet, route: 'GATEWAY_ONLY' }, chain: { ...sepolia.chain, mode } }, 'wallet');
      expect(wallet.now).toContain('not only on this computer');
      expect(wallet.now).not.toContain('outside service');
    }
  });

  it('never counts more parts as local than the chain allows', () => {
    const all = independenceCheck({ ...sepolia, livePermissions: 1, wallet: { ...sepolia.wallet, route: 'GATEWAY_ONLY' } });
    expect(all.filter((r) => r.hosting === 'SELF').map((r) => r.part)).toEqual(['model']);
    expect(independenceSummary(all)).toBe('1 of 4 run only on this computer.');
  });

  it('summarises how many parts run only on this computer', () => {
    expect(independenceSummary(independenceCheck(sepolia))).toBe('2 of 4 run only on this computer.');
  });
});
