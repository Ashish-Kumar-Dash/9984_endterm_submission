// @acl/egress (owner: BC1). Egress Gateway and Helios Light Client Proxy (§5.14, §5.15, v2.1 M4).
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerializable } from 'viem';
import { containsSecret } from '@acl/sanitizer';
import { INTERNAL_SECRET_HEADER, internalRequestAllowed } from './internal-port.ts';
import { ANVIL_CHAIN_ID, RpcBackendManager, isLocalTier, redactUrl } from './rpcBackendManager.ts';
import type { EgressRecord } from './types.ts';
import { isRequestId, REQUEST_ID_HEADER, runInEgressScope, scopeFields, type EgressScope } from './requestScope.ts';

export * from './internal-port.ts';
export * from './types.ts';
export * from './requestScope.ts';
export * from './circuitBreaker.ts';
export * from './socksTransport.ts';
export * from './roleSplitManager.ts';
export * from './jitter.ts';
export * from './centralEgress.ts';
export * from './canaryDetector.ts';
export * from './decoyPadder.ts';
export * from './merkleVerifier.ts';
export {
  RpcBackendManager,
  redactUrl,
  findBinary,
  fetchFinalizedBeaconCheckpoint,
  isLocalTier,
  upstreamIsUsersOwn,
  roleSplitFromEnv,
  providerRefused,
  withOwnNode,
  buildAllowedHosts,
  SEPOLIA_CHAIN_ID,
  ANVIL_CHAIN_ID,
} from './rpcBackendManager.ts';

/** Header carrying the per-launch token on requests that have no Origin (same name as the orchestrator's). */
export const LAUNCH_TOKEN_HEADER = 'x-ef-token';
const MAX_BODY_BYTES = 1024 * 1024;
/** How long a forward to the internal node may take before the caller gets a 502 instead of a request that never ends. */
const FORWARD_TIMEOUT_MS = 30_000;

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const sameSecret = (given: unknown, secret: string) => typeof given === 'string' && timingSafeEqual(sha256(given), sha256(secret));

export interface EgressGatewayConfig {
  listenPort: number; // Exposed on 127.0.0.1:<listenPort>
  /**
   * Internal Helios/Anvil port, guarded by internalSecret. Only optional when `backendManager` is supplied:
   * the manager owns backend selection in that case. `startCheckingRpcListener` refuses a config with neither.
   */
  internalHeliosRpcUrl?: string;
  uiOrigin: string; // e.g., "http://127.0.0.1:5173"
  metamaskOrigin: string; // e.g., "chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn"
  /**
   * Further wallet extension Origins, matched exactly like `metamaskOrigin` (`walletOriginsFromEnv`). Firefox gives
   * each install its own `moz-extension://<uuid>`, and other wallets have their own ids. Any other extension is refused.
   */
  walletOrigins?: readonly string[];
  /**
   * A request with no Origin (the orchestrator, or any local program) must carry this in LAUNCH_TOKEN_HEADER.
   * Mandatory: "no Origin" is not proof of being the orchestrator, because any local program can omit the header.
   * Making this optional would admit every local process, so the listener refuses to start without it.
   */
  launchToken: string;
  /** Sent to the internal port in INTERNAL_SECRET_HEADER, so that port can refuse everyone else. Mandatory. */
  internalSecret: string;
  /** Extra literal strings to refuse in an outbound body, on top of the `@acl/sanitizer` detectors. May be empty. */
  secretsToBlock: string[];
  /**
   * Addresses whose private keys the DLP must recognise (the connected account, the session key), read per request.
   * A raw 32-byte value is refused only if it derives to one of these: tx hashes and storage slots look the same and
   * are public. Without it the DLP still catches phrases, xprv, keystores and encoded secrets, but not a bare key.
   */
  dlpKnownAddresses?: () => Iterable<string>;
  /** Privacy Table / Oracle G5 egress sink (§5.13, §5.14). Mandatory: a dropped record is an unaudited egress. */
  onEgressRecord: (rec: EgressRecord) => void;
  /** TOCTOU validation hook for eth_sendRawTransaction (§5.14) */
  rawTxValidator?: (tx: TransactionSerializable, from?: Address) => { valid: boolean; reason?: string } | Promise<{ valid: boolean; reason?: string }>;
  /** Dynamic multi-tier RPC manager (§5.14, §5.15, v2.1 M4) */
  backendManager?: RpcBackendManager;
  /**
   * When true, permits `ANVIL_ONLY_RPC_METHODS` for non-browser callers ONLY while the active backend tier is
   * local (`isLocalTier(tier)`) and reporting chain 31337. Never enabled on Sepolia.
   */
  allowAnvilMethods?: boolean;
  /**
   * Called for each allowed request whose Origin is a listed wallet (`metamaskOrigin`, `walletOrigins`): the wallet's
   * own RPC traffic. A web page cannot send an extension Origin and other extensions are refused, so this is how the app
   * learns that the wallet really reads through this gateway.
   */
  onExtensionRpc?: (method: string, params: unknown) => void;
}

