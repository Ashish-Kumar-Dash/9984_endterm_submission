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
    // A hosted node never makes it 4 of 4.
    expect(independenceSummary(independenceCheck({ ...sepolia, chain: { ...sepolia.chain, mode: 'USER_NODE', ownNode: { host: 'sepolia.infura.io', where: 'REMOTE' } }, wallet: { ...sepolia.wallet, route: 'GATEWAY_ONLY' } }))).toBe('3 of 4 run only on this computer.');
  });

  it("MetaMask's own RPC is partly outside until the strict gateway route is on; a test account and a local chain are not", () => {
    const def = row(sepolia, 'wallet');
    expect(def.hosting).toBe('PARTLY');
    expect(def.remove).toContain('http://127.0.0.1:8545');
    expect(row({ ...sepolia, wallet: { ...sepolia.wallet, route: 'GATEWAY_ONLY' } }, 'wallet')).toMatchObject({ hosting: 'SELF', remove: null });
    expect(row({ ...sepolia, wallet: { ...sepolia.wallet, kind: 'anvil-test' } }, 'wallet').hosting).toBe('SELF');
    expect(row({ ...sepolia, chain: { ...sepolia.chain, local: true } }, 'wallet').now).toContain('local Anvil chain');
  });

  it('the exit kit asks for the revoke kit only while a permission is live', () => {
    expect(row(sepolia, 'exit')).toMatchObject({ hosting: 'SELF', remove: null });
    const live = row({ ...sepolia, livePermissions: 2 }, 'exit');
    expect(live.now).toContain('2 live session permissions');
    expect(live.now).toContain('Save revoke kit');
    expect(live.remove).toContain('cast send');
  });

  it('summarises how many parts run only on this computer', () => {
    expect(independenceSummary(independenceCheck(sepolia))).toBe('2 of 4 run only on this computer.');
  });
});
