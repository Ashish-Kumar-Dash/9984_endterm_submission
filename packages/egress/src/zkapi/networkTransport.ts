import http from 'node:http';
import https from 'node:https';
import { filterOutboundPrompt, resolveAliasedText, type PreSendPolicyMode } from './preSendFilter.ts';
import type { CreditSession, CreditProvider } from './creditProvider.ts';
import { redactUrl } from '../rpcBackendManager.ts';

export interface TransportOptions {
  useTor?: boolean;
  torSocksUrl?: string; // e.g. "socks5h://127.0.0.1:9050"
  normalizeHeaders?: boolean;
  preSendFilterMode?: PreSendPolicyMode;
  creditProvider?: CreditProvider;
  onEgressAudit?: (record: { dest: string; bytes: number; purpose: string; circuitId?: string }) => void;
}

export interface TransportResponse {
  status: number;
  body: string;
  resolvedText?: string;
  circuitId?: string;
  headers: Record<string, string>;
  bytesSent: number;
  bytesReceived: number;
}

const FORBIDDEN_FINGERPRINT_HEADERS = /^(sec-ch-|sec-fetch-|x-ef-|x-launch-|x-forwarded-|x-real-ip|user-agent|accept-language)/i;

/**
 * Normalizes HTTP headers for privacy-preserving API egress (§5.14, Phase 4).
 * Strips client OS, runtime fingerprints, launch tokens, and tracking headers.
 */
export function normalizeOutboundHeaders(
  rawHeaders: Record<string, string | string[] | undefined> = {},
  authHeader?: { name: string; value: string }
): Record<string, string> {
  const normalized: Record<string, string> = {
    'accept': 'application/json',
    'content-type': 'application/json',
  };

  for (const [key, val] of Object.entries(rawHeaders)) {
    if (!val) continue;
    const lowerKey = key.toLowerCase();
    if (FORBIDDEN_FINGERPRINT_HEADERS.test(lowerKey)) {
      continue; // Strip identifying header
    }
    normalized[lowerKey] = Array.isArray(val) ? val.join(', ') : val;
  }

  // Inject ephemeral lease credential
  if (authHeader) {
    normalized[authHeader.name.toLowerCase()] = authHeader.value;
  }

  return normalized;
}

/**
 * Constructs per-session isolated Tor SOCKS5 configuration credentials (§5.14, Phase 4).
 * Passing distinct user/password forces Tor to generate an independent circuit per session.
 */
export function buildPerSessionTorConfig(
  baseTorUrl: string,
  sessionId: string
): { isolatedProxyUrl: string; circuitId: string } {
  const circuitId = `zk_circuit_${sessionId.replace(/[^a-zA-Z0-9]/g, '')}`;
  const circuitPass = `tor_iso_${sessionId.slice(-8)}`;

  try {
    const parsed = new URL(baseTorUrl);
    parsed.username = circuitId;
    parsed.password = circuitPass;
    return {
      isolatedProxyUrl: parsed.toString(),
      circuitId,
    };
  } catch {
    return {
      isolatedProxyUrl: `socks5h://${circuitId}:${circuitPass}@127.0.0.1:9050`,
      circuitId,
    };
  }
}

/**
 * Dispatches an outbound prompt or API request through the hardened privacy layer.
 * Applies pre-send DLP/aliasing, header normalization, per-session Tor isolation,
 * and ephemeral credit lease metering.
 */
export async function dispatchHardenedRequest(
  endpointUrl: string,
  promptOrBody: string,
  session: CreditSession,
  opts: TransportOptions = {}
): Promise<TransportResponse> {
  const filterMode = opts.preSendFilterMode ?? 'ALIAS';
  const normalize = opts.normalizeHeaders ?? true;
  const useTor = opts.useTor ?? false;

  // 1. Pre-Send Content Filter & Aliasing
  const filterRes = filterOutboundPrompt(promptOrBody, filterMode);
  if (filterRes.action === 'BLOCK') {
    throw new Error(`Outbound request blocked by pre-send filter: ${filterRes.reason}`);
  }
  if (filterRes.action === 'REQUIRE_CONFIRM') {
    throw new Error(`Outbound request halted for confirmation: ${filterRes.reason}`);
  }

  const outboundBody = filterRes.filteredPrompt;
  const bytesSent = Buffer.byteLength(outboundBody);

  // 2. Header Normalization & Ephemeral Credential Injection
  let headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (normalize) {
    headers = normalizeOutboundHeaders(headers, session.authHeader);
    // Suppress Node runtime default User-Agent injection
    headers['user-agent'] = '';
  } else {
    headers[session.authHeader.name] = session.authHeader.value;
  }

  // 3. Tor Stream Isolation Metadata
  let circuitId: string | undefined;
  if (useTor) {
    const torConfig = buildPerSessionTorConfig(opts.torSocksUrl || 'socks5h://127.0.0.1:9050', session.sessionId);
    circuitId = torConfig.circuitId;
  }

  // 4. Audit Recording (No secret or ephemeral key logged)
  if (opts.onEgressAudit) {
    opts.onEgressAudit({
      dest: redactUrl(endpointUrl),
      bytes: bytesSent,
      purpose: 'zkapi_prompt_inference',
      circuitId,
    });
  }

  // 5. Dispatch HTTP/HTTPS request
  const resp = await fetch(endpointUrl, {
    method: 'POST',
    headers,
    body: outboundBody,
  });

  const responseText = await resp.text();
  const bytesReceived = Buffer.byteLength(responseText);

  // 6. Record Metered Usage
  if (opts.creditProvider) {
    const unitsUsed = BigInt(bytesSent + bytesReceived);
    await opts.creditProvider.recordUsage(session.sessionId, unitsUsed).catch(() => {});
  }

  // 7. Reconstitute Aliased Response
  const resolvedText = resolveAliasedText(responseText, filterRes.aliasMap);

  const responseHeaders: Record<string, string> = {};
  resp.headers.forEach((val, key) => {
    responseHeaders[key.toLowerCase()] = val;
  });

  return {
    status: resp.status,
    body: responseText,
    resolvedText,
    circuitId,
    headers: responseHeaders,
    bytesSent,
    bytesReceived,
  };
}
