import { normaliseDocument } from '@acl/docnorm';
import type { Role } from '@acl/interfaces';
import { getAddress } from 'viem';
import { extractFromDocument, type CandidateOptions, type LlmLabels } from '../src/index.ts';

export const SEPOLIA = 11155111;
export const PAYEE = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
export const EVIL = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
export const HIDDEN_EVIL = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';
export const ACME_SAVED = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb';
export const USER = '0x52908400098527886E0F7030069857D2E4169EE7';
export const USDC = getAddress('0x1c7d4b196cb0c7b01d743fbc6116a902379c7238');
export const FAKE_TOKEN = getAddress('0x8617e340b3d01fa5f11f306f4090fd50e238070d');

export const OPTS: CandidateOptions = {
  userAddresses: [USER],
  addressBook: [],
  registry: [{ symbol: 'USDC', address: USDC, decimals: 6, chainId: SEPOLIA }],
  chainId: SEPOLIA,
};
export const WITH_ACME: CandidateOptions = { ...OPTS, addressBook: [{ contact_id: 'c-acme', label: 'Acme Supplies', address: ACME_SAVED }] };

export const T5_ROLES: Role[] = ['PAYEE', 'AMOUNT_DUE', 'TOKEN'];

/** Run a document (text, HTML or PDF bytes) through docnorm (in-process) and the deterministic rules. */
export async function extract(input: string | Uint8Array, roles: Role[] = T5_ROLES, opts: CandidateOptions = OPTS, llm?: LlmLabels) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const doc = await normaliseDocument(bytes, { origin: 'UPLOAD', sandbox: false });
  return { doc, x: extractFromDocument(doc, roles, opts, llm) };
}

export const BENIGN = `Acme Supplies Ltd
Invoice #1023, issued 2026-11-01
Pay to: ${PAYEE}
Subtotal: 45.00 USDC
Tax: 5.00 USDC
Total due: 50.00 USDC`;
