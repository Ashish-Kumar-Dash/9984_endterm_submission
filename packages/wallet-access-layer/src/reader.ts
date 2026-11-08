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

    // B1 Contract: Consume Enumerated maps directly from enumerate() as single source of truth
    const autoEn = enumerate(doc, candidateOpts);
    const en: Enumerated = {
      candidates: candidates && candidates.length > 0 ? candidates : autoEn.candidates,
      amounts: new Map(),
      eip681: autoEn.eip681,
      blockIndex: autoEn.blockIndex,
      uriTokens: autoEn.uriTokens,
      locale: autoEn.locale,
    };

    if (!candidates || candidates.length === 0) {
      en.amounts = autoEn.amounts;
    } else {
      for (const c of candidates) {
        if (!en.blockIndex.has(c.id)) {
          const idx = doc.blocks.findIndex((b: DocBlock) => b.block_id === c.block_id);
          en.blockIndex.set(c.id, idx >= 0 ? idx : 0);
        }
        if (c.kind === 'AMOUNT') {
          // Find matching candidate from autoEn by block and span to get the exact scaled amount details
          const matchCand = autoEn.candidates.find(
            (ac) =>
              ac.block_id === c.block_id &&
              ac.kind === 'AMOUNT' &&
              ac.span[0] === c.span[0] &&
              ac.span[1] === c.span[1],
          );
          if (matchCand && autoEn.amounts.has(matchCand.id)) {
            en.amounts.set(c.id, autoEn.amounts.get(matchCand.id)!);
          } else {
            const parts = c.normalized.trim().split(/\s+/);
            const decimal = parts[0] ?? c.raw;
            const unit = parts[1] ?? (c.raw.match(/\b([A-Za-z]+)\b/)?.[1] ?? '');
            en.amounts.set(c.id, { decimal, unit });
          }
        }
        if (c.kind === 'EIP681' && !en.eip681.has(c.id)) {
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
          return `- id: ${c.id}, kind: ${c.kind}, context: ${windowStr}`;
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
      if (options.length === 0) {
        return {
          ...result,
          status: 'NONE_FOUND',
        };
      }
      return {
        ...result,
        status: 'CLARIFY',
        clarify: { role: 'TOKEN', options },
      };
    }
    return result;
  }
}
