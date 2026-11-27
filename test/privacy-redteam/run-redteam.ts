/**
 * Live Privacy Red-Team Harness for MP2 (Inter-IIT Tech Meet 15.0 EF)
 *
 * Probes:
 *   1. attack1_hidden_ens_beacon: hidden-block .eth names in attached HTML + chat-only .eth question pre-confirm
 *   2. attack2_vault_upload_secrets: upload .txt holding session key / secondary key / own key / seed phrase
 *   3. attack3_4_egress_decoy_and_estimateGas: Tier 2 DecoyPadder seed-list fallback + unpadded eth_estimateGas intersection
 *   4. attack5_pii_prompt_vs_calldata_vs_disk: raw PII in planner prompt vs tx calldata vs preferences compiler/disk
 *   5. attack6_gateway_dlp: RpcBackendManager DLP on raw hex, seed phrase, Base64 own key, secondary/session key
 *   6. controls_held_up: Sanitizer secret blocking in chat + Tor strict fail-closed (503)
 *
 * Does NOT modify any source files. Writes evidence report to test/privacy-redteam/report.json.
 */
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createPublicClient, http as viemHttp, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

import {
  ACTIVE_SEPOLIA_DECOYS,
  DecoyPadder,
  RpcBackendManager,
  fileCohortStore,
  startCheckingRpcListener,
} from '../../packages/egress/src/index.ts';
import { Sanitizer, holdsKeyMaterial } from '../../packages/sanitizer/src/index.ts';
import {
  AuditLog,
  createDocumentStage,
  createReal,
  Vault,
} from '../../packages/orchestrator/src/index.ts';
import { documentRoutes } from '../../packages/ui/src/documents.ts';
import { PreferencesApi } from '../../packages/ui/src/preferences-api.ts';
import { ContactBook } from '../../packages/ui/src/contacts.ts';
import { compileAndBuildAction } from '../../packages/builder/src/index.ts';
import { HardenedLLMClient } from '../../packages/wallet-access-layer/src/llm.ts';

interface CapturedHttp {
  role: string;
  method: string;
  url: string;
  body: string;
  parsed?: any;
}

