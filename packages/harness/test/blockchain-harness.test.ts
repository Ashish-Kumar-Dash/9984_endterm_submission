import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import {
  type Address,
  type Hex,
  parseEther,
  createPublicClient,
  http as viemHttp,
  encodeFunctionData,
  parseAbi,
} from 'viem';
import {
  startCheckingRpcListener,
  LAUNCH_TOKEN_HEADER,
  type EgressGatewayConfig,
} from '../../egress/src/index.ts';
import {
  compileAndBuildAction,
  buildWalletExecutionPayload,
} from '../../builder/src/builder.ts';
import {
  buildT4MerchantDelegationCaveats,
  buildErc7710DelegationTypedData,
} from '../../builder/src/delegation.ts';
import {
  verifyK1Calldata,
  verifyK1TypedDataDigest,
  computeK5ApprovalDigest,
  checkK2StateDiff,
  checkK3EventInvariants,
  checkK4AssertionPresent,
} from '../../verifier/src/verifier.ts';
import { verifyK6MinedTransaction } from '../../verifier/src/k6PostVerify.ts';
import {
  assertNoHex32PendingRpcLookup,
  getEnsResolutionConfig,
  verifyConstantQuerySet,
} from '../../resolver-bridge/src/query-hygiene.ts';

describe('Blockchain & Smart Contract Hardening Integration Suite (§5.6-§5.15, §7.2)', () => {
  const SENDER: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const RECIPIENT: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const ATTACKER: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
  const USDC_ADDRESS: Address = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
  const ASSERTIONS_ADDRESS: Address = '0x29aa2FF7484548305307182604EE39985A1C2928';
  const DELEGATION_MANAGER: Address = '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3';

  // The gateway refuses an originless request that does not carry the launch token (§5.15), so the orchestrator-
  // style calls below send it in LAUNCH_TOKEN_HEADER.
  const LAUNCH_TOKEN = 'harness-launch-token-0123456789';
  const INTERNAL_SECRET = 'harness-internal-secret-0123456789';

  let mockUpstreamServer: http.Server;
  let egressGatewayServer: http.Server;
  const upstreamPort = 9871;
  const egressPort = 9872;
  const recordedEgress: Array<{ dest: string; bytes: number; purpose: string }> = [];

  beforeAll(async () => {
    // 1. Start mock upstream RPC
    mockUpstreamServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xaa36a7' }));
    });
    await new Promise<void>((resolve) => mockUpstreamServer.listen(upstreamPort, '127.0.0.1', resolve));

    // 2. Start [13] Egress Gateway
    const gatewayConfig: EgressGatewayConfig = {
      listenPort: egressPort,
      internalHeliosRpcUrl: `http://127.0.0.1:${upstreamPort}`,
      uiOrigin: 'http://127.0.0.1:5173',
      metamaskOrigin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn',
      launchToken: LAUNCH_TOKEN,
      internalSecret: INTERNAL_SECRET,
      secretsToBlock: ['mySuperSecretSeedPhraseWordListCandidate1234'],
      onEgressRecord: (r) => recordedEgress.push(r),
      rawTxValidator: (tx) => {
        // Enforce that destination cannot be attacker
        if (tx.to && tx.to.toLowerCase() === ATTACKER.toLowerCase()) {
          return { valid: false, reason: 'Recipient is blacklisted attacker address' };
        }
        return { valid: true };
      },
    };
    egressGatewayServer = startCheckingRpcListener(gatewayConfig);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockUpstreamServer.close(() => resolve()));
    await new Promise<void>((resolve) => egressGatewayServer.close(() => resolve()));
  });

  // =========================================================================
  // 1. Channel C7: [13] Egress Gateway Localhost Hardening (v2.1 M4, §5.15)
  // =========================================================================
  describe('Channel C7: Egress Gateway Localhost Hardening', () => {
    it('rejects DNS-rebinding attacks with invalid Host header', async () => {
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          `http://127.0.0.1:${egressPort}`,
          {
            method: 'POST',
            headers: {
              Host: 'evil-attacker-site.com',
              'Content-Type': 'application/json',
            },
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
          }
        );
        req.on('error', reject);
        req.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }));
        req.end();
      });
      expect(res.status).toBe(403);
      const json = JSON.parse(res.body);
      expect(json.error).toBe('FORBIDDEN_HOST_DNS_REBINDING_GUARD');
    });

    it('rejects unauthorized external browser origins (CSRF guard)', async () => {
      const res = await fetch(`http://127.0.0.1:${egressPort}`, {
        method: 'POST',
        headers: { Origin: 'https://malicious-website.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toBe('FORBIDDEN_ORIGIN_CSRF_GUARD');
    });

    it('blocks anvil_*, evm_*, debug_* methods from browser origins', async () => {
      const res = await fetch(`http://127.0.0.1:${egressPort}`, {
        method: 'POST',
        headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anvil_setBalance', params: [] }),
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toContain('FORBIDDEN_METHOD_FROM_BROWSER');
    });

    it('refuses an originless request that does not hold the launch token', async () => {
      // Omitting Origin is not proof of being the orchestrator: any local program can do it. Without the token the
      // request is refused before its body is read, so an unauthenticated caller cannot reach the proxy at all.
      const res = await fetch(`http://127.0.0.1:${egressPort}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toBe('FORBIDDEN_MISSING_LAUNCH_TOKEN');
    });

    it('runs outbound DLP scan and blocks request containing registered secrets', async () => {
      // Orchestrator-style call: no Origin, so it must carry the launch token or it is refused before the body is
      // ever read. Sending the token is what puts this request on the path the DLP scanner guards.
      const res = await fetch(`http://127.0.0.1:${egressPort}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [LAUNCH_TOKEN_HEADER]: LAUNCH_TOKEN },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_call',
          params: [{ data: '0x1234mySuperSecretSeedPhraseWordListCandidate1234' }],
        }),
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error).toBe('DLP_BLOCKED_SECRET_IN_EGRESS');
    });

    it('handles OPTIONS CORS preflight for allowlisted MetaMask extension origin', async () => {
      const res = await fetch(`http://127.0.0.1:${egressPort}`, {
        method: 'OPTIONS',
        headers: { Origin: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn' },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe(
        'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn'
      );
    });
  });

  // =========================================================================
  // 2. Channel C5: Resolver Query Hygiene & CCIP-Read Disabling (§5.6, I-E8)
  // =========================================================================
  describe('Channel C5: Resolver Query Hygiene (§5.6, I-E8)', () => {
    it('disables off-chain CCIP-Read gateways for ENS resolution', () => {
      const cfg = getEnsResolutionConfig();
      expect(cfg.gatewayUrls).toEqual([]);
    });

    it('asserts unclassified 32-byte hex values (HEX32_PENDING) are rejected from RPC lookups', () => {
      const unclassifiedHex32 = '0x1111111111111111111111111111111111111111111111111111111111111111';
      expect(() => assertNoHex32PendingRpcLookup(unclassifiedHex32)).toThrow(/QUERY_HYGIENE_VIOLATION/);
    });

    it('verifies balance queries cover the constant query set of bundled registry tokens', () => {
      const bundled = [
        '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
        '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9',
      ];
      expect(verifyConstantQuerySet(bundled, bundled)).toBe(true);
      expect(verifyConstantQuerySet([bundled[0]!], bundled)).toBe(false);
    });
  });

  // =========================================================================
  // 3. Channel C3 & G9: Blast-Radius & Caveats (§5.12, §7.2)
  // =========================================================================
  describe('Channel C3 & G9: T4 Session-Key Blast-Radius Bound (§7.2)', () => {
    it('builds on-chain caveats binding recipient to merchant address', () => {
      const caveats = buildT4MerchantDelegationCaveats({
        delegate: '0x1111111111111111111111111111111111111111',
        delegator: SENDER,
        tokenAddress: USDC_ADDRESS,
        merchantRecipient: RECIPIENT,
        dailyLimitBaseUnits: parseEther('10'),
        assertionContractAddress: ASSERTIONS_ADDRESS,
        calldataEnforcerAddress: '0x7777777777777777777777777777777777777777',
        chainId: 11155111,
        delegationManagerAddress: DELEGATION_MANAGER,
      });

      expect(caveats.length).toBe(2);
      // Caveat 0 is calldata recipient parameter enforcer
      expect(caveats[0]!.enforcer.toLowerCase()).toBe('0x7777777777777777777777777777777777777777');
      // Caveat 1 is OutcomeAssertions contract
      expect(caveats[1]!.enforcer.toLowerCase()).toBe(ASSERTIONS_ADDRESS.toLowerCase());
    });

    it('verifies N-version EIP-712 typed data digest generation for delegation', () => {
      const res = buildErc7710DelegationTypedData({
        delegate: '0x1111111111111111111111111111111111111111',
        delegator: SENDER,
        authority: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        caveats: [],
        salt: 1n,
        chainId: 11155111,
        delegationManagerAddress: DELEGATION_MANAGER,
      });

      const { k1Pass, digest } = verifyK1TypedDataDigest(res.typedData);
      expect(k1Pass).toBe(true);
      expect(digest).toMatch(/^0x[0-9a-fA-F]{64}$/);
    });
  });

  // =========================================================================
  // 4. Verifiers K1-K6 End-to-End
  // =========================================================================
  describe('Verifier Invariants K1-K6', () => {
    it('K1 passes for legitimate transfer calldata', async () => {
      const batch = compileAndBuildAction({
        action: 'TRANSFER_NATIVE',
        user: SENDER,
        tokenAddress: '0x0000000000000000000000000000000000000000',
        recipientOrSpender: RECIPIENT,
        amountBaseUnits: parseEther('0.05'),
        ethGasBudgetWei: parseEther('0.005'),
        expectedUserCodeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
        assertionContractAddress: ASSERTIONS_ADDRESS,
        registryTokens: [USDC_ADDRESS],
        knownSpenders: [],
        atomicSupported: true,
      });

      const k1 = await verifyK1Calldata(
        batch.calls[1]!,
        'TRANSFER_NATIVE',
        '0x0000000000000000000000000000000000000000',
        RECIPIENT,
        parseEther('0.05')
      );
      expect(k1.k1Pass).toBe(true);
    });

    it('K3 catches unexpected Approval event emitted during normal transfer', () => {
      const events: Array<{ address: Address; name: string; args: Record<string, string> }> = [
        { address: USDC_ADDRESS, name: 'Transfer', args: { to: RECIPIENT, value: '1000' } },
        { address: USDC_ADDRESS, name: 'Approval', args: { spender: ATTACKER, value: '1000000' } },
      ];
      const verdict = checkK3EventInvariants(events, 'TRANSFER_ERC20');
      expect(verdict).toBe('FAIL');
    });

    it('K4 verifies assertion batch presence', () => {
      const batch = compileAndBuildAction({
        action: 'TRANSFER_NATIVE',
        user: SENDER,
        tokenAddress: '0x0000000000000000000000000000000000000000',
        recipientOrSpender: RECIPIENT,
        amountBaseUnits: parseEther('0.05'),
        ethGasBudgetWei: parseEther('0.005'),
        expectedUserCodeHash: '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
        assertionContractAddress: ASSERTIONS_ADDRESS,
        registryTokens: [USDC_ADDRESS],
        knownSpenders: [],
        atomicSupported: true,
      });

      const pass = checkK4AssertionPresent(batch.calls, ASSERTIONS_ADDRESS, 'supported');
      expect(pass).toBe('PASS');
    });

    it('K6 catches mined transaction deviations', () => {
      const expectedCalls = [{ to: RECIPIENT, value: parseEther('0.05'), data: '0x' as Hex }];
      // Mined transaction sent funds to ATTACKER instead
      const badMinedTx = {
        chainId: 11155111,
        to: ATTACKER,
        value: parseEther('0.05'),
        input: '0x' as Hex,
      };

      const result = verifyK6MinedTransaction(badMinedTx, 11155111, expectedCalls);
      expect(result.k6Pass).toBe(false);
      expect(result.reason).toContain('Plain EOA security fields mismatch');
    });
  });
});
