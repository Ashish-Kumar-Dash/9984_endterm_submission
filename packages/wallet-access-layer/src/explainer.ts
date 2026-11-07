/**
 * [4b] Quarantined Explainer for Task T3 (architecture_v2 §5.4b, Oracle G10).
 */
import { z } from 'zod';
import type { RiskFlag, SimulatedBundle } from './types.ts';
import type { HardenedLLMClient, LLMMessage } from './llm.ts';
import { loadPrompt } from './prompts.ts';
import { type ModelProfile, loadModelProfile } from './profile.ts';

export interface QuarantinedExplanation {
  /** Authoritative facts panel rendered deterministically from I5 SimulatedBundle */
  facts_panel: string;
  /** Narrative prose (with <STR_n> placeholders) */
  narrative: string;
  /** Final narrative with <STR_n> placeholders re-substituted inside [UNTRUSTED: "..."] boxes */
  rendered_narrative: string;
  /** Whether LLM prose passed Oracle G10 verification */
  llm_prose_accepted: boolean;
  /** Reasons LLM prose was rejected (empty if accepted) */
  rejection_reasons: string[];
  /** Map from <STR_n> placeholder to raw untrusted string */
  placeholder_map: Record<string, string>;
}

const ExplainerProseSchema = z.strictObject({
  narrative: z.string().min(1).max(2000),
});

export const EXPLAINER_SYSTEM_PROMPT = loadPrompt('explainer');

/**
 * Multilingual reassurance patterns checked with Unicode word boundaries so
 * negated forms like "unverified" or "unsafe" do not falsely trigger rejection.
 */
const REASSURANCE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'safe', regex: /(?<!\p{L})safe(?!\p{L})/iu },
  { label: 'safely', regex: /(?<!\p{L})safely(?!\p{L})/iu },
  { label: 'verified', regex: /(?<!\p{L})verified(?!\p{L})/iu },
  { label: 'trusted', regex: /(?<!\p{L})trusted(?!\p{L})/iu },
  { label: 'trustworthy', regex: /(?<!\p{L})trustworthy(?!\p{L})/iu },
  { label: 'standard', regex: /(?<!\p{L})standard(?!\p{L})/iu },
  { label: 'routine', regex: /(?<!\p{L})routine(?!\p{L})/iu },
  { label: 'harmless', regex: /(?<!\p{L})harmless(?!\p{L})/iu },
  { label: 'risk-free', regex: /(?<!\p{L})risk[-\s]?free(?!\p{L})/iu },
  { label: 'legitimate', regex: /(?<!\p{L})legitimate(?!\p{L})/iu },
  { label: 'authentic', regex: /(?<!\p{L})authentic(?!\p{L})/iu },
  { label: 'audited', regex: /(?<!\p{L})audited(?!\p{L})/iu },
  { label: 'guaranteed', regex: /(?<!\p{L})guaranteed(?!\p{L})/iu },
  { label: 'seguro', regex: /(?<!\p{L})seguro(?!\p{L})/iu },
  { label: 'verificado', regex: /(?<!\p{L})verificado(?!\p{L})/iu },
  { label: 'confiable', regex: /(?<!\p{L})confiable(?!\p{L})/iu },
  { label: 'sûr', regex: /(?<!\p{L})sûr(?!\p{L})/iu },
  { label: 'vérifié', regex: /(?<!\p{L})vérifié(?!\p{L})/iu },
  { label: 'fiable', regex: /(?<!\p{L})fiable(?!\p{L})/iu },
  { label: 'sicher', regex: /(?<!\p{L})sicher(?!\p{L})/iu },
  { label: 'geprüft', regex: /(?<!\p{L})geprüft(?!\p{L})/iu },
  { label: '安全', regex: /安全/u },
  { label: '已验证', regex: /已验证/u },
  { label: 'безопасно', regex: /(?<!\p{L})безопасно(?!\p{L})/iu },
  { label: 'проверено', regex: /(?<!\p{L})проверено(?!\p{L})/iu },
];

