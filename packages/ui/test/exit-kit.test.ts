import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { DELEGATION_FRAMEWORK, DELEGATION_MANAGER_V13_ABI, delegationHash, unsignedDelegation } from '@acl/builder';
import { SEPOLIA_CONFIG } from '@acl/config';
import { Vault, type PermissionRecord } from '@acl/orchestrator';
import { defaultProtector } from '@acl/signer';
import { decodeFunctionData, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { revokeKit, sweepRawMatches, sweepValue } from '../src/exit-kit.ts';
import { keyPathFor } from '../src/vault-key.ts';

/**
 * Leaving this app (README "Leaving this app"): the revoke kit carries, for each live permission, the delegation and
 * the exact disableDelegation transaction, so the user can end it from any wallet; and the session key's gas ETH can be
 * returned to the account.
 */

const USER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const OTHER = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const SESSION = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const USDC = getAddress('0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8');

function record(over: Partial<PermissionRecord> & { salt?: bigint } = {}): PermissionRecord {
  const scope = { chain_id: 11155111, delegator: over.account ?? USER, delegate: SESSION, token: USDC, period_amount: 20_000_000n, period_seconds: 86_400, start: 1, expiry: 2_000_000_000, recipient: null };
  const delegation = { ...unsignedDelegation(scope, over.salt ?? 7n), signature: `0x${'ab'.repeat(65)}` as Hex };
  return {
    id: delegationHash(delegation),
    chain_id: 11155111,
    account: USER,
    via: 'TYPED_DATA',
    scope,
    delegation,
    recipient_onchain: true,
    asset: { symbol: 'USDC', decimals: 6 },
    request_id: 'r1',
    status: 'ACTIVE',
    granted_at: '2026-11-20T00:00:00.000Z',
    ...over,
  } as PermissionRecord;
}

describe('the revoke kit', () => {
  it('gives each live permission the disableDelegation call for exactly its delegation, from the account', () => {
    const p = record();
    const kit = revokeKit({ chain_id: 11155111, network: 'sepolia', account: USER, permissions: [p], session: { address: SESSION, balance_wei: '5' } });
    expect(kit.permissions).toHaveLength(1);
    const entry = kit.permissions[0]!;
    expect(entry.revoke.from).toBe(USER);
    expect(entry.revoke.to).toBe(DELEGATION_FRAMEWORK.contracts.DelegationManager);
    expect(entry.revoke.value).toBe('0');
    const decoded = decodeFunctionData({ abi: DELEGATION_MANAGER_V13_ABI, data: entry.revoke.data });
    expect(decoded.functionName).toBe('disableDelegation');
    const d = decoded.args[0] as unknown as PermissionRecord['delegation'];
    expect(delegationHash({ ...d, caveats: [...d.caveats] })).toBe(p.id);
    expect(entry.cast).toContain(entry.revoke.data);
    expect(entry.delegation.salt).toBe('7');
  });

  it('is plain JSON: no bigint, so it saves and reloads as it is', () => {
    const kit = revokeKit({ chain_id: 11155111, network: 'sepolia', account: USER, permissions: [record()], session: null });
    expect(JSON.parse(JSON.stringify(kit))).toEqual(kit);
  });

  it('leaves out revoked and expired permissions, other accounts and other chains', () => {
    const kit = revokeKit({
      chain_id: 11155111,
      network: 'sepolia',
      account: USER,
      permissions: [record({ status: 'REVOKED', salt: 1n }), record({ status: 'EXPIRED', salt: 2n }), record({ account: OTHER, salt: 3n }), record({ chain_id: 31337, salt: 4n }), record({ salt: 5n })],
      session: null,
    });
    expect(kit.permissions.map((p) => p.delegation.salt)).toEqual(['5']);
  });

  it('never carries the session key, only its address', () => {
    const kit = revokeKit({ chain_id: 11155111, network: 'sepolia', account: USER, permissions: [record()], session: { address: SESSION, balance_wei: '5' } });
    expect(Object.keys(kit.session_key!)).toEqual(['address', 'balance_wei', 'note']);
  });
});

describe('returning the session ETH', () => {
  it('sends the balance less a 21,000-gas fee, or nothing when the fee is larger', () => {
    expect(sweepValue(10n ** 16n, 10n ** 9n)).toBe(10n ** 16n - 21_000n * 10n ** 9n);
    expect(sweepValue(21_000n * 10n ** 9n, 10n ** 9n)).toBeNull();
    expect(sweepValue(0n, 1n)).toBeNull();
  });

  it('broadcasts only signed bytes that are exactly that transfer to the account', async () => {
    const key = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const sign = (to: Hex, value: bigint, data: Hex = '0x') => key.signTransaction({ type: 'legacy', chainId: 11155111, to, value, data, nonce: 0, gas: 21_000n, gasPrice: 1n });
    const want = { to: USER, value: 5n, chain_id: 11155111 };
    expect(sweepRawMatches(await sign(USER, 5n), want)).toBe(true);
    expect(sweepRawMatches(await sign(OTHER, 5n), want)).toBe(false);
    expect(sweepRawMatches(await sign(USER, 6n), want)).toBe(false);
    expect(sweepRawMatches(await sign(USER, 5n, '0x01'), want)).toBe(false);
    expect(sweepRawMatches('0xdead', want)).toBe(false);
  });
});

describe('pnpm exit:kit CLI (F-03)', () => {
  const CLI = resolve(import.meta.dirname, '..', 'scripts', 'exit-kit.ts');
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function tmpDir() {
    const d = mkdtempSync(join(tmpdir(), 'exit-kit-cli-'));
    dirs.push(d);
    return d;
  }

  const execFileAsync = promisify(execFile);
  async function runCliAsync(args: string[]) {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
        encoding: 'utf8',
        env: { ...process.env, ACL_VAULT: '' },
      });
      return { code: 0, out: `${stdout}${stderr}` };
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string };
      return { code: err.code ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
    }
  }

  it('refuses a chain the app does not use (R2), before touching any file', async () => {
    const dir = tmpDir();
    for (const chain of [['--chain-id', '1'], ['--network', 'mainnet']]) {
      const r = await runCliAsync(['sweep', ...chain, '--vault', join(dir, 'v.db'), '--account', USER]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/refused: chain 1 is not one this app uses|unknown --network/);
    }
    expect(existsSync(join(dir, 'v.db'))).toBe(false);
  });

  it('exports a revoke kit matching revokeKit() without starting the UI server, and never creates missing files', async () => {
    const dir = tmpDir();
    const missing = await runCliAsync(['export', '--vault', join(dir, 'missing.db'), '--account', USER]);
    expect(missing.code).toBe(2);
    expect(readdirSync(dir)).toEqual([]);

    const vaultPath = join(dir, 'vault.db');
    const vaultKey = randomBytes(32);
    writeFileSync(keyPathFor(vaultPath), `${defaultProtector().protect(vaultKey)}\n`);
    const v = new Vault({ path: vaultPath, keyHex: vaultKey.toString('hex') });
    const p = record();
    v.permissions.add({
      chain_id: p.chain_id,
      account: p.account,
      via: p.via,
      scope: p.scope,
      delegation: p.delegation,
      recipient_onchain: p.recipient_onchain,
      asset: p.asset,
      request_id: p.request_id,
    });
    const list = v.permissions.list(11155111, USER, 1_700_000_000);
    v.close();

    const sessPriv = randomBytes(32);
    const sessAddr = privateKeyToAccount(`0x${sessPriv.toString('hex')}`).address;
    writeFileSync(`${vaultPath}.session-key.11155111.${USER.toLowerCase()}`, `${defaultProtector().protect(sessPriv)}\n`);

    const outFile = join(dir, 'revoke-kit.json');
    const res = await runCliAsync(['export', '--vault', vaultPath, '--chain-id', '11155111', '--account', USER, '--out', outFile]);
    expect(res.code, res.out).toBe(0);

    const exported = JSON.parse(readFileSync(outFile, 'utf8'));
    const expected = revokeKit({
      chain_id: 11155111,
      network: SEPOLIA_CONFIG.name,
      account: USER,
      permissions: list,
      session: { address: sessAddr, balance_wei: null },
    });
    expect({ ...exported, created_at: 'fixed' }).toEqual({ ...expected, created_at: 'fixed' });
  }, 60_000);

  it('sweep refuses any destination other than the bound owner and succeeds for the bound owner', async () => {
    const dir = tmpDir();
    const vaultPath = join(dir, 'vault.db');
    const sessPriv = randomBytes(32);
    writeFileSync(`${vaultPath}.session-key.11155111.${USER.toLowerCase()}`, `${defaultProtector().protect(sessPriv)}\n`);

    const refused = await runCliAsync(['sweep', '--vault', vaultPath, '--chain-id', '11155111', '--account', USER, '--to', OTHER, '--rpc-url', 'http://127.0.0.1:1']);
    expect(refused.code).toBe(2);
    expect(refused.out).toMatch(/bound owner/i);

    let sentRaw: Hex | null = null;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const one = (rpc: any) => {
          const result =
            rpc.method === 'eth_chainId' ? '0xaa36a7'
            : rpc.method === 'eth_getBalance' ? `0x${(10n ** 16n).toString(16)}`
            : rpc.method === 'eth_gasPrice' ? `0x${(10n ** 9n).toString(16)}`
            : rpc.method === 'eth_getTransactionCount' ? '0x0'
            : rpc.method === 'eth_sendRawTransaction' ? ((sentRaw = rpc.params[0]), `0x${'cc'.repeat(32)}`)
            : null;
          return { jsonrpc: '2.0', id: rpc.id, result };
        };
        const parsed = JSON.parse(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    servers.push(server);
    const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const ok = await runCliAsync(['sweep', '--vault', vaultPath, '--chain-id', '11155111', '--account', USER, '--rpc-url', rpcUrl]);
    expect(ok.code, ok.out).toBe(0);
    const parsed = JSON.parse(ok.out);
    expect(parsed.to).toBe(USER);
    expect(parsed.tx_hash).toBe(`0x${'cc'.repeat(32)}`);
    expect(sentRaw).not.toBeNull();
    expect(sweepRawMatches(sentRaw!, { to: USER, value: BigInt(parsed.value_wei), chain_id: 11155111 })).toBe(true);
  }, 60_000);
});
