import { z } from 'zod';

/** Provenance labels (architecture_v2 §5.3). Labels never upgrade automatically. */
export const Label = z.enum([
  'USER',
  'ADDRESS_BOOK',
  'ADDRESS_BOOK_FROM_EXTERNAL',
  'CHAIN_VERIFIED',
  'UNTRUSTED_EXTERNAL',
  'AGENT_PROPOSED',
]);
export type Label = z.infer<typeof Label>;

/** Where an external document came from. */
export const DocOrigin = z.enum(['UPLOAD', 'PASTED', 'URL']);
export type DocOrigin = z.infer<typeof DocOrigin>;

/** 0x + 40 hex characters (any case; EIP-55 status is carried separately). */
export const AddressHex = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'expected 0x + 40 hex characters');

/** 0x + 64 hex characters. */
export const Bytes32Hex = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'expected 0x + 64 hex characters');

/** Lowercase hex SHA-256 digest (64 characters, no 0x). */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase sha256 hex digest');

/** Plain decimal string as parsed by code from ASCII digits: "50", "0.05", "1234.56". */
export const DecimalString = z.string().regex(/^\d+(\.\d+)?$/, 'expected an ASCII decimal string');
