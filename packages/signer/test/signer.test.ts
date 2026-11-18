import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADDR, fixtures, type UnsignedPayload } from '@acl/interfaces';
import { createPublicClient, http, parseEther, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress, toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { MetaMaskAdapter, SessionKeyAdapter, SignerError, signAndVerify, type Eip1193, type PolicySnapshot, type SignerAdapter, type SignerErrorCode } from '../src/index.ts';
import { AnvilTestSigner } from '../src/anvil-test-signer.ts';

const SEPOLIA = 11155111;
const HASH = `0x${'12'.repeat(32)}` as Hex;
const DIGEST = `0x${'ab'.repeat(32)}` as Hex;
const TX: UnsignedPayload = { kind: 'TX', chain_id: SEPOLIA, from: ADDR.user, calls: [{ to: ADDR.alice, value: '50000000000000000', data: '0x' }] };
const TYPED_DATA = {
  domain: { name: 'Test', chainId: SEPOLIA, verifyingContract: ADDR.usdc },
  types: { Mail: [{ name: 'contents', type: 'string' }] },
  primaryType: 'Mail',
  message: { contents: 'hello' },
};

const request = (payload: UnsignedPayload, policy_snapshot?: PolicySnapshot) => ({ request_id: 'req-1', payload, approval_digest: DIGEST, ...(policy_snapshot ? { policy_snapshot, render_model: fixtures.renderT1() } : {}) });

/** A wallet that answers from a table and records what it was asked. */
function wallet(answers: Record<string, unknown>, chainId = SEPOLIA, accounts: string[] = [ADDR.user]) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const provider: Eip1193 = {
    async request(args) {
      calls.push(args);
      if (args.method === 'eth_chainId') return toHex(chainId);
      if (args.method === 'eth_accounts') return accounts;
      const a = answers[args.method];
      if (a instanceof Error) throw a;
      if (typeof a === 'function') return (a as (p: unknown) => unknown)(args.params);
      return a;
    },
  };
  return { provider, calls, sent: () => calls.filter((c) => c.method !== 'eth_chainId' && c.method !== 'eth_accounts' && c.method !== 'wallet_getCapabilities') };
}
const refuses = async (p: Promise<unknown>, code: SignerErrorCode) => expect(p).rejects.toMatchObject({ code });
const atomic = (status: string, chainId = SEPOLIA) => ({ [toHex(chainId)]: { atomic: { status } } });
const walletError = (code: number, message = 'secret wallet detail') => Object.assign(new Error(message), { code });

