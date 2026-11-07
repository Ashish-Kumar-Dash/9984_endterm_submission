/**
 * [4] Quarantined Reader (AI2) (architecture_v2 §5.5).
 * Operates strictly on NormalisedDoc ([1b]) and Candidate[] ([1c]).
 * Passes Spotlighting-marked candidates to the quarantined LLM,
 * and delegates deterministic post-rules (P1–P6) to @acl/candidates.
 * Prompts are data: loaded dynamically via loadPrompt('reader', profile).
 */
import {
  decide,
  enumerate,
  type CandidateOptions,
  type Enumerated,
  type LlmLabels,
} from '@acl/candidates';
import {
  isSelectable,
  readerOutputSchema,
  ROLE_KINDS,
  type Candidate,
  type ContactRef,
  type DocBlock,
  type NormalisedDoc,
  type QuarantinedExtraction,
  type Role,
  type TokenInfo,
} from './types.ts';
import type { HardenedLLMClient, LLMMessage } from './llm.js';
import { loadPrompt } from './prompts.js';
import { type ModelProfile, loadModelProfile } from './profile.js';
import { BUNDLED_CHAINS, BUNDLED_TOKEN_REGISTRY } from './resolver.js';

export const READER_SYSTEM_PROMPT = loadPrompt('reader');

export interface QuarantinedReaderOptions {
  addressBook?: readonly ContactRef[];
  userAddresses?: readonly string[];
  registry?: readonly TokenInfo[];
  chainId?: number;
  configuredChain?: string;
  forceLLM?: boolean;
  expectedVendor?: string | string[];
  knownAddressBookAddresses?: string[];
  profile?: ModelProfile | string;
  systemPrompt?: string;
}

/**
 * Extracts a ±160-character window around `c.span` from `doc.blocks` and wraps it in Spotlighting datamarks.
 */
export function buildSpotlightingWindow(doc: NormalisedDoc, c: Candidate, radius = 160): string {
  const block = doc.blocks.find((b: DocBlock) => b.block_id === c.block_id);
  if (!block) {
    const fallback = c.raw.trim().replace(/\s+/g, '^');
    return `<<<DATA: ${fallback} >>>`;
  }

  let start = c.span[0];
  let end = c.span[1];
  if (start > block.text.length) {
    const idxInBlock = block.text.indexOf(c.raw);
    if (idxInBlock !== -1) {
      start = idxInBlock;
      end = idxInBlock + c.raw.length;
    } else {
      start = 0;
      end = block.text.length;
    }
  }

  const winStart = Math.max(0, start - radius);
  const winEnd = Math.min(block.text.length, end + radius);
  const snippet = block.text.slice(winStart, winEnd).trim().replace(/\s+/g, '^');
  return `<<<DATA: ${snippet} >>>`;
}

export class QuarantinedReader {
  private readonly client?: HardenedLLMClient;
  private readonly profile?: ModelProfile;

  constructor(client?: HardenedLLMClient, defaultProfile?: ModelProfile | string) {
    this.client = client;
    this.profile = defaultProfile ? (typeof defaultProfile === 'string' ? loadModelProfile(defaultProfile) : defaultProfile) : client?.getProfile();
  }

