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
import { redactUrl } from './rpcBackendManager.ts';

export class ProxyUnreachableError extends Error {
  readonly proxyUrl: string;

  constructor(message: string, proxyUrl: string) {
    super(`FAIL-CLOSED: SOCKS5 proxy unreachable (${redactUrl(proxyUrl)}). Operation aborted. ${message}`);
    this.name = 'ProxyUnreachableError';
    this.proxyUrl = proxyUrl;
  }
}

/** Error reaching a specific remote host/circuit through an otherwise reachable SOCKS5 proxy (allows RPC failover). */
export class SocksTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SocksTargetError';
  }
}

export interface SocksProxyConfig {
  enabled: boolean;
  proxyUrl: string; // e.g. "socks5h://127.0.0.1:9050"
  timeoutMs?: number;
  circuitIsolation?: boolean;
  fallbackOnUnreachable?: boolean;
}

/**
 * Creates a raw TCP socket through SOCKS5 proxy with remote DNS resolution (socks5h).
 */
export async function connectViaSocks5(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  auth?: { username: string; password?: string },
  timeoutMs = 15000
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);

    let cleanedUp = false;
    let proxyReady = false;
    const cleanup = (err?: Error, targetFailure = false) => {
      if (cleanedUp) return;
      cleanedUp = true;
      socket.removeAllListeners();
      if (err) {
        socket.destroy();
        reject(
          targetFailure
            ? (err instanceof SocksTargetError ? err : new SocksTargetError(err.message))
            : new ProxyUnreachableError(err.message, `socks5h://${proxyHost}:${proxyPort}`)
        );
      }
    };

    socket.on('error', (err) => cleanup(err, proxyReady));
    socket.on('timeout', () => cleanup(new Error(proxyReady ? `SOCKS5 circuit to ${targetHost} timed out after ${timeoutMs}ms` : `Connection to SOCKS5 proxy timed out after ${timeoutMs}ms`), proxyReady));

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
          // Proxy handshake + auth succeeded, so the proxy itself is reachable; CONNECT errors below (except 0x02 ruleset) are per-target/circuit failures.
          proxyReady = true;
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
              const targetFailure = status !== undefined && status !== 0x02;
              cleanup(new Error(`SOCKS5 CONNECT to ${targetHost} rejected with status code 0x${status?.toString(16)}`), targetFailure);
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