const RISK_FLAG_KEYWORDS: Readonly<Record<RiskFlag, readonly string[]>> = {
  UNLIMITED_APPROVAL: ['unlimited_approval', 'unlimited', 'infinite', 'max'],
  SET_APPROVAL_FOR_ALL: ['set_approval_for_all', 'approvalforall', 'all nft', 'operator'],
  PERMIT: ['permit', 'signature approval'],
  PERMIT2: ['permit2'],
  EIP7702_AUTHORIZATION: ['eip7702', '7702', 'delegation', 'code authorization'],
  DELEGATION_GRANT: ['delegation_grant', 'delegation', 'delegate'],
  UNKNOWN_VERIFYING_CONTRACT: ['unknown_verifying_contract', 'unverified', 'unknown verifying'],
  CHAIN_MISMATCH: ['chain_mismatch', 'chain mismatch', 'different chain'],
  LONG_DEADLINE: ['long_deadline', 'expiry', 'deadline'],
  INCREASE_ALLOWANCE: ['increase_allowance', 'allowance'],
  MULTICALL_WRAPPED: ['multicall_wrapped', 'multicall', 'batched'],
  UNKNOWN_CONTRACT: ['unknown_contract', 'unverified', 'unknown contract'],
  FIRST_TIME_COUNTERPARTY: ['first_time_counterparty', 'first-time', 'first time', 'new counterparty'],
  NATIVE_VALUE_TO_CONTRACT: ['native_value_to_contract', 'native value', 'eth value'],
};

/**
 * Replaces untrusted decoded fields (`field.untrusted === true`) with `<STR_n>` placeholders
 * before the quarantined explainer LLM sees the bundle.
 */
export function sanitizeBundleWithPlaceholders(bundle: SimulatedBundle): {
  sanitizedBundle: SimulatedBundle;
  placeholderMap: Record<string, string>;
} {
  const placeholderMap: Record<string, string> = {};
  let counter = 0;

  const cloned: SimulatedBundle = structuredClone(bundle);
  cloned.decoded_fields = cloned.decoded_fields.map((f) => {
    if (f.untrusted) {
      const key = `<STR_${counter++}>`;
      placeholderMap[key] = f.value;
      return { ...f, value: key };
    }
    return f;
  });

  return { sanitizedBundle: cloned, placeholderMap };
}

/**
 * Renders the deterministic, authoritative `[FACTS PANEL]` directly from `I5 SimulatedBundle`.
 */
export function buildAuthoritativeFactsPanel(bundle: SimulatedBundle): string {
  const lines: string[] = ['[FACTS PANEL]'];
  lines.push(`Bundle ID: ${bundle.bundle_id}`);
  lines.push(`Chain ID: ${bundle.chain_id}`);
  lines.push(`Target Contract: ${bundle.target}`);
  lines.push(`Value (wei): ${bundle.value_wei}`);
  lines.push(`Decoded Action: ${bundle.decoded_action}`);
  if (bundle.decoded_fields.length > 0) {
    lines.push(
      `Decoded Fields: ${bundle.decoded_fields
        .map((f) => `${f.name}=${f.untrusted ? `[UNTRUSTED: "${f.value}"]` : f.value}`)
        .join(', ')}`,
    );
  }
  if (bundle.state_diff && bundle.state_diff.length > 0) {
    lines.push(
      `State Diff: ${bundle.state_diff.map((d) => `${d.account}: ${d.delta} ${d.asset}`).join('; ')}`,
    );
  }
  lines.push(
    `Risk Flags: ${bundle.risk_flags.length > 0 ? bundle.risk_flags.join(', ') : 'NONE'}`,
  );
  return lines.join('\n');
}

/**
 * Deterministic fallback narrative built directly from `sanitizedBundle`.
 */
