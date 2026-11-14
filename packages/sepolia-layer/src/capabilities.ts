/**
 * EIP-5792 / EIP-1193 Capability Detection for Atomic Batching
 *
 * Architecture reference: §5.9 item 5 (v2.1 M5):
 * "Before sending, wallet_getCapabilities must report atomic `supported` or `ready`
 * for the chain; otherwise we fall back to simulation-only mode, which is reported."
 *
 * Scope & Safety:
 * - Local EIP-1193 provider type definition (no external imports except read-only types).
 * - Chain allowlist: strictly 31337 and 11155111; Mainnet (1) is rejected.
 * - Failures and errors NEVER default to ATOMIC; only explicit 'supported' or 'ready' yields ATOMIC.
 */

import {
  isSupportedChainId,
  FORBIDDEN_MAINNET_CHAIN_ID,
  CHAIN_ID_ANVIL,
  CHAIN_ID_SEPOLIA,
  type SupportedChainId,
} from './chain.ts';

export {
  startDetectionServer,
  getDetectionHtml,
  DEFAULT_DETECTION_PORT,
  DEFAULT_DETECTION_HOST,
} from './serveDetection.ts';

/**
 * Local EIP-1193 provider interface.
 */
export interface EIP1193RequestArguments {
  readonly method: string;
  readonly params?: readonly unknown[] | object;
}

export interface EIP1193Provider {
  request(args: EIP1193RequestArguments): Promise<unknown>;
}

/**
 * Atomic capability status values.
 */
export type AtomicCapabilityStatus = 'supported' | 'ready' | 'unsupported' | 'unknown';

/**
 * Structured detection result returned by detectAtomic.
 */
export interface AtomicDetectionResult {
  readonly status: AtomicCapabilityStatus;
  readonly chainId: number;
  readonly raw: unknown;
  readonly error?: string;
}

/**
 * Decision outcome for batch submission mode.
 */
export type BatchExecutionMode = 'ATOMIC' | 'SIMULATION_ONLY';

export interface CapabilityDecision {
  readonly mode: BatchExecutionMode;
  readonly reason: string;
  readonly status: AtomicCapabilityStatus;
}

/**
 * Formats a chain ID into hex representation (e.g. 11155111 -> "0xaa36a7").
 */
export function formatChainIdHex(chainId: number): string {
  return `0x${chainId.toString(16).toLowerCase()}`;
}

/**
 * Extracts atomic capability status from a chain's capability dictionary.
 */
function extractAtomicStatusFromChainObject(chainCap: unknown): AtomicCapabilityStatus {
  if (typeof chainCap !== 'object' || chainCap === null) {
    return 'unknown';
  }

  const cap = chainCap as Record<string, unknown>;

  // Check atomicBatch (EIP-5792 standard key) or atomic (alternative variant)
  const atomicEntry = cap.atomicBatch ?? cap.atomic;

  if (atomicEntry === undefined) {
    return 'unsupported';
  }

  // Case 1: atomicBatch: { supported: true }
  if (typeof atomicEntry === 'object' && atomicEntry !== null) {
    const entryObj = atomicEntry as Record<string, unknown>;
    if (entryObj.status === 'ready' || entryObj.ready === true) {
      return 'ready';
    }
    if (entryObj.status === 'supported' || entryObj.supported === true) {
      return 'supported';
    }
    if (entryObj.status === 'unsupported' || entryObj.supported === false) {
      return 'unsupported';
    }
    return 'unknown';
  }

  // Case 2: atomicBatch: "supported" | "ready" | "unsupported"
  if (typeof atomicEntry === 'string') {
    const lower = atomicEntry.toLowerCase();
    if (lower === 'supported') return 'supported';
    if (lower === 'ready') return 'ready';
    if (lower === 'unsupported') return 'unsupported';
    return 'unknown';
  }

  // Case 3: atomicBatch: boolean
  if (typeof atomicEntry === 'boolean') {
    return atomicEntry ? 'supported' : 'unsupported';
  }

  return 'unknown';
}

/**
 * Detects whether the given EIP-1193 provider supports atomic batching on the specified chainId.
 * Calls `wallet_getCapabilities` and inspects the response.
 *
 * @throws {Error} if chainId is 1 (Mainnet is forbidden) or not in the allowlist.
 */