const FORBIDDEN_BROWSER_METHODS = /^(anvil_|evm_|debug_|trace_)/i;

/** A browser extension's Origin: `chrome-extension://<32 letters a-p>` or `moz-extension://<uuid>`. Nothing else. */
const WALLET_ORIGIN = /^(chrome-extension:\/\/[a-p]{32}|moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const isExtensionOrigin = (origin: string) => origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');

/**
 * `ACL_WALLET_ORIGINS`: comma-separated extension Origins the gateway accepts besides MetaMask's Chrome Web Store id.
 * Only extension Origins are taken: a web Origin here would let that page pass as the wallet (wallet-route.ts).
 */
export function walletOriginsFromEnv(env: Readonly<Record<string, string | undefined>>): { origins: string[]; rejected: string[] } {
  const items = (env.ACL_WALLET_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  return { origins: items.filter((o) => WALLET_ORIGIN.test(o)), rejected: items.filter((o) => !WALLET_ORIGIN.test(o)) };
}

/**
 * Exact-match allowlist of JSON-RPC methods permitted through the egress checking listener (§5.14, §5.15).
 * Applied default-deny to all callers (both browser origins with Origin and orchestrator without Origin).
 */
export const ALLOWED_RPC_METHODS: ReadonlySet<string> = new Set<string>([
  // Network and chain identification
  'eth_chainId', // RpcBackendManager health checks (rpcBackendManager.ts); viem client.getChainId; MetaMask network checks
  'net_version', // MetaMask extension network verification
  'web3_clientVersion', // MetaMask client version / node health check
  'net_listening', // MetaMask node network status check
  'eth_syncing', // MetaMask node sync check

  // Block information
  'eth_blockNumber', // RpcBackendManager sync check; viem client.getBlockNumber; MetaMask block polling
  'eth_getBlockByNumber', // viem client.getBlock; block details for confirmation and receipts

  // Account state reads
  'eth_getBalance', // viem client.getBalance; account balance checks in UI
  'eth_getTransactionCount', // viem client.getTransactionCount; nonce lookup for transaction signing
  'eth_getCode', // viem client.getCode; smart account (EIP-7702) code verification

  // Simulation and contract calls
  'eth_call', // viem contract reads; fetchAllowances in server.ts; ERC-20 balance checks in simulate.ts
  'eth_estimateGas', // viem client.estimateGas; fee estimation in server.ts /api/fee
  'eth_simulateV1', // pre-sign simulation of state diffs and events in orchestrator simulate.ts (when enabled)

  // Fee and gas price estimation
  'eth_gasPrice', // viem client.getGasPrice; fallback gas price estimation in server.ts /api/fee
  'eth_maxPriorityFeePerGas', // viem EIP-1559 priority fee estimation in server.ts /api/fee
  'eth_feeHistory', // viem client.getFeeHistory; gas percentile calculations in packages/ui/app/gas.ts

  // Transaction queries and broadcast
  'eth_getTransactionByHash', // viem client.getTransaction; transaction inspection in explainer and server.ts
  'eth_getTransactionReceipt', // viem client.getTransactionReceipt; mining confirmation and receipt checks
  'eth_getLogs', // viem client.getLogs; event log queries
  'eth_sendRawTransaction', // viem client.sendRawTransaction; session key and raw tx broadcast
]);

/**
 * Exact-match allowlist of Anvil-only JSON-RPC methods permitted through the egress checking listener
 * ONLY when `allowAnvilMethods` is true (configured network is Anvil 31337), the active backend tier is local
 * (`isLocalTier(tier)` and chainId 31337), and the caller has no `Origin` header (`origin === undefined`).
 * Never allowed on Sepolia and never allowed from a browser Origin.
 */
export const ANVIL_ONLY_RPC_METHODS: ReadonlySet<string> = new Set<string>([
  'eth_sendTransaction', // packages/ui/scripts/anvil-setup.ts unlocked account mint
  'eth_accounts', // unlocked Anvil test account enumeration
  'anvil_setBalance', // packages/orchestrator/test/session-permissions-anvil.test.ts
  'anvil_setCode', // packages/ui/scripts/anvil-setup.ts, anvil-smart-account.ts, anvil-framework.ts
  'anvil_setStorageAt', // packages/ui/scripts/anvil-setup.ts ERC-20 slot initialization
  'anvil_dumpState', // packages/harness/src/bootstrapAnvilState.ts state snapshot
  'evm_mine', // packages/builder/test/permission-anvil.test.ts block advancement
  'evm_increaseTime', // packages/builder/test/permission-anvil.test.ts time advancement
  'evm_snapshot', // local state snapshot
  'evm_revert', // local state revert
]);

/**
 * Starts the checking RPC egress listener on 127.0.0.1 (§5.14, §5.15, v2.1 M4).
 * Enforces DNS-rebinding guards, CSRF origin verification, launch tokens, DLP scans, and RPC method allowlists.
 */
export function startCheckingRpcListener(config: EgressGatewayConfig): http.Server {
  // Start-up preconditions. These are the controls the gateway exists to enforce, so a config that omits one is a
  // wiring bug, not a lenient mode: refuse at start-up rather than admit traffic that nothing is checking.
  if (!config.launchToken) throw new Error('startCheckingRpcListener: launchToken is mandatory (§5.15, v2.1 M4)');
  if (!config.internalSecret) throw new Error('startCheckingRpcListener: internalSecret is mandatory (§5.15)');
  if (!config.backendManager && !config.internalHeliosRpcUrl) {
    throw new Error('startCheckingRpcListener: either backendManager or internalHeliosRpcUrl is required (§5.14)');
  }

  // One egress sink, not two. When a backendManager routes the request it reports its own destination, so the
  // gateway's recorder is handed to it here; otherwise a caller that set onEgressRecord on this config alone would
  // silently record nothing and the Privacy Table would under-report (§5.13, Oracle G5).
  config.backendManager?.attachEgressRecorder(config.onEgressRecord);
  // Same for the DLP's known addresses: the manager scans bodies it sends on its own (decoys, cross-check witnesses).
  if (config.dlpKnownAddresses) config.backendManager?.attachDlpKnownAddresses(config.dlpKnownAddresses);

  // Exact Origins only. Matching every `chrome-extension://` would let any installed extension use the gateway and
  // pass the wallet-route check (wallet-route.ts) as if it were the wallet.
  const walletOrigins = new Set([config.metamaskOrigin, ...(config.walletOrigins ?? [])]);
  const allowedBrowserOrigins = new Set([config.uiOrigin, ...walletOrigins]);
  const hinted = new Set<string>();
  const hintUnlisted = (origin: string) => {
    if (hinted.has(origin) || hinted.size >= 16) return;
    hinted.add(origin);
    console.warn(`[egress] Refused extension Origin ${origin}. If this is your wallet, add it to ACL_WALLET_ORIGINS in .env and restart.`);
  };

  /**
   * The scope every egress record of this call carries (requestScope.ts). The request id is taken only from the app:
   * no Origin and the launch token (the same proof the checks below demand), so a page or extension cannot file its
   * traffic under one of the user's requests.
   */
  const scopeOf = (req: http.IncomingMessage): EgressScope => {
    const origin = req.headers.origin;
    if (origin === undefined) {
      const header = req.headers[REQUEST_ID_HEADER];
      const id = sameSecret(req.headers[LAUNCH_TOKEN_HEADER], config.launchToken) && isRequestId(header) ? header : undefined;
      return { caller: 'app', ...(id ? { request_id: id } : {}) };
    }
    return { caller: walletOrigins.has(origin) ? 'wallet' : 'page' };
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    // 1. DNS-Rebinding Guard: strict Host header check (§5.15, v2.1 M4). The bound port, so listenPort 0 works too.
    const addr = server.address() as AddressInfo | null;
    const boundPort = addr ? addr.port : config.listenPort;
    const host = req.headers.host || '';
    if (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_HOST_DNS_REBINDING_GUARD' }));
      return;
    }

    // 2. Origin Check: only the UI, a listed wallet extension, or the orchestrator (no Origin header, launch token below)
    const origin = req.headers.origin;
    const isWallet = origin !== undefined && walletOrigins.has(origin);
    if (origin !== undefined && !allowedBrowserOrigins.has(origin)) {
      if (isExtensionOrigin(origin)) hintUnlisted(origin);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN_CSRF_GUARD' }));
      return;
    }

    // 3. Handle CORS Preflight (OPTIONS) for Extension & UI (v2.1 M4)
    if (req.method === 'OPTIONS') {
      if (origin !== undefined && allowedBrowserOrigins.has(origin)) {
        const reqHeaders = req.headers['access-control-request-headers'];
        res.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': (typeof reqHeaders === 'string' && reqHeaders) || 'Content-Type, Authorization, x-ef-token',
          'Access-Control-Max-Age': '86400',
        });
        res.end();
        return;
      }
      res.writeHead(403);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }

    // "No Origin" is not proof of being the orchestrator: any local program can omit it. It must hold the launch token.
    if (origin === undefined && !sameSecret(req.headers[LAUNCH_TOKEN_HEADER], config.launchToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'FORBIDDEN_MISSING_LAUNCH_TOKEN' }));
      return;
    }

    // Set CORS header on valid browser origin responses
    const corsHeaders: Record<string, string> = {};
    if (origin !== undefined && allowedBrowserOrigins.has(origin)) {
      corsHeaders['Access-Control-Allow-Origin'] = origin;
    }

    // Read JSON-RPC body with max body bytes protection
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { ...corsHeaders, 'Content-Type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const bodyStr = Buffer.concat(chunks).toString('utf-8');

    // 4. Outbound DLP Scan (§5.14, I-B9)
    if (containsSecret(bodyStr, { knownAddresses: config.dlpKnownAddresses?.() ?? [] })) {
      config.onEgressRecord({ dest: 'none', bytes: 0, purpose: 'DLP_BLOCKED', blocked: 'DLP', ...scopeFields() });
      res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'DLP_BLOCKED_SECRET_IN_EGRESS' }));
      return;
    }
    for (const secret of config.secretsToBlock) {
      if (secret.length >= 8 && bodyStr.toLowerCase().includes(secret.toLowerCase())) {
        config.onEgressRecord({ dest: 'none', bytes: 0, purpose: 'DLP_BLOCKED', blocked: 'DLP', ...scopeFields() });
        res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'DLP_BLOCKED_SECRET_IN_EGRESS' }));
        return;
      }
    }

    let rpcPayload: any;
    try {
      rpcPayload = JSON.parse(bodyStr);
    } catch {
      res.writeHead(400, corsHeaders);
      res.end('Invalid JSON');
      return;
    }

    // 5. Default-deny method allowlist: all callers (browser or orchestrator, single or batch)
    const requests = Array.isArray(rpcPayload) ? rpcPayload : [rpcPayload];
    if (requests.length === 0) {
      res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32601, message: 'Method not allowed' },
          message: 'Method not allowed',
        })
      );
      return;
    }

    const status = config.backendManager?.getStatus();
    const activeTier = config.backendManager?.getActiveTier?.() ?? status?.tier;
    const anvilMethodsActive =
      origin === undefined &&
      config.allowAnvilMethods === true &&
      isLocalTier(activeTier) &&
      status?.chainId === ANVIL_CHAIN_ID;

    for (const item of requests) {
      if (
        origin !== undefined &&
        typeof item?.method === 'string' &&
        (FORBIDDEN_BROWSER_METHODS.test(item.method) || ANVIL_ONLY_RPC_METHODS.has(item.method))
      ) {
        res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: item?.id ?? null,
            error: `FORBIDDEN_METHOD_FROM_BROWSER: ${item.method}`,
            message: `FORBIDDEN_METHOD_FROM_BROWSER: ${item.method}`,
          })
        );
        return;
      }

      const methodAllowed =
        item &&
        typeof item === 'object' &&
        typeof item.method === 'string' &&
        (ALLOWED_RPC_METHODS.has(item.method) || (anvilMethodsActive && ANVIL_ONLY_RPC_METHODS.has(item.method)));

      if (!methodAllowed) {
        res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: item?.id ?? null,
            error: { code: -32601, message: 'Method not allowed' },
            message: 'Method not allowed',
          })
        );
        return;
      }
    }

    if (isWallet && config.onExtensionRpc) {
      for (const item of requests) config.onExtensionRpc(item.method, item.params);
    }

    // 6. Pre-Broadcast Raw Transaction Gate (TOCTOU Defense)
    if (config.rawTxValidator) {
      for (const item of requests) {
        if (item?.method === 'eth_sendRawTransaction' && typeof item?.params?.[0] === 'string') {
          try {
            const rawBytes = item.params[0] as Hex;
            const parsedTx = parseTransaction(rawBytes);
            const recoveredFrom = await recoverTransactionAddress({
              serializedTransaction: rawBytes as Parameters<typeof recoverTransactionAddress>[0]['serializedTransaction'],
            });
            const check = await config.rawTxValidator(parsedTx, recoveredFrom);
            if (!check.valid) {
              res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: item?.id ?? null,
                  error: `TOCTOU_GATE_REJECTED: ${check.reason || 'Transaction mismatch with approval'}`,
                  message: `TOCTOU_GATE_REJECTED: ${check.reason || 'Transaction mismatch with approval'}`,
                })
              );
              return;
            }
          } catch (err: any) {
            res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: item?.id ?? null,
                error: `RAW_TX_DECODE_FAILED: ${err.message}`,
                message: `RAW_TX_DECODE_FAILED: ${err.message}`,
              })
            );
            return;
          }
        }
      }
    }

    // 7. If RpcBackendManager is configured, route dynamically through active backend
    if (config.backendManager) {
      const dispatchRes = await config.backendManager.dispatch(bodyStr, { origin, host });
      res.writeHead(dispatchRes.status, { ...corsHeaders, ...dispatchRes.headers });
      res.end(dispatchRes.body);
      return;
    }

    // Fallback: direct forward to the internal Helios/Anvil port. `internalHeliosRpcUrl` is checked at start-up,
    // so there is no default destination here: a missing URL must fail loudly rather than silently pick a port.
    const destUrl = config.internalHeliosRpcUrl!;
    config.onEgressRecord({
      dest: redactUrl(destUrl),
      bytes: Buffer.byteLength(bodyStr),
      purpose: requests.map((r: any) => r.method).join(','),
      methods: Array.from(new Set(requests.map((r: any) => r?.method).filter((m: unknown): m is string => typeof m === 'string'))),
      ...scopeFields(),
    });

    try {
      const upstreamRes = await fetch(destUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [INTERNAL_SECRET_HEADER]: config.internalSecret },
        body: bodyStr,
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      const upstreamText = await upstreamRes.text();
      res.writeHead(upstreamRes.status, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(upstreamText);
    } catch (err: any) {
      res.writeHead(502, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `UPSTREAM_UNREACHABLE: ${err.message}` }));
    }
  };
  const server = http.createServer((req, res) => {
    // Nothing a caller sends may reject unhandled: this listener runs inside the app, and Node ends the process on an
    // unhandled rejection. A client that hangs up mid-body, or a backend that throws, ends this one request only.
    runInEgressScope(scopeOf(req), () => handle(req, res)).catch(() => {
      if (res.headersSent || req.socket.destroyed) {
        res.destroy();
        return;
      }
      const origin = req.headers.origin;
      res.writeHead(502, {
        ...(origin !== undefined && allowedBrowserOrigins.has(origin) ? { 'Access-Control-Allow-Origin': origin } : {}),
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({ error: 'GATEWAY_ERROR' }));
    });
  });

  // Never bind 0.0.0.0 (§5.15)
  server.listen(config.listenPort, '127.0.0.1');
  return server;
}

export interface HeliosConfig {
  consensusRpcUrl: string;
  checkpoint?: `0x${string}` | string;
  executionRpcUrl: string;
  torSocksPort?: number;
}

/**
 * Backward compatibility helper for createHeliosRpcProxy
 */
export function createHeliosRpcProxy(config: HeliosConfig & { listenPort: number; internalSecret: string }): http.Server {
  if (!config.internalSecret) throw new Error('createHeliosRpcProxy: internalSecret is mandatory');
  const server = http.createServer(async (req, res) => {
    const { port } = server.address() as AddressInfo;
    if (!internalRequestAllowed(req, port, config.internalSecret)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ error: 'too_large' }));
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const bodyStr = Buffer.concat(chunks).toString('utf-8');

      const upstreamRes = await fetch(config.executionRpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      const data = await upstreamRes.text();
      res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
      res.end(data);
    } catch (err: any) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `HELIOS_UPSTREAM_ERROR: ${err.message}` }));
    }
  });

  server.listen(config.listenPort, '127.0.0.1');
  return server;
}