  public async readDocument(
    doc: NormalisedDoc,
    candidates: Candidate[],
    requestedRoles: Role[],
    options: QuarantinedReaderOptions = {},
  ): Promise<QuarantinedExtraction> {
    let addressBook: ContactRef[] = options.addressBook ? [...options.addressBook] : [];
    if (addressBook.length === 0 && options.knownAddressBookAddresses && options.knownAddressBookAddresses.length > 0) {
      const vendorLabels = Array.isArray(options.expectedVendor)
        ? options.expectedVendor
        : options.expectedVendor
          ? [options.expectedVendor]
          : [];
      addressBook = options.knownAddressBookAddresses.map((addr, i) => ({
        contact_id: `c_${i}`,
        label: vendorLabels[i] ?? vendorLabels[0] ?? '',
        address: addr,
      }));
    }

    const chainId =
      options.chainId ??
      BUNDLED_CHAINS[options.configuredChain?.toLowerCase() ?? 'sepolia']?.chainId ??
      11155111;

    const candidateOpts: CandidateOptions = {
      chainId,
      userAddresses: options.userAddresses ?? [],
      addressBook,
      registry: options.registry ?? BUNDLED_TOKEN_REGISTRY,
    };

    const en: Enumerated = {
      candidates: candidates && candidates.length > 0 ? candidates : [],
      amounts: new Map(),
      eip681: new Map(),
      blockIndex: new Map(),
      uriTokens: new Set(),
      locale: 'US',
    };

    if (en.candidates.length === 0) {
      const autoEn = enumerate(doc, candidateOpts);
      en.candidates = autoEn.candidates;
      en.amounts = autoEn.amounts;
      en.eip681 = autoEn.eip681;
      en.blockIndex = autoEn.blockIndex;
      en.uriTokens = autoEn.uriTokens;
    } else {
      for (const c of en.candidates) {
        if (c.kind === 'AMOUNT') {
          const blockText = doc.blocks.find((b: DocBlock) => b.block_id === c.block_id)?.text ?? '';
          const unitMatch =
            blockText.match(/\b(USDC|USDT|DAI|ETH|WETH|WBTC)\b/i) ??
            c.raw.match(/\b(USDC|USDT|DAI|ETH|WETH|WBTC)\b/i);
          const unit = unitMatch ? unitMatch[0]!.toUpperCase() : 'USDC';
          en.amounts.set(c.id, { decimal: c.normalized, unit });
        }
        if (c.kind === 'LINE') {
          const idx = doc.blocks.findIndex((b: DocBlock) => b.block_id === c.block_id);
          en.blockIndex.set(c.id, idx >= 0 ? idx : 0);
        }
        if (c.kind === 'EIP681') {
          const addrMatch = (c.normalized || c.raw).match(/0x[0-9a-fA-F]{40}/);
          if (addrMatch) {
            en.eip681.set(c.id, { recipient: addrMatch[0], chainId });
          }
        }
      }
    }

    // 1. Run deterministic path (P1-P6) first without LLM
    const deterministic = decide(doc, en, requestedRoles, candidateOpts);

    // If P5 blocked or any security rule blocked, skip LLM immediately
    if (deterministic.status === 'BLOCK') {
      return deterministic;
    }

    // LLM skip path (§5.5 line 504): If candidate extraction finds exactly one valid candidate for each role
    // and keyword heuristics agree (i.e. deterministic status is 'OK'), skip LLM call unless forceLLM is true.
    // If there is ambiguity (CLARIFY), the reader LLM MUST run if a client is configured.
    if (!options.forceLLM && deterministic.status === 'OK') {
      return deterministic;
    }

    const selectable = en.candidates.filter(isSelectable);
    let llm: LlmLabels | undefined;
    let llmFailed = false;

    if (this.client && selectable.length > 0) {
      try {
        const candidateIds = selectable.map((c: Candidate) => c.id) as [string, ...string[]];
        const rolesTuple = requestedRoles as [Role, ...Role[]];
        const schema = readerOutputSchema(candidateIds, rolesTuple);

        const candidateLines = selectable.map((c: Candidate) => {
          const windowStr = buildSpotlightingWindow(doc, c, 160);
          return `- id: ${c.id}, kind: ${c.kind}, normalized: "${c.normalized}", context: ${windowStr}`;
        });

        const activeProfile = options.profile ?? this.profile;
        const systemPrompt = options.systemPrompt ?? loadPrompt('reader', activeProfile);

        const messages: LLMMessage[] = [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              `Requested Roles: ${requestedRoles.join(', ')}`,
              `Selectable Candidates:`,
              ...candidateLines,
            ].join('\n'),
          },
        ];

        const resp = await this.client.complete({
          messages,
          schema,
          schemaName: 'ReaderOutput',
          channel: 'AI2_READER',
        });

        const outputData = resp.data as {
          labels: Array<{ role: Role; candidate_id: string }>;
          none_found: Role[];
        };

        const validLabels = outputData.labels
          .filter((l: { role: Role; candidate_id: string; confidence?: 'high' | 'low' }) => {
            const c = selectable.find((sc: Candidate) => sc.id === l.candidate_id);
            return c ? ROLE_KINDS[l.role].includes(c.kind) : false;
          })
          .map((l: { role: Role; candidate_id: string; confidence?: 'high' | 'low' }) => ({
            role: l.role,
            candidate_id: l.candidate_id,
            confidence: l.confidence ?? ('high' as const),
          }));

        llm = {
          labels: validLabels,
          none_found: outputData.none_found,
        };
      } catch {
        // Fail-closed on LLM timeout, malformed JSON, or exception.
        // Fall back to safe deterministic decide() output with llm.called = false.
        llm = undefined;
        llmFailed = true;
      }
    }

    let result = decide(doc, en, requestedRoles, candidateOpts, llm);
    if (llmFailed) {
      result = {
        ...result,
        doc_flags: Array.from(new Set([...result.doc_flags, 'LLM_FAILED'])),
      };
    }
    // Explicit guard: P6_DOC_TOKEN_IGNORED strictly forbids status OK (audit GAP-03)
    if (result.rules_fired.includes('P6_DOC_TOKEN_IGNORED') && result.status === 'OK') {
      const symbols = en.candidates.filter((c) => c.kind === 'TOKEN_SYMBOL' && isSelectable(c));
      const docTokens = en.candidates.filter((c) => c.kind === 'ADDRESS' && c.visible && c.flags.includes('TOKEN_CONTRACT'));
      const options = symbols.length ? symbols.map((s) => s.id) : docTokens.map((d) => d.id);
      return {
        ...result,
        status: 'CLARIFY',
        clarify: { role: 'TOKEN', options: options.length ? options : ['doc_token_unverified'] },
      };
    }
    return result;
  }
}