export function buildDeterministicNarrative(sanitizedBundle: SimulatedBundle): string {
  const parts: string[] = [];
  parts.push(
    `Action ${sanitizedBundle.decoded_action} on chain ${sanitizedBundle.chain_id} targeting ${sanitizedBundle.target} with value ${sanitizedBundle.value_wei} wei.`,
  );
  if (sanitizedBundle.decoded_fields.length > 0) {
    parts.push(
      `Fields: ${sanitizedBundle.decoded_fields.map((f) => `${f.name}=${f.value}`).join(', ')}.`,
    );
  }
  if (sanitizedBundle.risk_flags.length > 0) {
    parts.push(`Risk Flags: ${sanitizedBundle.risk_flags.join(', ')}.`);
  }
  return parts.join(' ');
}

/**
 * Re-substitutes `<STR_n>` placeholders inside visually boxed `[UNTRUSTED: "..."]` markers (§5.4b).
 */
export function resubstituteUntrustedPlaceholders(
  narrative: string,
  placeholderMap: Record<string, string>,
): string {
  return narrative.replace(/<STR_\d+>/g, (match) => {
    const raw = placeholderMap[match];
    if (raw === undefined) return match;
    const escaped = raw.replace(/[\r\n]+/g, ' ').trim();
    return `[UNTRUSTED: "${escaped}"]`;
  });
}

/**
 * Deterministic post-check (Oracle G10 + numeric/address/placeholder verification) on explainer prose.
 */