describe('MetaMask adapter', () => {
  it('sends a TX with hex value and the chain id', async () => {
    const w = wallet({ eth_sendTransaction: HASH });
    expect(await new MetaMaskAdapter(w.provider).sign(request(TX))).toEqual({ status: 'SUBMITTED', kind: 'TX', tx_hash: HASH });
    expect(w.sent()).toEqual([{ method: 'eth_sendTransaction', params: [{ from: ADDR.user, chainId: toHex(SEPOLIA), to: ADDR.alice, value: toHex(50000000000000000n), data: '0x' }] }]);
  });

  it('refuses to sign when the wallet is on another chain, and sends nothing', async () => {
    const w = wallet({ eth_sendTransaction: HASH }, 1);
    await refuses(new MetaMaskAdapter(w.provider).sign(request(TX)), 'WRONG_CHAIN');
    expect(w.sent()).toEqual([]);
  });

  it('refuses to sign a payload from an account MetaMask is not connected with, and sends nothing', async () => {
    // Otherwise MetaMask rejects eth_sendTransaction without a prompt and the user only sees a generic wallet error.
    const w = wallet({ eth_sendTransaction: HASH }, SEPOLIA, [ADDR.alice]);
    await refuses(new MetaMaskAdapter(w.provider).sign(request(TX)), 'ACCOUNT_MISMATCH');
    expect(w.sent()).toEqual([]);
  });

  it('matches the account case-insensitively', async () => {
    const w = wallet({ eth_sendTransaction: HASH }, SEPOLIA, [ADDR.user.toLowerCase()]);
    expect(await new MetaMaskAdapter(w.provider).sign(request(TX))).toEqual({ status: 'SUBMITTED', kind: 'TX', tx_hash: HASH });
  });

  it.each(['supported', 'ready'])('sends a batch atomically when the wallet reports %s', async (status) => {
    const w = wallet({ wallet_getCapabilities: atomic(status), wallet_sendCalls: { id: 'bundle-1' } });
    const p = fixtures.payloadBatch();
    expect(await new MetaMaskAdapter(w.provider).sign(request(p))).toEqual({ status: 'SUBMITTED', kind: 'CALLS', calls_id: 'bundle-1' });
    const [sent] = w.sent();
    expect(sent?.method).toBe('wallet_sendCalls');
    expect((sent?.params as Array<{ atomicRequired: boolean; calls: unknown[] }>)[0]).toMatchObject({ atomicRequired: true, version: '2.0.0', chainId: toHex(SEPOLIA), calls: expect.any(Array) });
    expect(((sent?.params as Array<{ calls: unknown[] }>)[0]!).calls).toHaveLength(3);
  });

  it('leaves out the empty data of a plain ETH transfer in a batch, which MetaMask rejects as invalid', async () => {
    const w = wallet({ wallet_getCapabilities: atomic('supported'), wallet_sendCalls: { id: 'bundle-1' } });
    const p = fixtures.payloadBatch();
    const withTransfer = { ...p, calls: [p.calls[0]!, { to: p.calls[1]!.to, value: '1', data: '0x' }, p.calls[2]!] } as typeof p;
    await new MetaMaskAdapter(w.provider).sign(request(withTransfer));
    const calls = ((w.sent()[0]?.params as Array<{ calls: Array<Record<string, unknown>> }>)[0]!).calls;
    expect(calls[1]).toEqual({ to: p.calls[1]!.to, value: '0x1' });
    expect(calls[0]).toHaveProperty('data', p.calls[0]!.data);
  });

  it.each<[string, Record<string, unknown>]>([
    ['reports unsupported', { wallet_getCapabilities: atomic('unsupported') }],
    ['reports nothing for this chain', { wallet_getCapabilities: atomic('ready', 1) }],
    ['does not know the method', { wallet_getCapabilities: walletError(-32601) }],
  ])('never sends a batch non-atomically when the wallet %s', async (_, answers) => {
    const w = wallet({ ...answers, wallet_sendCalls: { id: 'x' } });
    expect(await new MetaMaskAdapter(w.provider).sign(request(fixtures.payloadBatch()))).toEqual({ status: 'ATOMIC_UNSUPPORTED', capability: 'unsupported' });
    expect(w.sent()).toEqual([]);
  });

  it('reports the mined hashes of a batch for K6', async () => {
    const w = wallet({ wallet_getCallsStatus: { status: 200, receipts: [{ transactionHash: HASH }, { transactionHash: 'junk' }] } });
    expect(await new MetaMaskAdapter(w.provider).callsStatus('bundle-1')).toEqual({ status: 200, tx_hashes: [HASH] });
  });

  describe('typed data', () => {
    const owner = privateKeyToAccount(generatePrivateKey());
    const payload: UnsignedPayload = { kind: 'TYPED_DATA', chain_id: SEPOLIA, from: owner.address, typed_data: TYPED_DATA };
    const signWith = (signer: typeof owner) => signer.signTypedData(TYPED_DATA as Parameters<typeof signer.signTypedData>[0]);
    /** MetaMask connected with the owner, the account the typed data is from. */
    const ownerWallet = (answers: Record<string, unknown>) => wallet(answers, SEPOLIA, [owner.address]);

    it('accepts a signature that recovers to the user', async () => {
      const signature = await signWith(owner);
      const w = ownerWallet({ eth_signTypedData_v4: signature });
      expect(await new MetaMaskAdapter(w.provider).sign(request(payload))).toEqual({ status: 'SIGNED', kind: 'TYPED_DATA', signature });
      expect(w.sent()).toEqual([{ method: 'eth_signTypedData_v4', params: [owner.address, JSON.stringify(TYPED_DATA)] }]);
    });

    it('refuses a signature from anyone else', async () => {
      const w = ownerWallet({ eth_signTypedData_v4: await signWith(privateKeyToAccount(generatePrivateKey())) });
      await refuses(new MetaMaskAdapter(w.provider).sign(request(payload)), 'SIGNATURE_MISMATCH');
    });

    it('refuses a malformed signature', async () => {
      await refuses(new MetaMaskAdapter(ownerWallet({ eth_signTypedData_v4: '0x1234' }).provider).sign(request(payload)), 'SIGNATURE_MISMATCH');
    });
  });

  describe('ERC-7715 permission request (session permissions)', () => {
    const SESSION = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
    const DM = '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3';
    const permissionRequest = {
      chainId: toHex(SEPOLIA), from: ADDR.user, to: SESSION,
      permission: { type: 'erc20-token-periodic' as const, isAdjustmentAllowed: false as const, data: { tokenAddress: ADDR.usdc, periodAmount: '0x1312d00', periodDuration: 86400, startTime: 1800000000, justification: 'x' } },
      rules: [{ type: 'expiry' as const, data: { timestamp: 1802592000 } }],
    };
    const payload: UnsignedPayload = { kind: 'PERMISSION_REQUEST', chain_id: SEPOLIA, from: ADDR.user, request: permissionRequest, recipient: null };
    const CONTEXT = `0x${'00'.repeat(31)}20${'00'.repeat(32)}` as Hex;

    it('asks MetaMask for exactly the approved request and returns the context it grants', async () => {
      const w = wallet({ wallet_requestExecutionPermissions: [{ ...permissionRequest, context: CONTEXT, delegationManager: DM, dependencies: [] }] });
      expect(await new MetaMaskAdapter(w.provider).sign(request(payload))).toEqual({ status: 'GRANTED', kind: 'PERMISSION', context: CONTEXT, delegation_manager: DM });
      expect(w.sent()).toEqual([{ method: 'wallet_requestExecutionPermissions', params: [permissionRequest] }]);
    });

    it.each([
      ['no answer', null],
      ['two permissions', [{ context: CONTEXT, delegationManager: DM }, { context: CONTEXT, delegationManager: DM }]],
      ['a malformed context', [{ context: 'nope', delegationManager: DM }]],
      ['no delegation manager', [{ context: CONTEXT }]],
      ['an account still to be deployed', [{ context: CONTEXT, delegationManager: DM, dependencies: [{ factory: DM, factoryData: '0x01' }] }]],
    ])('refuses %s', async (_, answer) => {
      await refuses(new MetaMaskAdapter(wallet({ wallet_requestExecutionPermissions: answer }).provider).sign(request(payload)), 'WALLET_ERROR');
    });

    it('a decline in MetaMask is a rejection', async () => {
      expect(await new MetaMaskAdapter(wallet({ wallet_requestExecutionPermissions: walletError(4001) }).provider).sign(request(payload))).toEqual({ status: 'REJECTED' });
    });

    it('the Anvil test signer never handles a wallet request', async () => {
      await refuses(new AnvilTestSigner(wallet({}, 31337).provider).sign(request({ ...payload, chain_id: 31337, request: { ...permissionRequest, chainId: toHex(31337) } })), 'UNSUPPORTED_KIND');
    });
  });

  it('reports a user rejection as an outcome', async () => {
    expect(await new MetaMaskAdapter(wallet({ eth_sendTransaction: walletError(4001) }).provider).sign(request(TX))).toEqual({ status: 'REJECTED' });
  });

  it('keeps wallet error text out of the message, and only in a capped one-line detail', async () => {
    const msg = `The requested account and/or method has not been authorized by the user.\n${'x'.repeat(300)}`;
    const err = await new MetaMaskAdapter(wallet({ eth_sendTransaction: walletError(4100, msg) }).provider).sign(request(TX)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignerError);
    expect((err as Error).message).toBe('WALLET_ERROR');
    const detail = (err as SignerError).detail!;
    expect(detail.startsWith('4100 — The requested account and/or method has not been authorized by the user. x')).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(210);
  });

  it.each([['eth_sendTransaction', 'not-a-hash', TX], ['wallet_sendCalls', { id: '' }, fixtures.payloadBatch()]] as const)('refuses a malformed answer from %s', async (method, answer, payload) => {
    await refuses(new MetaMaskAdapter(wallet({ [method]: answer, wallet_getCapabilities: atomic('ready') }).provider).sign(request(payload)), 'WALLET_ERROR');
  });
});

