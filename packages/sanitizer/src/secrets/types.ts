import type { BlockKind } from '@acl/interfaces';

/**
 * One detector hit on the normalised working text. Findings never carry the secret value; only
 * HEX32_HASH keeps its value because a classified transaction hash is public (it becomes a $hash handle).
 */
export type Finding =
  | { kind: BlockKind; action: 'BLOCK'; start: number; end: number; crossTurn?: boolean }
  | { kind: 'BIP39_PARTIAL'; action: 'REDACT'; start: number; end: number; crossTurn?: boolean }
  | { kind: 'XPUB'; action: 'REDACT'; start: number; end: number }
  /** A WIF key with a bad checksum, or 32 bytes in Base58 that are not a known address's key: never shown. */
  | { kind: 'BASE58_KEY'; action: 'REDACT'; start: number; end: number }
  | { kind: 'HEX32_PENDING'; action: 'REDACT'; start: number; end: number; ref: string; crossTurn?: boolean }
  /** 48..63 hex digits: most of a key (or noise), never shown. */
  | { kind: 'HEX_PARTIAL'; action: 'REDACT'; start: number; end: number }
  | { kind: 'HEX32_HASH'; action: 'KEEP'; start: number; end: number; value: `0x${string}` };

/** Severity order used to pick the reported block kind when several detectors fire. */
export const BLOCK_PRIORITY: readonly BlockKind[] = ['PRIVATE_KEY', 'BIP39', 'XPRV', 'KEYSTORE', 'REGISTRY_SECRET'];