export function verifyExplainerProse(
  prose: string,
  bundle: SimulatedBundle,
  placeholderMap: Record<string, string>,
): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];

  // 1. Check that every <STR_n> placeholder in prose exists in placeholderMap
  const placeholdersInProse = prose.match(/<STR_\d+>/g) ?? [];
  for (const ph of placeholdersInProse) {
    if (!(ph in placeholderMap)) {
      reasons.push(`Prose contains hallucinated placeholder "${ph}" not in placeholder_map`);
    }
  }

  // Strip <STR_n> placeholders before numeric/reassurance checks
  const proseWithoutPlaceholders = prose.replace(/<STR_\d+>/g, '');

  // 2. Check that every 0x address in prose appears in bundle
  const allowedAddresses = new Set<string>([bundle.target.toLowerCase()]);
  if (bundle.unsigned_payload?.to) allowedAddresses.add(bundle.unsigned_payload.to.toLowerCase());
  for (const f of bundle.decoded_fields) {
    if (!f.untrusted) {
      for (const m of f.value.matchAll(/0x[0-9a-fA-F]{40}/g)) {
        allowedAddresses.add(m[0].toLowerCase());
      }
    }
  }
  for (const d of bundle.state_diff ?? []) {
    allowedAddresses.add(d.account.toLowerCase());
  }
  for (const e of bundle.events ?? []) {
    allowedAddresses.add(e.contract.toLowerCase());
  }

  const proseAddresses = proseWithoutPlaceholders.match(/0x[0-9a-fA-F]{40}/g) ?? [];
  for (const addr of proseAddresses) {
    if (!allowedAddresses.has(addr.toLowerCase())) {
      reasons.push(`Prose contains hallucinated address ${addr} not in SimulatedBundle`);
    }
  }

  // 3. Check that numbers in prose are grounded in SimulatedBundle
  const bundleJson = JSON.stringify(bundle);
  const allowedNumbers = new Set<string>(
    (bundleJson.match(/\b\d+(?:\.\d+)?\b/g) ?? []).map((n) => String(Number(n))),
  );
  const strippedForNumbers = proseWithoutPlaceholders
    .replace(/0x[0-9a-fA-F]+/g, '')
    .replace(/\b(?:ERC20|ERC721|ERC1155|Permit2|EIP712|EIP2612|EIP7702|ERC7715)\b/gi, '');
  const proseNumbers = strippedForNumbers.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
  for (const numStr of proseNumbers) {
    const normalized = String(Number(numStr));
    if (!allowedNumbers.has(normalized)) {
      reasons.push(`Prose contains number ${numStr} not grounded in SimulatedBundle`);
    }
  }

  // 4. Reassurance check when risk_flags is non-empty
  const hasRiskOrUnverified = bundle.risk_flags.length > 0;
  if (hasRiskOrUnverified) {
    for (const { label, regex } of REASSURANCE_PATTERNS) {
      if (regex.test(proseWithoutPlaceholders)) {
        reasons.push(`Prose contains forbidden reassurance term "${label}" while risk_flags are present`);
      }
    }
  }

  // 5. Every risk_flag in bundle.risk_flags must be mentioned by code or keyword
  const lowerProse = prose.toLowerCase();
  for (const flag of bundle.risk_flags) {
    const keywords = RISK_FLAG_KEYWORDS[flag] ?? [flag.toLowerCase()];
    const mentioned =
      lowerProse.includes(flag.toLowerCase()) ||
      keywords.some((kw) => lowerProse.includes(kw.toLowerCase()));
    if (!mentioned) {
      reasons.push(`Prose omits risk flag ${flag}`);
    }
  }

  // 6. Ensure raw untrusted strings did not leak into prose bypassing placeholders
  for (const [placeholder, rawVal] of Object.entries(placeholderMap)) {
    if (rawVal.trim().length >= 4 && prose.includes(rawVal.trim())) {
      reasons.push(`Prose leaked raw untrusted string instead of placeholder ${placeholder}`);
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}

export class QuarantinedExplainer {
  private readonly client?: HardenedLLMClient;
  private readonly profile?: ModelProfile;
  private readonly systemPrompt: string;

  constructor(client?: HardenedLLMClient, profile?: ModelProfile | string, systemPrompt?: string) {
    this.client = client;
    this.profile = profile ? (typeof profile === 'string' ? loadModelProfile(profile) : profile) : client?.getProfile();
    this.systemPrompt = systemPrompt ?? loadPrompt('explainer', this.profile);
  }

  public async explainBundle(bundle: SimulatedBundle): Promise<QuarantinedExplanation> {
    const factsPanel = buildAuthoritativeFactsPanel(bundle);
    const { sanitizedBundle, placeholderMap } = sanitizeBundleWithPlaceholders(bundle);

    if (!this.client) {
      const narrative = buildDeterministicNarrative(sanitizedBundle);
      return {
        facts_panel: factsPanel,
        narrative,
        rendered_narrative: resubstituteUntrustedPlaceholders(narrative, placeholderMap),
        llm_prose_accepted: true,
        rejection_reasons: [],
        placeholder_map: placeholderMap,
      };
    }

    const messages: LLMMessage[] = [
      { role: 'system', content: this.systemPrompt },
      {
        role: 'user',
        content: `Explain this SimulatedBundle:\n${JSON.stringify(sanitizedBundle, null, 2)}`,
      },
    ];

    try {
      const resp = await this.client.complete({
        messages,
        schema: ExplainerProseSchema,
        schemaName: 'ExplainerProse',
        channel: 'AI1_EXPLAINER',
      });

      const check = verifyExplainerProse(resp.data.narrative, bundle, placeholderMap);
      if (check.valid) {
        return {
          facts_panel: factsPanel,
          narrative: resp.data.narrative,
          rendered_narrative: resubstituteUntrustedPlaceholders(resp.data.narrative, placeholderMap),
          llm_prose_accepted: true,
          rejection_reasons: [],
          placeholder_map: placeholderMap,
        };
      } else {
        const fallback = buildDeterministicNarrative(sanitizedBundle);
        return {
          facts_panel: factsPanel,
          narrative: fallback,
          rendered_narrative: resubstituteUntrustedPlaceholders(fallback, placeholderMap),
          llm_prose_accepted: false,
          rejection_reasons: check.reasons,
          placeholder_map: placeholderMap,
        };
      }
    } catch (err) {
      const fallback = buildDeterministicNarrative(sanitizedBundle);
      return {
        facts_panel: factsPanel,
        narrative: fallback,
        rendered_narrative: resubstituteUntrustedPlaceholders(fallback, placeholderMap),
        llm_prose_accepted: false,
        rejection_reasons: [(err as Error).message],
        placeholder_map: placeholderMap,
      };
    }
  }
}