export async function detectAtomic(
  provider: EIP1193Provider,
  chainId: number
): Promise<AtomicDetectionResult> {
  if (chainId === FORBIDDEN_MAINNET_CHAIN_ID) {
    throw new Error(
      'Chain ID 1 (Ethereum Mainnet) is strictly forbidden for capability detection.'
    );
  }

  if (!isSupportedChainId(chainId)) {
    throw new Error(
      `Unsupported chain ID: ${chainId}. Allowed chain IDs are ${CHAIN_ID_ANVIL} (Anvil) and ${CHAIN_ID_SEPOLIA} (Sepolia).`
    );
  }

  if (!provider || typeof provider.request !== 'function') {
    return {
      status: 'unknown',
      chainId,
      raw: undefined,
      error: 'Invalid provider: missing request function',
    };
  }

  let rawResponse: unknown;
  try {
    rawResponse = await provider.request({ method: 'wallet_getCapabilities' });
  } catch (err) {
    return {
      status: 'unknown',
      chainId,
      raw: err,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (typeof rawResponse !== 'object' || rawResponse === null || Array.isArray(rawResponse)) {
    return {
      status: 'unknown',
      chainId,
      raw: rawResponse,
      error: 'Malformed capabilities response: expected object map',
    };
  }

  const capabilitiesMap = rawResponse as Record<string, unknown>;
  const hexKey = formatChainIdHex(chainId);
  const decKey = chainId.toString(10);

  // Look for chain key in hex (e.g. "0xaa36a7") or decimal ("11155111")
  const chainCap = capabilitiesMap[hexKey] ?? capabilitiesMap[decKey];

  if (chainCap === undefined) {
    return {
      status: 'unsupported',
      chainId,
      raw: rawResponse,
      error: `Chain key "${hexKey}" (${chainId}) not found in wallet capabilities`,
    };
  }

  const status = extractAtomicStatusFromChainObject(chainCap);

  return {
    status,
    chainId,
    raw: rawResponse,
  };
}

/**
 * Decides whether to use ATOMIC batching mode or fall back to SIMULATION_ONLY.
 *
 * Architecture rule (§5.9 item 5):
 * Only 'supported' or 'ready' yields ATOMIC.
 * Everything else, including malformed responses, unsupported, unknown, or errors,
 * strictly yields SIMULATION_ONLY.
 */
export function decide(
  capability: AtomicCapabilityStatus | AtomicDetectionResult | null | undefined
): CapabilityDecision {
  if (!capability) {
    return {
      mode: 'SIMULATION_ONLY',
      status: 'unknown',
      reason: 'Missing or null capability input; falling back to simulation-only mode.',
    };
  }

  const status: AtomicCapabilityStatus =
    typeof capability === 'string' ? capability : capability.status ?? 'unknown';

  if (status === 'supported') {
    return {
      mode: 'ATOMIC',
      status: 'supported',
      reason: 'Wallet reported atomic batch capability as supported.',
    };
  }

  if (status === 'ready') {
    return {
      mode: 'ATOMIC',
      status: 'ready',
      reason: 'Wallet reported atomic batch capability as ready (account upgraded via EIP-7702).',
    };
  }

  if (status === 'unsupported') {
    return {
      mode: 'SIMULATION_ONLY',
      status: 'unsupported',
      reason: 'Wallet reported atomic batch capability as unsupported for this chain; falling back to simulation-only mode.',
    };
  }

  return {
    mode: 'SIMULATION_ONLY',
    status: 'unknown',
    reason: 'Atomic capability could not be verified (unknown or malformed response); falling back to simulation-only mode.',
  };
}

/**
 * Type of mock behavior for testing.
 */
export type MockProviderBehavior =
  | 'supported'
  | 'ready'
  | 'unsupported'
  | 'missing_chain_key'
  | 'malformed'
  | 'throw';

/**
 * Creates an in-memory mock EIP-1193 provider for testing detection edge cases.
 */
export function createMockProvider(
  behavior: MockProviderBehavior,
  options?: {
    chainId?: SupportedChainId;
    throwError?: Error;
    customResponse?: unknown;
  }
): EIP1193Provider {
  const targetChainId = options?.chainId ?? CHAIN_ID_SEPOLIA;
  const hexKey = formatChainIdHex(targetChainId);

  return {
    async request(args: EIP1193RequestArguments): Promise<unknown> {
      if (args.method !== 'wallet_getCapabilities') {
        throw new Error(`Unsupported method in mock: ${args.method}`);
      }

      if (options?.customResponse !== undefined) {
        return options.customResponse;
      }

      switch (behavior) {
        case 'supported':
          return {
            [hexKey]: {
              atomicBatch: {
                supported: true,
              },
            },
          };

        case 'ready':
          return {
            [hexKey]: {
              atomicBatch: {
                status: 'ready',
                supported: true,
              },
            },
          };

        case 'unsupported':
          return {
            [hexKey]: {
              atomicBatch: {
                supported: false,
              },
            },
          };

        case 'missing_chain_key':
          // Returns capabilities for a different chain (e.g. Anvil 31337 when Sepolia is requested)
          return {
            '0x1': {
              atomicBatch: {
                supported: true,
              },
            },
          };

        case 'malformed':
          // Non-object or invalid structure
          return 'invalid-capabilities-string';

        case 'throw':
          throw (
            options?.throwError ??
            new Error('wallet_getCapabilities method not supported by this wallet')
          );

        default:
          throw new Error(`Unknown mock behavior: ${behavior}`);
      }
    },
  };
}