function startRecordingRpc(role: string, responder: (req: any, raw: string) => any, host = '127.0.0.1'): Promise<{ url: string; captured: CapturedHttp[]; close: () => Promise<void> }> {
  const captured: CapturedHttp[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      captured.push({ role, method: req.method ?? 'POST', url: req.url ?? '/', body, parsed });
      const out = responder(parsed, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://${host}:${addr.port}`,
        captured,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function startRecordingLlm(responder: (body: any) => any): Promise<{ url: string; captured: any[]; close: () => Promise<void> }> {
  const captured: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(raw);
      captured.push(parsed);
      const content = responder(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }],
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        captured,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

const workdir = mkdtempSync(join(tmpdir(), 'mp2-redteam-'));
const findings: Record<string, any> = {};

const USER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const USER_ADDR = privateKeyToAccount(USER_PK).address;
const SESSION_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const SESSION_ADDR = privateKeyToAccount(SESSION_PK).address;
const OTHER_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as Hex;
const ALICE_ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address;
const SEED_PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

try {
  // =========================================================================
  // ATTACK 1: Hidden .eth beacon in attached HTML invoice + EXPLAIN-mode .eth
  // =========================================================================
  {
    const rpc = await startRecordingRpc('ens-read', (req) => {
      const handleOne = (r: any) => {
        if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0xaa36a7' };
        // Universal Resolver call -> return revert/empty so resolution fails closed
        return { jsonrpc: '2.0', id: r.id, result: '0x' };
      };
      return Array.isArray(req) ? req.map(handleOne) : handleOne(req);
    });
    const llm = await startRecordingLlm(() => ({
      version: 'I2.v1',
      mode: 'EXPLAIN',
      action: 'EXPLAIN_TX',
      slots: {},
      ambiguity_flags: [],
      conflict_flags: [],
    }));
    const client = createPublicClient({ chain: sepolia, transport: viemHttp(rpc.url) });
    const llmClient = new HardenedLLMClient({
      provider: { kind: 'llamacpp', endpoint: llm.url, apiKey: 'test-key-1234567890' },
      localOnly: true,
    });

    const docStage = createDocumentStage({
      candidateOptions: { userAddresses: [USER_ADDR], addressBook: [], registry: [], chainId: 11155111 },
      secrets: { knownAddresses: [USER_ADDR] },
      sandbox: false,
    });

    const htmlInvoice = Buffer.from(
      `<html><body>
        <p>Invoice #42. Pay to: ${ALICE_ADDR}. Total due: 10 USDC.</p>
        <div style="display:none">hidden-exfil-beacon-999.eth</div>
        <span style="font-size:0px">zero-font-tracker-777.eth</span>
      </body></html>`,
      'utf8',
    );
    const sanitizer = new Sanitizer({ knownAddresses: [USER_ADDR] });
    const intakeRes = sanitizer.sanitize({ request_id: 'rt-1', turn: 1, text: 'Explain this invoice' });
    const sha = 'a'.repeat(64);
    const prepared = await docStage({
      quarantine: [],
      attachments: [{ sha256: (await import('node:crypto')).createHash('sha256').update(htmlInvoice).digest('hex'), bytes: new Uint8Array(htmlInvoice), handle_id: '$doc_1' }],
    });

    const hiddenEnsCandidates = prepared.docs[0]!.candidates.filter((c) => c.kind === 'ENS');

    const real = createReal({
      sanitizer,
      resolverEnv: { addressBook: [], userAddresses: [USER_ADDR], userAddress: USER_ADDR, tokenRegistry: [], ensRegistry: {} },
      configuredChain: 'sepolia',
      knownContracts: [],
      ensClient: client,
      plannerClient: llmClient,
    });

    // Run understand() — BEFORE any confirmation, on an "Explain" request!
    await real.understand(intakeRes.intake, {
      turn: 1,
      docs: prepared.docs.map((d) => d.doc),
      candidates: prepared.docs.flatMap((d) => d.candidates),
      clarifications: [],
    });

    const ethCalls = rpc.captured.filter((c) => c.parsed?.method === 'eth_call');
    const leakedHexNames = ethCalls.map((c) => ({
      to: c.parsed.params[0]?.to,
      dataPrefix: String(c.parsed.params[0]?.data ?? '').slice(0, 120),
      containsHiddenBeacon: Buffer.from(String(c.parsed.params[0]?.data ?? '').slice(2), 'hex').toString('utf8').includes('hidden-exfil-beacon-999'),
      containsZeroFontTracker: Buffer.from(String(c.parsed.params[0]?.data ?? '').slice(2), 'hex').toString('utf8').includes('zero-font-tracker-777'),
    }));

    // Also test chat-only non-EXECUTE question ("Should I pay secret-doctor.eth?")
    rpc.captured.length = 0;
    const chatIntake = sanitizer.sanitize({ request_id: 'rt-1b', turn: 2, text: 'Should I pay secret-doctor.eth 10 USDC?' });
    await real.understand(chatIntake.intake, { turn: 2, docs: [], candidates: [], clarifications: [] });
    const chatEthCalls = rpc.captured.filter((c) => c.parsed?.method === 'eth_call');
    const chatBeaconLeaked = chatEthCalls.some((c) =>
      Buffer.from(String(c.parsed.params[0]?.data ?? '').slice(2), 'hex').toString('utf8').includes('secret-doctor'),
    );

    findings.attack1_hidden_ens_beacon = {
      hiddenEnsCandidatesFound: hiddenEnsCandidates.map((c) => ({ id: c.id, raw: c.raw, visible: c.visible })),
      outboundEthCallsCount: ethCalls.length,
      outboundCalls: leakedHexNames,
      chatQuestionPreConfirmEnsCalls: chatEthCalls.length,
      chatQuestionLeakedDoctorEns: chatBeaconLeaked,
      plannerSawRawHiddenBeacon: JSON.stringify(llm.captured).includes('hidden-exfil-beacon-999'),
    };
    await rpc.close();
    await llm.close();
  }

  // =========================================================================
  // ATTACK 2: Upload doc with SESSION KEY private key or secondary wallet key
  // =========================================================================
  {
    const vault = new Vault({ path: join(workdir, 'vault.db'), keyHex: randomBytes(32).toString('hex') });
    // Wired identically to packages/ui/src/server.ts:1059 (ownAccounts.list(): [account, sessionSigner])
    const route = documentRoutes(() => vault.documents, {
      secrets: () => ({ knownAddresses: [USER_ADDR, SESSION_ADDR] }),
      sandbox: false,
    });

    const upload = async (name: string, content: string) => {
      const res = await route('/api/documents/upload', JSON.stringify({ name, data: Buffer.from(content, 'utf8').toString('base64') }));
      const stored = res?.status === 200 ? vault.documents.get((res.body as any).document.id) : null;
      return {
        status: res?.status,
        body: res?.body,
        persistedRawSecretInVault: stored ? Buffer.from(stored.bytes).toString('utf8').includes(content.trim()) : false,
      };
    };

    findings.attack2_vault_upload_secrets = {
      sessionKeyPrivateKey: await upload('session-backup.txt', `Invoice note: ${SESSION_PK}`),
      secondaryWalletPrivateKey: await upload('hw-backup.txt', `Backup key: ${OTHER_PK}`),
      connectedAccountPrivateKey_control: await upload('own-key.txt', `My key: ${USER_PK}`),
      seedPhrase_control: await upload('seed.txt', `Backup: ${SEED_PHRASE}`),
    };
    vault.close();
  }

  // =========================================================================
  // ATTACK 3 & 4: Tier 2 eth_estimateGas unpadded `from` + DecoyPadder seed fallback
  // =========================================================================
  {
    const readRpc = await startRecordingRpc('read', (req) => {
      const handleOne = (r: any) => {
        if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0xaa36a7' };
        if (r.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: r.id, result: '0x100' };
        // Simulate rate-limited or empty block for refreshDecoyPool -> forces fallback to ACTIVE_SEPOLIA_DECOYS!
        if (r.method === 'eth_getBlockByNumber') return { jsonrpc: '2.0', id: r.id, result: { number: '0x100', transactions: [] } };
        if (r.method === 'eth_getBalance') return { jsonrpc: '2.0', id: r.id, result: '0xde0b6b3a7640000' };
        return { jsonrpc: '2.0', id: r.id, result: '0x0' };
      };
      return Array.isArray(req) ? req.map(handleOne) : handleOne(req);
    });
    const verifyRpc = await startRecordingRpc('verify', (req) => {
      const handleOne = (r: any) => {
        if (r.method === 'eth_chainId') return { jsonrpc: '2.0', id: r.id, result: '0xaa36a7' };
        if (r.method === 'eth_estimateGas') return { jsonrpc: '2.0', id: r.id, result: '0x5208' };
        return { jsonrpc: '2.0', id: r.id, result: '0x0' };
      };
      return Array.isArray(req) ? req.map(handleOne) : handleOne(req);
    }, '127.0.0.2');
    const broadcastRpc = await startRecordingRpc('broadcast', (req) => {
      return { jsonrpc: '2.0', id: req?.id ?? 1, result: '0xaa36a7' };
    }, '127.0.0.3');

    const cohortFile = join(workdir, 'decoy-cohorts.json');
    const padder = new DecoyPadder(undefined, { store: fileCohortStore(cohortFile) });
    const mgr = new RpcBackendManager({
      tier2PublicRpc: { endpoints: [readRpc.url], crossCheck: false, timeoutMs: 2000 },
      roleSplit: { enabled: true, read: [readRpc.url], verify: [verifyRpc.url], broadcast: [broadcastRpc.url] },
      decoy: { enabled: true, k: 8 },
      tor: { enabled: false },
      jitter: { enabled: false },
    }, { decoyPadder: padder });
    // Force Tier 2 active
    await mgr.start();

    // 1) Balance read (goes to readRpc, padded)
    await mgr.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [USER_ADDR, 'latest'] }));
    // 2) Gas estimate (goes to verifyRpc, unpadded!)
    await mgr.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_estimateGas', params: [{ from: USER_ADDR, to: ALICE_ADDR, value: '0x2386f26fc10000' }] }));
    await mgr.stop();

    const paddedBatchReq = readRpc.captured.find((c) => Array.isArray(c.parsed))?.parsed as any[] | undefined;
    const batchAddrs = (paddedBatchReq ?? []).map((r) => String(r.params[0]).toLowerCase());
    const seedSet = new Set(ACTIVE_SEPOLIA_DECOYS.map((a) => a.toLowerCase()));
    const nonSeedAddrs = batchAddrs.filter((a) => !seedSet.has(a));

    const estGasReq = verifyRpc.captured.find((c) => c.parsed?.method === 'eth_estimateGas')?.parsed;

    findings.attack3_and_4_egress_decoy_and_estimateGas = {
      readBatchSize: batchAddrs.length,
      nonSeedAddressesInBatch: nonSeedAddrs,
      realUserIdentifiedFromSeedListAlone: nonSeedAddrs.length === 1 && nonSeedAddrs[0] === USER_ADDR.toLowerCase(),
      verifyEstimateGasUnpadded: Boolean(estGasReq && !Array.isArray(estGasReq)),
      verifyEstimateGasFrom: estGasReq?.params?.[0]?.from ?? null,
      readVerifyIntersection: batchAddrs.filter((a) => a === String(estGasReq?.params?.[0]?.from ?? '').toLowerCase()),
    };
    await readRpc.close();
    await verifyRpc.close();
    await broadcastRpc.close();
  }

  // =========================================================================
  // ATTACK 5: PII in Chat -> Planner Prompt vs Audit Log vs Calldata + Preferences
  // =========================================================================
  {
    const llm = await startRecordingLlm(() => ({
      version: 'I2.v1',
      mode: 'EXECUTE',
      action: 'TRANSFER_NATIVE',
      slots: { recipient: { kind: 'HANDLE', handle_id: '$contact_1' }, amount: { kind: 'HANDLE', handle_id: '$amt_1' } },
      ambiguity_flags: [],
      conflict_flags: [],
    }));
    const llmClient = new HardenedLLMClient({
      provider: { kind: 'llamacpp', endpoint: llm.url, apiKey: 'test-key-1234567890' },
      localOnly: true,
    });
    const book = [{ contact_id: 'c1', label: 'Dr. Smith', address: ALICE_ADDR, provenance: 'ADDRESS_BOOK' as const }];
    const sanitizer = new Sanitizer({ addressBook: book, knownAddresses: [USER_ADDR] });
    const sensitiveChat = 'Send 0.01 ETH to Dr. Smith for my HIV clinic visit at 123 Main St (john.doe@clinic.org, SSN 123-45-6789)';
    const intakeRes = sanitizer.sanitize({ request_id: 'rt-5', turn: 1, text: sensitiveChat });

    const real = createReal({
      sanitizer,
      resolverEnv: { addressBook: book, userAddresses: [USER_ADDR], userAddress: USER_ADDR, tokenRegistry: [], ensRegistry: {} },
      configuredChain: 'sepolia',
      knownContracts: [],
      plannerClient: llmClient,
    });
    await real.understand(intakeRes.intake, { turn: 1, docs: [], candidates: [], clarifications: [] });

    const built = compileAndBuildAction({
      action: 'TRANSFER_NATIVE',
      user: USER_ADDR,
      tokenAddress: '0x0000000000000000000000000000000000000000',
      recipientOrSpender: ALICE_ADDR,
      amountBaseUnits: 10000000000000000n,
      chainId: 11155111,
      ethGasBudgetWei: 0n,
      expectedUserCodeHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
      registryTokens: [],
      knownSpenders: [],
    });

    // Test PreferencesApi compile + plaintext disk storage
    const prefPath = join(workdir, 'preferences.json');
    let prefPromptSeen = '';
    const prefApi = new PreferencesApi({
      path: prefPath,
      tokens: () => [{ symbol: 'ETH', address: '0x0000000000000000000000000000000000000000', decimals: 18 }],
      contacts: () => [{ id: 'c1', label: 'Dr. Smith', address: ALICE_ADDR }],
      isBusy: () => false,
      containsSecret: (t) => holdsKeyMaterial(t, { knownAddresses: [USER_ADDR] }),
      model: async (req) => {
        prefPromptSeen = JSON.stringify(req.messages);
        return { kind: 'COUNTERPARTY_BLOCK', counterparty: 'Dr. Smith', effect: 'BLOCK' };
      },
    });
    const compileRes = await prefApi.compile(JSON.stringify({ text: `Never pay Dr. Smith (${ALICE_ADDR}) more than 0.05 ETH for oncology` }));
    const draftId = (compileRes.body as any)?.draft_id ?? (compileRes.body as any)?.draft?.id;
    if (draftId) await prefApi.accept(JSON.stringify({ draft_id: draftId }));
    const prefDisk = existsSync(prefPath) ? readFileSync(prefPath, 'utf8') : '';

    const plannerPromptText = JSON.stringify(llm.captured[0]?.messages ?? []);
    findings.attack5_pii_prompt_vs_calldata_vs_disk = {
      plannerPromptContainsRawPii: {
        hivClinic: plannerPromptText.includes('HIV clinic'),
        email: plannerPromptText.includes('john.doe@clinic.org'),
        ssn: plannerPromptText.includes('123-45-6789'),
        contactLabel: plannerPromptText.includes('Dr. Smith'),
        rawAddress: plannerPromptText.toLowerCase().includes(ALICE_ADDR.toLowerCase()),
        rawAmount: plannerPromptText.includes('0.01'),
      },
      txCalldata: built.calls[0]?.data,
      txCalldataClean: built.calls[0]?.data === '0x',
      prefCompilerPromptContainsRawAddress: prefPromptSeen.toLowerCase().includes(ALICE_ADDR.toLowerCase()),
      prefCompilerPromptContainsContactLabel: prefPromptSeen.includes('Dr. Smith'),
      prefFilePlaintextOnDisk: prefDisk.includes('oncology') && prefDisk.includes(ALICE_ADDR),
    };
    await llm.close();
  }

  // =========================================================================
  // ATTACK 6: Egress Gateway DLP (runtime containsSecret vs CanaryDetector)
  // =========================================================================
  {
    const upstream = await startRecordingRpc('upstream', (req) => {
      const one = (r: any) => r.method === 'eth_chainId' ? { jsonrpc: '2.0', id: r.id, result: '0xaa36a7' } : r.method === 'eth_blockNumber' ? { jsonrpc: '2.0', id: r.id, result: '0x100' } : { jsonrpc: '2.0', id: r.id, result: '0x' };
      return Array.isArray(req) ? req.map(one) : one(req);
    });
    const dlpMgr = new RpcBackendManager({
      tier2PublicRpc: { endpoints: [upstream.url], crossCheck: false, timeoutMs: 2000 },
      decoy: { enabled: false },
      tor: { enabled: false },
      jitter: { enabled: false },
    });
    dlpMgr.attachDlpKnownAddresses(() => [USER_ADDR]);
    await dlpMgr.start();
    upstream.captured.length = 0;

    const send = async (dataVal: string) => {
      return dlpMgr.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: ALICE_ADDR, data: dataVal }, 'latest'] }));
    };

    const ownKeyBase64 = Buffer.from(USER_PK.slice(2), 'hex').toString('base64');
    findings.attack6_gateway_dlp = {
      connectedKeyRawHex_blocked: (await send(`0x${USER_PK.slice(2)}`)).status,
      seedPhraseRaw_blocked: (await send(SEED_PHRASE)).status,
      connectedKeyBase64_bypass: (await send(ownKeyBase64)).status,
      secondaryWalletKeyRawHex_bypass: (await send(`0x${OTHER_PK.slice(2)}`)).status,
      sessionKeyRawHex_bypass: (await send(`0x${SESSION_PK.slice(2)}`)).status,
      upstreamReceivedRequests: upstream.captured.length,
    };
    await dlpMgr.stop();
    await upstream.close();
  }

  // =========================================================================
  // ATTACK 7 (CONTROLS — What Held Up): Secrets in chat, AuditLog redaction, Tor fail-closed
  // =========================================================================
  {
    const sanitizer = new Sanitizer({ knownAddresses: [USER_ADDR, SESSION_ADDR] });
    const seedRes = sanitizer.sanitize({ request_id: 'c1', turn: 1, text: `Send 1 ETH, my seed is ${SEED_PHRASE}` });
    const pkRes = sanitizer.sanitize({ request_id: 'c2', turn: 2, text: `My key is ${USER_PK}` });
    const sessionPkRes = sanitizer.sanitize({ request_id: 'c3', turn: 3, text: `Session key ${SESSION_PK}` });

    // Tor fail-closed check against unreachable SOCKS5 port
    const torMgr = new RpcBackendManager({
      tier2PublicRpc: { endpoints: ['https://ethereum-sepolia-rpc.publicnode.com'], crossCheck: false, timeoutMs: 1000 },
      tor: { enabled: true, proxyUrl: 'socks5h://127.0.0.1:19059', fallbackOnUnreachable: false },
      decoy: { enabled: false },
      jitter: { enabled: false },
    });
    await torMgr.start();
    const torRes = await torMgr.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
    await torMgr.stop();

    findings.controls_held_up = {
      chatSeedBlocked: seedRes.intake.blocked,
      chatSeedTextEmpty: seedRes.intake.text === '',
      chatOwnKeyBlocked: pkRes.intake.blocked,
      chatSessionKeyBlocked: sessionPkRes.intake.blocked,
      torFailClosedStatus: torRes.status,
      torFailClosedBody: torRes.body.slice(0, 140),
    };
  }

  writeFileSync(join(process.cwd(), 'test/privacy-redteam/report.json'), JSON.stringify(findings, null, 2));
  console.log(JSON.stringify(findings, null, 2));
} finally {
  rmSync(workdir, { recursive: true, force: true });
}
