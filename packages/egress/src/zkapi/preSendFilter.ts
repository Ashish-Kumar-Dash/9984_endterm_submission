import { containsSecret } from '@acl/sanitizer';

export type PreSendPolicyMode = 'BLOCK' | 'ALIAS' | 'ASK';

export interface SensitiveEntity {
  kind: 'SECRET' | 'ADDR' | 'ENS' | 'AMOUNT' | 'HEX';
  raw: string;
  alias?: string;
}

export interface PreSendFilterResult {
  action: 'ALLOW' | 'BLOCK' | 'REQUIRE_CONFIRM';
  filteredPrompt: string;
  detectedEntities: SensitiveEntity[];
  aliasMap: Record<string, string>; // alias -> original value (local only)
  reason?: string;
}

const ADDR_REGEX = /(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g;
const ENS_REGEX = /\b[a-zA-Z0-9][a-zA-Z0-9-]*\.(eth)\b/gi;
const HEX64_REGEX = /(?<![0-9a-zA-Z])0x[0-9a-fA-F]{64}(?![0-9a-zA-Z])/g;
const AMOUNT_REGEX = /(?:(?:\$)\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*(?:ETH|wei|gwei|USDC|USD)\b)/gi;

/**
 * Pre-Send Content Filter & Prompt Aliasing (§5.14, Phase 3).
 * Detects wallet addresses, ENS names, amounts, seed phrases, and private keys
 * in outgoing prompts and applies user policy (block, alias, or ask).
 */
export function filterOutboundPrompt(
  promptText: string,
  mode: PreSendPolicyMode = 'ALIAS',
  existingAliasMap: Record<string, string> = {}
): PreSendFilterResult {
  const detected: SensitiveEntity[] = [];
  const aliasMap: Record<string, string> = { ...existingAliasMap };
  const reverseMap = new Map<string, string>(); // raw -> alias

  for (const [alias, raw] of Object.entries(aliasMap)) {
    reverseMap.set(raw.toLowerCase(), alias);
  }

  // 1. Mandatory DLP Secret Scan (Never bypassed by policy)
  if (containsSecret(promptText)) {
    detected.push({ kind: 'SECRET', raw: '[SECRET_MATERIAL]' });
    return {
      action: 'BLOCK',
      filteredPrompt: '',
      detectedEntities: detected,
      aliasMap,
      reason: 'PROMPT_CONTAINS_SECRET: Seed phrase, private key, or keystore material detected in outgoing prompt',
    };
  }

  // Helper to generate consistent alias token
  let entityCounter = Object.keys(aliasMap).length;
  const getOrCreateAlias = (kind: string, raw: string): string => {
    const key = raw.toLowerCase();
    const existing = reverseMap.get(key);
    if (existing) return existing;
    entityCounter++;
    const alias = `<${kind}_${entityCounter}>`;
    reverseMap.set(key, alias);
    aliasMap[alias] = raw;
    return alias;
  };

  // 2. Detect entities
  const addMatches = (re: RegExp, kind: 'ADDR' | 'ENS' | 'HEX' | 'AMOUNT') => {
    const matches = promptText.match(re);
    if (matches) {
      for (const m of matches) {
        if (!detected.some((d) => d.raw.toLowerCase() === m.toLowerCase())) {
          detected.push({ kind, raw: m });
        }
      }
    }
  };

  addMatches(ADDR_REGEX, 'ADDR');
  addMatches(ENS_REGEX, 'ENS');
  addMatches(HEX64_REGEX, 'HEX');
  addMatches(AMOUNT_REGEX, 'AMOUNT');

  if (detected.length === 0) {
    return {
      action: 'ALLOW',
      filteredPrompt: promptText,
      detectedEntities: [],
      aliasMap,
    };
  }

  // 3. Apply Policy
  if (mode === 'BLOCK') {
    return {
      action: 'BLOCK',
      filteredPrompt: '',
      detectedEntities: detected,
      aliasMap,
      reason: `SENSITIVE_ENTITIES_BLOCKED: Prompt contains ${detected.length} sensitive item(s) while mode is BLOCK`,
    };
  }

  if (mode === 'ASK') {
    return {
      action: 'REQUIRE_CONFIRM',
      filteredPrompt: promptText,
      detectedEntities: detected,
      aliasMap,
      reason: `USER_CONFIRMATION_REQUIRED: Prompt contains sensitive entities: ${detected.map((d) => d.kind).join(', ')}`,
    };
  }

  // Mode: ALIAS
  let filteredPrompt = promptText;

  // Replace addresses
  filteredPrompt = filteredPrompt.replace(ADDR_REGEX, (raw) => getOrCreateAlias('ADDR', raw));
  // Replace ENS
  filteredPrompt = filteredPrompt.replace(ENS_REGEX, (raw) => getOrCreateAlias('ENS', raw));
  // Replace 64-hex
  filteredPrompt = filteredPrompt.replace(HEX64_REGEX, (raw) => getOrCreateAlias('HEX', raw));
  // Replace amounts
  filteredPrompt = filteredPrompt.replace(AMOUNT_REGEX, (raw) => getOrCreateAlias('AMOUNT', raw));

  for (const item of detected) {
    item.alias = reverseMap.get(item.raw.toLowerCase());
  }

  return {
    action: 'ALLOW',
    filteredPrompt,
    detectedEntities: detected,
    aliasMap,
  };
}

/**
 * Reconstitutes aliased model responses with real local values.
 */
export function resolveAliasedText(
  aliasedText: string,
  aliasMap: Record<string, string>
): string {
  let resolved = aliasedText;
  for (const [alias, realValue] of Object.entries(aliasMap)) {
    resolved = resolved.replaceAll(alias, realValue);
  }
  return resolved;
}