describe('session key adapter', () => {
  const sessionAccount = privateKeyToAccount(generatePrivateKey());
  const OK: PolicySnapshot = { status: 'ALLOW_AUTO', within_delegation_scope: true };
  const call = TX.kind === 'TX' ? TX.calls[0]! : undefined!;
  const signed = (over: { to?: Hex; value?: bigint; chainId?: number } = {}) =>
    sessionAccount.signTransaction({ type: 'legacy', chainId: over.chainId ?? SEPOLIA, to: over.to ?? (call.to as Hex), value: over.value ?? BigInt(call.value), nonce: 0, gas: 21000n, gasPrice: 1n });
  function setup(raw_tx: Hex) {
    const asked: unknown[][] = [];
    const client = { signRedemption: async (...args: unknown[]) => (asked.push(args), { raw_tx }) };
    const w = wallet({ eth_sendRawTransaction: HASH, eth_getTransactionCount: '0x3', eth_estimateGas: '0x5208', eth_gasPrice: '0x1' });
    return { asked, w, adapter: new SessionKeyAdapter(client, w.provider) };
  }

  it('asks the signer process with payload, digest, policy, render model and the tx fields from the node, then broadcasts', async () => {
    const raw = await signed();
    const { adapter, asked, w } = setup(raw);
    expect(await adapter.sign(request(TX, OK))).toEqual({ status: 'SUBMITTED', kind: 'TX', tx_hash: HASH, raw_tx: raw });
    expect(asked).toEqual([[{ payload: TX, approval_digest: DIGEST, policy_snapshot: OK, render_model: fixtures.renderT1(), tx: { nonce: 3, gas: '25200', gas_price: '1' } }]]);
    expect(w.sent().at(-1)).toEqual({ method: 'eth_sendRawTransaction', params: [raw] });
  });

  it.each<[string, PolicySnapshot | undefined]>([
    ['no policy snapshot', undefined],
    ['a verdict that is not ALLOW_AUTO', { status: 'REQUIRE_CONFIRM', within_delegation_scope: true }],
    ['a request outside the delegation scope', { status: 'ALLOW_AUTO', within_delegation_scope: false }],
  ])('refuses %s without contacting the signer', async (_, snapshot) => {
    const { adapter, asked } = setup(await signed());
    await refuses(adapter.sign(request(TX, snapshot)), 'POLICY_REFUSED');
    expect(asked).toEqual([]);
  });

  it.each<[string, { to?: Hex; value?: bigint; chainId?: number }]>([
    ['recipient', { to: ADDR.attacker as Hex }],
    ['amount', { value: parseEther('5') }],
    ['chain', { chainId: 1 }],
  ])('does not broadcast signed bytes with a different %s', async (_, over) => {
    const { adapter, w } = setup(await signed(over));
    await refuses(adapter.sign(request(TX, OK)), 'PAYLOAD_MISMATCH');
    expect(w.sent().filter((c) => c.method === 'eth_sendRawTransaction')).toEqual([]);
  });

  it('refuses garbage instead of broadcasting it', async () => {
    const { adapter, w } = setup('0xdeadbeef');
    await refuses(adapter.sign(request(TX, OK)), 'PAYLOAD_MISMATCH');
    expect(w.sent().filter((c) => c.method === 'eth_sendRawTransaction')).toEqual([]);
  });

  it('only handles single redemption transactions', async () => {
    const { adapter } = setup(await signed());
    await refuses(adapter.sign(request(fixtures.payloadBatch(), OK)), 'UNSUPPORTED_KIND');
  });
});

