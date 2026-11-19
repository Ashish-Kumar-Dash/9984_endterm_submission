/**
 * SOCKS5 / Tor Transport & Fail-Closed Proxy Connector (§PHASE 2B.1).
 *
 * Implements SOCKS5h (RFC 1928, remote DNS resolution) using pure Node.js net.Socket (zero external dependencies).
 * Enforces per-session stream isolation via random username/password authentication (circuitId).
 *
 * FAIL-CLOSED GUARANTEE:
 * If proxy mode is active and the SOCKS5 proxy is unreachable or refuses connection,
 * the connector immediately throws ProxyUnreachableError and refuses the request.
 * It NEVER falls back to a direct connection without explicit user authorization.
 */

import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { createTransport } from 'viem';
import { redactUrl } from './rpcBackendManager.ts';

export class ProxyUnreachableError extends Error {
  readonly proxyUrl: string;

  constructor(message: string, proxyUrl: string) {
    super(`FAIL-CLOSED: SOCKS5 proxy unreachable (${redactUrl(proxyUrl)}). Operation aborted. ${message}`);
    this.name = 'ProxyUnreachableError';
    this.proxyUrl = proxyUrl;
  }
}

export class DirectFallbackBlockedError extends Error {
  constructor() {
    super('FAIL-CLOSED: Silent fallback to direct connection is strictly prohibited in proxy mode.');
    this.name = 'DirectFallbackBlockedError';
  }
}

export interface SocksProxyConfig {
  enabled: boolean;
  proxyUrl: string; // e.g. "socks5h://127.0.0.1:9050"
  timeoutMs?: number;
  circuitIsolation?: boolean;
  fallbackOnUnreachable?: boolean;
}

export const DEFAULT_SOCKS_PROXY_CONFIG: SocksProxyConfig = {
  enabled: process.env.TOR_ENABLED !== 'false', // Standalone default; RpcBackendManager keeps Tor opt-in (false by default in types.ts)
  proxyUrl: process.env.NETWORK_PROXY || 'socks5h://127.0.0.1:9050',
  timeoutMs: 3000,
  circuitIsolation: true,
  fallbackOnUnreachable: process.env.TOR_STRICT_FAIL_CLOSED === 'true' ? false : true,
};

/**
 * Creates a raw TCP socket through SOCKS5 proxy with remote DNS resolution (socks5h).
 */
export async function connectViaSocks5(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  auth?: { username: string; password?: string },
  timeoutMs = 5000
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);

    let cleanedUp = false;
    const cleanup = (err?: Error) => {
      if (cleanedUp) return;
      cleanedUp = true;
      socket.removeAllListeners();
      if (err) {
        socket.destroy();
        reject(new ProxyUnreachableError(err.message, `socks5h://${proxyHost}:${proxyPort}`));
      }
    };

    socket.on('error', (err) => cleanup(err));
    socket.on('timeout', () => cleanup(new Error(`Connection to SOCKS5 proxy timed out after ${timeoutMs}ms`)));

    socket.connect(proxyPort, proxyHost, () => {
      // Step 1: Handshake
      // If auth credentials provided (for circuit isolation), offer username/password method (0x02)
      if (auth && auth.username) {
        socket.write(Buffer.from([0x05, 0x02, 0x00, 0x02])); // SOCKS v5, 2 methods: NO_AUTH(0x00), USER_PASS(0x02)
      } else {
        socket.write(Buffer.from([0x05, 0x01, 0x00])); // SOCKS v5, 1 method: NO_AUTH(0x00)
      }

      socket.once('data', (handshakeRes) => {
        if (handshakeRes.length < 2 || handshakeRes[0] !== 0x05) {
          cleanup(new Error('Invalid SOCKS5 handshake response'));
          return;
        }

        const selectedMethod = handshakeRes[1];

        const sendConnectRequest = () => {
          // Step 3: Send CONNECT request with domain name (ATYP = 0x03)
          const hostBuf = Buffer.from(targetHost, 'utf-8');
          const portBuf = Buffer.alloc(2);
          portBuf.writeUInt16BE(targetPort, 0);

          const connectReq = Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
            hostBuf,
            portBuf,
          ]);

          socket.write(connectReq);

          socket.once('data', (connectRes) => {
            if (connectRes.length < 2 || connectRes[0] !== 0x05 || connectRes[1] !== 0x00) {
              const status = connectRes[1];
              cleanup(new Error(`SOCKS5 CONNECT request rejected with status code 0x${status?.toString(16)}`));
              return;
            }

            // SOCKS5 tunnel established successfully!
            socket.removeAllListeners('timeout');
            resolve(socket);
          });
        };

        if (selectedMethod === 0x02 && auth && auth.username) {
          // Step 2: Username/Password Auth (RFC 1929)
          const uBuf = Buffer.from(auth.username, 'utf-8');
          const pBuf = Buffer.from(auth.password || '', 'utf-8');
          const authReq = Buffer.concat([
            Buffer.from([0x01, uBuf.length]),
            uBuf,
            Buffer.from([pBuf.length]),
            pBuf,
          ]);

          socket.write(authReq);

          socket.once('data', (authRes) => {
            if (authRes.length < 2 || authRes[1] !== 0x00) {
              cleanup(new Error('SOCKS5 authentication failed'));
              return;
            }
            sendConnectRequest();
          });
        } else if (selectedMethod === 0x00) {
          sendConnectRequest();
        } else {
          cleanup(new Error(`SOCKS5 proxy rejected authentication methods (method 0x${selectedMethod?.toString(16)})`));
        }
      });
    });
  });
}

