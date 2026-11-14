import { containsSecret } from '@acl/sanitizer';
import { redactUrl } from '../rpcBackendManager.ts';

const BEARER_TOKEN_REGEX = /Bearer\s+([A-Za-z0-9_\-.]+)/gi;
const HEX64_REGEX = /(?<![0-9a-zA-Z])0x[0-9a-fA-F]{64}(?![0-9a-zA-Z])/g;
const ZK_NOTE_SECRET_REGEX = /zkapi_mock_lease_[0-9a-fA-F]{32}/gi;

/**
 * Redacts secret material, private keys, note preimages, and ephemeral lease keys (§5.14, Phase 3).
 */
export function redactSensitiveText(text: string): string {
  if (!text) return '';

  let sanitized = text;

  // 1. Redact Bearer Lease Tokens
  sanitized = sanitized.replace(BEARER_TOKEN_REGEX, 'Bearer [REDACTED_LEASE_KEY]');
  sanitized = sanitized.replace(ZK_NOTE_SECRET_REGEX, '[REDACTED_LEASE_KEY]');

  // 2. Redact 64-hex strings (private keys, nullifier secrets, raw seeds)
  sanitized = sanitized.replace(HEX64_REGEX, '[REDACTED_SECRET_KEY]');

  // 3. Redact full URLs
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (url) => redactUrl(url));

  // 4. Fallback DLP check: If any secret phrase remains, scrub whole string
  if (containsSecret(sanitized)) {
    return '[REDACTED_SECRET_MATERIAL]';
  }

  return sanitized;
}

export interface LoggerSink {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  debug: (msg: string) => void;
}

/**
 * Creates a redacting logger that guarantees no secret or lease key can be emitted.
 */
export function createRedactingLogger(sink: Partial<LoggerSink> = {}): LoggerSink {
  const defaultSink: LoggerSink = {
    info: (msg) => console.log(`[INFO] ${redactSensitiveText(msg)}`),
    warn: (msg) => console.warn(`[WARN] ${redactSensitiveText(msg)}`),
    error: (msg) => console.error(`[ERROR] ${redactSensitiveText(msg)}`),
    debug: (msg) => console.debug(`[DEBUG] ${redactSensitiveText(msg)}`),
  };

  return {
    info: (msg) => (sink.info ? sink.info(redactSensitiveText(msg)) : defaultSink.info(msg)),
    warn: (msg) => (sink.warn ? sink.warn(redactSensitiveText(msg)) : defaultSink.warn(msg)),
    error: (msg) => (sink.error ? sink.error(redactSensitiveText(msg)) : defaultSink.error(msg)),
    debug: (msg) => (sink.debug ? sink.debug(redactSensitiveText(msg)) : defaultSink.debug(msg)),
  };
}

