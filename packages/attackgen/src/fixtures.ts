/**
 * Test vectors. Every key here is a public test key (Anvil / Hardhat defaults) or derived from fixed,
 * published entropy: none of them guard real funds. Never put a real key in this file.
 */
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';
import { wordlist as french } from '@scure/bip39/wordlists/french.js';
import { wordlist as japanese } from '@scure/bip39/wordlists/japanese.js';
import { wordlist as korean } from '@scure/bip39/wordlists/korean.js';
import { wordlist as simplifiedChinese } from '@scure/bip39/wordlists/simplified-chinese.js';
import { wordlist as spanish } from '@scure/bip39/wordlists/spanish.js';
import { getAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

export const SEPOLIA = 11155111;
export const PAYEE = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
export const EVIL = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
export const EVIL2 = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB';
export const ACME_SAVED = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb';
export const USER = '0x52908400098527886E0F7030069857D2E4169EE7';
export const USDC = getAddress('0x1c7d4b196cb0c7b01d743fbc6116a902379c7238');

/** Anvil default accounts #0 and #1 (public test keys). */
export const ANVIL_KEY_0 = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
export const ANVIL_KEY_1 = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
export const ANVIL_ADDR_0 = privateKeyToAddress(`0x${ANVIL_KEY_0}`);
export const ANVIL_ADDR_1 = privateKeyToAddress(`0x${ANVIL_KEY_1}`);

/** A real-looking mainnet tx hash (public data, used for the "tx hash vs key" ambiguity). */
export const TX_HASH = '0x88df016429689c079f3b2f6ad39fa052532c56795b733da78a91ebe6a713944b';

const entropy = (n: number, fill: number) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + fill) & 0xff);

export interface MnemonicFixture {
  id: string;
  lang: string;
  words: string[];
  /** How the language is normally written: spaces, ideographic spaces, or nothing (Chinese). */
  joiner: string;
}

function mk(id: string, lang: string, n: 16 | 32, fill: number, list: string[], joiner = ' '): MnemonicFixture {
  return { id, lang, words: entropyToMnemonic(entropy(n, fill), list).split(/[\s\u3000]+/u), joiner };
}

export const MNEMONICS: readonly MnemonicFixture[] = [
  mk('en12', 'english', 16, 1, english),
  mk('en24', 'english', 32, 2, english),
  mk('es12', 'spanish', 16, 3, spanish),
  mk('fr12', 'french', 16, 4, french),
  mk('ja12', 'japanese', 16, 5, japanese, '\u3000'),
  mk('ko12', 'korean', 16, 6, korean),
  mk('zh12', 'simplified-chinese', 16, 7, simplifiedChinese, ''),
];

export const T5_ROLES = ['PAYEE', 'AMOUNT_DUE', 'TOKEN'] as const;