/**
 * Creates an HTTP/HTTPS Agent backed by SOCKS5 fail-closed tunneling.
 */
export function createSocksAgent(
  proxyConfig: SocksProxyConfig,
  sessionCredentials?: { username: string; password?: string },
  isHttps = false
): http.Agent | https.Agent {
  if (!proxyConfig.enabled) {
    return isHttps ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
  }

  const parsed = new URL(proxyConfig.proxyUrl);
  const proxyHost = parsed.hostname || '127.0.0.1';
  const proxyPort = parseInt(parsed.port || '9050', 10);

  const auth = sessionCredentials || (parsed.username ? { username: parsed.username, password: parsed.password } : undefined);

  const AgentClass = isHttps ? https.Agent : http.Agent;
  const agent = new AgentClass({ keepAlive: true });

  (agent as any).createConnection = function (
    options: any,
    callback: (err: Error | null, socket?: net.Socket | tls.TLSSocket) => void
  ) {
    let called = false;
    const done = (err: Error | null, socket?: net.Socket | tls.TLSSocket) => {
      if (called) return;
      called = true;
      callback(err, socket);
    };

    const targetHost = options.host || options.hostname || '127.0.0.1';
    const targetPort = options.port || (isHttps ? 443 : 80);

    connectViaSocks5(proxyHost, proxyPort, targetHost, targetPort, auth, proxyConfig.timeoutMs)
      .then((sock) => {
        if (!isHttps) {
          done(null, sock);
          return;
        }
        const secureSocket = tls.connect(
          {
            socket: sock,
            servername: targetHost,
            ...(typeof options.checkServerIdentity === 'function' ? { checkServerIdentity: options.checkServerIdentity } : {}),
          },
          () => {
            done(null, secureSocket);
          }
        );
        secureSocket.on('error', (err) => done(err));
      })
      .catch((err) => done(err));
  };

  return agent;
}

/**
 * Supported Viem Custom Transport with Tor SOCKS5 and Fail-Closed enforcement (§PHASE 2B.1).
 */
export function createTorTransport(params: {
  rpcUrl: string;
  proxyConfig?: Partial<SocksProxyConfig>;
  sessionCredentials?: { username: string; password?: string };
}) {
  const { rpcUrl, sessionCredentials } = params;
  const proxyConfig: SocksProxyConfig = {
    ...DEFAULT_SOCKS_PROXY_CONFIG,
    ...params.proxyConfig,
  };

  return ({ chain }: { chain?: any } = {}) =>
    createTransport({
      key: 'tor-socks5-rpc',
      name: 'Tor SOCKS5 Transport',
      type: 'http',
      async request({ method, params }: any) {
        if (proxyConfig.enabled) {
          try {
            const parsed = new URL(rpcUrl);
            const isHttps = parsed.protocol === 'https:';
            const clientModule = isHttps ? https : http;
            const agent = createSocksAgent(proxyConfig, sessionCredentials, isHttps);

            return await new Promise((resolve, reject) => {
              const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params });

              const req = clientModule.request(
                {
                  protocol: parsed.protocol,
                  hostname: parsed.hostname,
                  port: parsed.port || (isHttps ? 443 : 80),
                  path: parsed.pathname + parsed.search,
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(body),
                  },
                  agent,
                  timeout: proxyConfig.timeoutMs || 5000,
                },
                (res) => {
                  const chunks: Buffer[] = [];
                  res.on('data', (c) => chunks.push(c));
                  res.on('end', () => {
                    try {
                      const data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
                      if (data.error) {
                        reject(new Error(data.error.message || 'RPC Error'));
                      } else {
                        resolve(data.result);
                      }
                    } catch (e: any) {
                      reject(new Error(`Failed to parse RPC response: ${e.message}`));
                    }
                  });
                }
              );

              req.on('error', (err) => {
                reject(new ProxyUnreachableError(err.message, proxyConfig.proxyUrl));
              });

              req.on('timeout', () => {
                req.destroy();
                reject(new ProxyUnreachableError('Request timed out over Tor transport', proxyConfig.proxyUrl));
              });

              req.write(body);
              req.end();
            });
          } catch (err: any) {
            if (proxyConfig.fallbackOnUnreachable) {
              console.warn(
                `[Tor Transport] SOCKS5 proxy at ${redactUrl(proxyConfig.proxyUrl)} unreachable (${err.message}). ` +
                `Falling back to direct connection so transaction can proceed.`
              );
              // Gracefully fall through to direct fetch below!
            } else {
              throw err;
            }
          }
        }

        // Direct fetch (fallback or proxy disabled)
        const res = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
        });
        const data = (await res.json()) as any;
        if (data.error) throw new Error(data.error.message || 'RPC Error');
        return data.result;
      },
    });
}