describe('AnvilTestSigner guards', () => {
  const ANVIL_0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const onAnvil: UnsignedPayload = { kind: 'TX', chain_id: 31337, from: ANVIL_0, calls: [{ to: ADDR.alice, value: '1000', data: '0x' }] };
  const node = (chainId = 31337) => wallet({ eth_getTransactionCount: '0x0', eth_estimateGas: '0x5208', eth_gasPrice: '0x1', eth_sendRawTransaction: HASH }, chainId);

  it('signs for a public test account and returns the raw bytes', async () => {
    const w = node();
    const out = await new AnvilTestSigner(w.provider).sign(request(onAnvil));
    expect(out).toMatchObject({ status: 'SUBMITTED', kind: 'TX', tx_hash: HASH });
    const raw = (out as { raw_tx: Hex }).raw_tx;
    expect(await recoverTransactionAddress({ serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'] })).toBe(ANVIL_0);
    expect(parseTransaction(raw)).toMatchObject({ to: ADDR.alice.toLowerCase(), value: 1000n, chainId: 31337 });
  });

  it.each([1, SEPOLIA, 8453])('refuses a payload for chain %i and signs nothing', async (chain_id) => {
    const w = node();
    await refuses(new AnvilTestSigner(w.provider).sign(request({ ...onAnvil, chain_id } as UnsignedPayload)), 'WRONG_CHAIN');
    expect(w.calls).toEqual([]);
  });

  it('refuses a node that is not chain 31337, even if the payload says it is', async () => {
    const w = node(SEPOLIA);
    await refuses(new AnvilTestSigner(w.provider).sign(request(onAnvil)), 'WRONG_CHAIN');
    expect(w.sent()).toEqual([]);
  });

  it('refuses any account that is not a public test account', async () => {
    const w = node();
    const payload = { ...onAnvil, from: privateKeyToAccount(generatePrivateKey()).address } as UnsignedPayload;
    await refuses(new AnvilTestSigner(w.provider).sign(request(payload)), 'NOT_A_TEST_ACCOUNT');
    expect(w.sent()).toEqual([]);
  });

  it('never sends a batch from a plain account, one call at a time or otherwise', async () => {
    const w = node();
    const batch: UnsignedPayload = { kind: 'BATCH', chain_id: 31337, from: ANVIL_0, atomic_required: true, calls: [{ to: ADDR.alice, value: '1', data: '0x' }] };
    await refuses(new AnvilTestSigner(w.provider).sign(request(batch)), 'UNSUPPORTED_KIND');
    // It may read the account's code (to see whether it is a smart account); it sends nothing.
    expect(w.sent().filter((r) => r.method !== 'eth_getCode')).toEqual([]);
  });

  it('signs typed data for a test account', async () => {
    const typed = { ...TYPED_DATA, domain: { ...TYPED_DATA.domain, chainId: 31337 } };
    const out = await new AnvilTestSigner(node().provider).sign(request({ kind: 'TYPED_DATA', chain_id: 31337, from: ANVIL_0, typed_data: typed }));
    const signature = (out as { signature: Hex }).signature;
    expect(await recoverTypedDataAddress({ ...typed, signature } as unknown as Parameters<typeof recoverTypedDataAddress>[0])).toBe(ANVIL_0);
  });
});

describe('test-build flag', () => {
  const pkg = new URL('..', import.meta.url);
  const cwd = fileURLToPath(pkg);
  const load = (args: string[]) =>
    spawnSync(process.execPath, [...args, '--input-type=module', '-e', `const m = await import('@acl/signer/anvil-test'); try { new m.AnvilTestSigner({ request: async () => '0x7a69' }); console.log('CONSTRUCTED'); } catch (e) { console.log(e.code); }`], { cwd, encoding: 'utf8' });

  it('without the flag, the package gives a signer that cannot be built', () => {
    expect(load([]).stdout.trim()).toBe('NOT_A_TEST_BUILD');
  }, 120_000);

  it('with the flag, the real signer loads', () => {
    expect(load(['--conditions=acl-test-build']).stdout.trim()).toBe('CONSTRUCTED');
  }, 120_000);

  it('no product file imports the test signer or holds its mnemonic', () => {
    const src = new URL('src/', pkg);
    for (const file of readdirSync(src).filter((f) => f !== 'anvil-test-signer.ts')) {
      const text = readFileSync(new URL(file, src), 'utf8');
      expect(text, file).not.toMatch(/from '[^']*anvil-test-signer/);
      expect(text, file).not.toContain('test test test');
    }
  });

  it('the main entry does not expose it', async () => {
    expect(Object.keys(await import('../src/index.ts'))).not.toContain('AnvilTestSigner');
  });
});

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;

describe.skipIf(!hasAnvil)('AnvilTestSigner on a real Anvil', () => {
  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });

  it('T1: Alice receives exactly 0.05 ETH', async () => {
    const port = await freePort();
    const child: ChildProcess = spawn('anvil', ['--port', String(port), '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
    try {
      const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}`) });
      await expect.poll(() => client.getChainId().catch(() => 0), { timeout: 30_000, interval: 200 }).toBe(31337);
      const alice = ADDR.alice as Hex;
      const before = await client.getBalance({ address: alice });
      const amount = parseEther('0.05');
      const payload: UnsignedPayload = { kind: 'TX', chain_id: 31337, from: ADDR.user, calls: [{ to: alice, value: amount.toString(), data: '0x' }] };
      const out = await new AnvilTestSigner(client as unknown as Eip1193).sign(request(payload));
      if (out.status !== 'SUBMITTED' || out.kind !== 'TX') throw new Error('not submitted');
      const receipt = await client.waitForTransactionReceipt({ hash: out.tx_hash });
      expect(receipt.status).toBe('success');
      expect((await client.getBalance({ address: alice })) - before).toBe(amount);
    } finally {
      child.kill();
    }
  }, 120_000);
});

describe('signAndVerify (K6 hook)', () => {
  const fixed = (outcome: Awaited<ReturnType<SignerAdapter['sign']>>): SignerAdapter => ({ kind: 'MetaMask', sign: async () => outcome });
  const sent = { status: 'SUBMITTED', kind: 'TX', tx_hash: HASH } as const;

  it('runs K6 on what was sent', async () => {
    const seen: unknown[] = [];
    const r = await signAndVerify(fixed(sent), request(TX), async (p, o) => (seen.push(p, o), true));
    expect(r).toEqual({ outcome: sent, post_verified: true });
    expect(seen).toEqual([TX, sent]);
  });

  it('reports a K6 mismatch', async () => {
    expect((await signAndVerify(fixed(sent), request(TX), async () => false)).post_verified).toBe(false);
  });

  it('treats a K6 hook that throws as a failed check', async () => {
    expect((await signAndVerify(fixed(sent), request(TX), async () => { throw new Error('rpc down'); })).post_verified).toBe(false);
  });

  it.each([[{ status: 'REJECTED' }], [{ status: 'ATOMIC_UNSUPPORTED', capability: 'unsupported' }], [{ status: 'SIGNED', kind: 'TYPED_DATA', signature: HASH }]] as const)('skips K6 when nothing went on-chain: %o', async (outcome) => {
    let ran = false;
    const r = await signAndVerify(fixed(outcome), request(TX), async () => (ran = true));
    expect(r.post_verified).toBeNull();
    expect(ran).toBe(false);
  });
});
