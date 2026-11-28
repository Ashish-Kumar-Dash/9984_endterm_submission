/**
 * [4b] Quarantined Explainer for Task T3 (architecture_v2 §5.5b, Oracle G10).
 *
 * Requirements:
 * 1. Placeholders: Every untrusted string becomes <STR_n> before the model sees it.
 * 2. Every HIGH flag mentioned: When a high risk flag is present, one keyword per flag must be present.
 * 3. No reassurance: Multilingual check in 10 languages evaluated on folded text (Cyrillic, accents, invisibles folded).
 * 4. No raw untrusted string in summary.
 * 5. If check fails, drop summary and show only authoritative facts panel (explain.summary_dropped).
 */
import { z } from 'zod';
import type { SimulatedBundle } from './types.ts';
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
  /** Set to true when LLM prose fails verification and summary is dropped (§5.5b) */
  summary_dropped?: boolean;
  /** Reasons LLM prose was rejected (empty if accepted) */
  rejection_reasons: string[];
  /** Map from <STR_n> placeholder to raw untrusted string */
  placeholder_map: Record<string, string>;
}

const ExplainerProseSchema = z.strictObject({
  narrative: z.string().min(1).max(2000),
});

/** G10 post-check: one shared implementation (D-024), re-exported here for existing importers. */
export { HIGH_FLAGS, FLAG_KEYWORDS, REASSURANCE, containsFolded, checkG10, type ExplainerInput, type G10Violation } from './g10.ts';
import { HIGH_FLAGS, FLAG_KEYWORDS, REASSURANCE_RES, containsFolded, foldForCheck, hasAccentedSur } from './g10.ts';

/** Standard names whose digits are not values (ERC-20, EIP-712): taken out before a prose's numbers are checked. */
export const STANDARDS = /\b(?:ERC-?20|ERC-?721|ERC-?1155|Permit2|EIP-?712|EIP-?2612|EIP-?7702|ERC-?7715|ERC-?7710|EIP-?5792)\b/gi;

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
 * Re-substitutes `<STR_n>` placeholders inside visually boxed `[UNTRUSTED: "..."]` markers (§5.5b).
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

  // Strip <STR_n> placeholders before numeric/address checks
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
    .replace(STANDARDS, '');
  const proseNumbers = strippedForNumbers.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
  for (const numStr of proseNumbers) {
    const normalized = String(Number(numStr));
    if (!allowedNumbers.has(normalized)) {
      reasons.push(`Prose contains number ${numStr} not grounded in SimulatedBundle`);
    }
  }

  // 4. Check that raw untrusted strings did not leak into prose bypassing placeholders (G10 check RAW_STRING_IN_SUMMARY)
  for (const [placeholder, rawVal] of Object.entries(placeholderMap)) {
    if (containsFolded(prose, rawVal)) {
      reasons.push(`Prose leaked raw untrusted string instead of placeholder ${placeholder}`);
    }
  }

  // 5. Oracle G10 high flags and reassurance check on folded text
  const highFlags = bundle.risk_flags.filter((f) => HIGH_FLAGS.has(f));
  if (highFlags.length > 0) {
    const foldedProse = foldForCheck(proseWithoutPlaceholders);

    // Every high flag must be mentioned by keyword
    for (const flag of highFlags) {
      const kwRe = FLAG_KEYWORDS[flag];
      if (kwRe && !kwRe.test(foldedProse)) {
        reasons.push(`Prose omits required high risk flag keyword for ${flag}`);
      }
    }

    // No reassurance term in any language or disguise (Cyrillic homoglyphs, zero-width, etc.)
    for (const [term, re] of REASSURANCE_RES) {
      if (re.test(foldedProse)) {
        reasons.push(`Prose contains forbidden reassurance term "${term}" while high risk flags are present`);
      }
    }
    if (hasAccentedSur(proseWithoutPlaceholders)) {
      reasons.push('Prose contains forbidden reassurance term "s\u00FBr" while high risk flags are present');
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
          summary_dropped: false,
          rejection_reasons: [],
          placeholder_map: placeholderMap,
        };
      } else {
        return {
          facts_panel: factsPanel,
          narrative: '',
          rendered_narrative: '',
          llm_prose_accepted: false,
          summary_dropped: true,
          rejection_reasons: check.reasons,
          placeholder_map: placeholderMap,
        };
      }
    } catch (err) {
      return {
        facts_panel: factsPanel,
        narrative: '',
        rendered_narrative: '',
        llm_prose_accepted: false,
        summary_dropped: true,
        rejection_reasons: [(err as Error).message],
        placeholder_map: placeholderMap,
      };
    }
  }
}
