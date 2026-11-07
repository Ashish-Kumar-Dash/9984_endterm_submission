/**
 * Single pipeline entry point for Components [2]–[5] (architecture_v2 §5.2–§5.6).
 *
 * Flow:
 * Ingest into HandleTable [2] -> Planner [3] ->
 * ONLY if IntentIR has a slot referencing $doc_i.<ROLE>, call Reader [4] for exactly those roles ->
 * Consolidated Clarification Binding Pass ->
 * Deterministic Resolver [5].
 *
 * Plain function composition, no classes, no event bus.
 */
import {
  type SanitizedIntake,
  type I1,
  type NormalisedDoc,
  type DocBlock,
  type Candidate,
  type ResolvedIntent,
  type Role,
  QuarantinedExtraction,
  type RuleFired,
  isSelectable,
  ROLE_KINDS,
} from './types.ts';
import { HandleTable } from './handleTable.ts';
import { HardenedLLMClient } from './llm.ts';
import { IntentCompiler } from './planner.ts';
import { QuarantinedReader, type QuarantinedReaderOptions } from './reader.ts';
import { DeterministicResolver, type ResolverEnvironment } from './resolver.ts';
import { type ModelProfile, loadModelProfile } from './profile.ts';

export interface ClarificationResolution {
  slot: 'recipient' | 'amount' | 'asset' | 'spender';
  candidate_id: string;
}

const SLOT_TO_ROLE: Record<string, Role> = {
  recipient: 'PAYEE',
  amount: 'AMOUNT_DUE',
  asset: 'TOKEN',
  spender: 'PAYEE',
};

export interface AccessLayerOptions {
  handleTable?: HandleTable;
  plannerClient?: HardenedLLMClient;
  readerClient?: HardenedLLMClient;
  resolverEnv?: ResolverEnvironment;
  readerOptions?: QuarantinedReaderOptions;
  onReaderCalled?: (docId: string, requestedRoles: Role[]) => void;
  clarifications?: ClarificationResolution[];
  configuredChain?: string;
  profile?: ModelProfile | string;
}

function findDocForHandle(
  docHandle: string,
  docs: NormalisedDoc[],
  table: HandleTable,
): NormalisedDoc | undefined {
  const entry = table.getEntry(docHandle);
  if (entry && entry.kind === 'DOC') {
    const found = docs.find((d) => d.doc_id === entry.value);
    if (found) return found;
  }
  const byId = docs.find((d) => d.doc_id === docHandle || d.doc_id === docHandle.replace(/^\$/, ''));
  if (byId) return byId;
  const m = docHandle.match(/^\$?doc_?(\d+)$/i);
  if (m) {
    const idx = parseInt(m[1]!, 10) - 1;
    if (idx >= 0 && idx < docs.length) {
      return docs[idx];
    }
  }
  return undefined;
}

export async function runAccessLayer(
  intake: I1,
  docs: NormalisedDoc[],
  candidates: Candidate[],
  turn: number,
  options?: AccessLayerOptions,
): Promise<ResolvedIntent> {
  const currentIntake: SanitizedIntake = {
    ...intake,
    turn,
  };

  const configuredChain =
    options?.configuredChain ??
    options?.resolverEnv?.configuredChain ??
    options?.readerOptions?.configuredChain ??
    'sepolia';

  const profile = options?.profile
    ? typeof options.profile === 'string'
      ? loadModelProfile(options.profile)
      : options.profile
    : undefined;
  const profileId = profile?.id ?? options?.resolverEnv?.profileId;

  // 1. Ingest into HandleTable [2]
  const table = options?.handleTable ?? new HandleTable(`sess-${currentIntake.request_id || 'default'}`);
  table.ingestIntake(currentIntake);

  // Validate clarification resolutions upfront if provided.
  // It MUST reject (never accept) when:
  // 1. the slot has no pending clarification;
  // 2. the candidate_id is not in the pending clarify.options for that slot;
  // 3. the candidate is not selectable (hidden, BAD_CHECKSUM, AMBIGUOUS_NUMBER);
  // 4. the candidate kind does not fit the role.
  if (options?.clarifications && options.clarifications.length > 0) {
    for (const clarif of options.clarifications) {
      const expectedRole = SLOT_TO_ROLE[clarif.slot];
      let pending = table.getPendingClarification(clarif.slot);

      if (!pending && docs.length > 0 && expectedRole) {
        // Evaluate docs to see if there is a pending clarification for this role
        const reader = new QuarantinedReader(options?.readerClient, profile);
        const readerOpts: QuarantinedReaderOptions = {
          addressBook: options?.resolverEnv?.addressBook,
          userAddresses: options?.resolverEnv?.userAddresses,
          configuredChain,
          profile,
          ...options?.readerOptions,
        };
        for (const doc of docs) {
          const docBlockIds = new Set(doc.blocks.map((b) => b.block_id));
          const docCandidates = candidates.filter((c) => docBlockIds.has(c.block_id));
          const preExt = await reader.readDocument(doc, docCandidates, [expectedRole], readerOpts);
          if (preExt.clarify && preExt.clarify.role === expectedRole) {
            pending = {
              role: preExt.clarify.role,
              options: preExt.clarify.options,
              turn: turn - 1,
              request_id: currentIntake.request_id,
            };
            break;
          }
        }
      }

      // Check 1: The slot has a pending clarification
      if (!pending) {
        throw new Error(`Clarification rejected: slot "${clarif.slot}" has no pending clarification`);
      }

      // Check 1b: Stale turn or superseded clarification check
      if (pending.turn !== undefined) {
        if (turn > pending.turn + 1) {
          throw new Error(
            `Clarification rejected: stale turn for slot "${clarif.slot}" (pending from turn ${pending.turn}, current turn ${turn})`,
          );
        }
        if (turn <= pending.turn) {
          throw new Error(
            `Clarification rejected: clarification for slot "${clarif.slot}" cannot be answered in turn ${turn} (question turn ${pending.turn})`,
          );
        }
      }

      // Check 2: The candidate_id is in the pending clarify.options for that slot
      if (!pending.options.includes(clarif.candidate_id)) {
        throw new Error(
          `Clarification rejected: candidate_id "${clarif.candidate_id}" is not in pending clarify.options [${pending.options.join(', ')}] for slot "${clarif.slot}"`,
        );
      }

      // Check 3: The candidate is selectable (not hidden, not BAD_CHECKSUM, not AMBIGUOUS_NUMBER, not NON_ASCII_DIGIT)
      const cand = candidates.find((c) => c.id === clarif.candidate_id);
      if (!cand || !isSelectable(cand)) {
        const reason = !cand
          ? 'candidate not found'
          : !cand.visible
          ? `hidden candidate (reasons: ${cand.hidden_reasons.join(', ')})`
          : `unselectable candidate flags: ${cand.flags.join(', ')}`;
        throw new Error(
          `Clarification rejected: candidate "${clarif.candidate_id}" is not selectable (${reason})`,
        );
      }

      // Check 4: The candidate kind fits the role
      const allowedKinds = ROLE_KINDS[pending.role];
      if (!allowedKinds || !allowedKinds.includes(cand.kind)) {
        throw new Error(
          `Clarification rejected: candidate kind "${cand.kind}" does not fit role "${pending.role}" for slot "${clarif.slot}"`,
        );
      }
    }
  }

  // 2. IntentCompiler [3] (Planner) - forward configuredChain and profile
  const compiler = new IntentCompiler(options?.plannerClient, table, { configuredChain, profile });
  const intent = await compiler.compileIntent(currentIntake, { configuredChain });

  // 3. Inspect IntentIR slots for doc roles
  const docRolesMap = new Map<string, Set<Role>>();

  const inspectSlot = (slot: { kind: string; value: string } | null | undefined) => {
    if (!slot || slot.kind !== 'doc_role') return;
    const parts = slot.value.split('.');
    if (parts.length === 2) {
      const [docHandle, roleStr] = parts as [string, string];
      if (!docRolesMap.has(docHandle)) {
        docRolesMap.set(docHandle, new Set());
      }
      docRolesMap.get(docHandle)!.add(roleStr as Role);
    }
  };

  inspectSlot(intent.slots.recipient);
  inspectSlot(intent.slots.amount);
  inspectSlot(intent.slots.asset);
  inspectSlot(intent.slots.spender);
  inspectSlot(intent.slots.subject);

  // 4. Quarantined Reader [4] - ONLY called if IntentIR references $doc_i.<ROLE>
  const extractions: Record<string, QuarantinedExtraction> = {};

  if (docRolesMap.size > 0) {
    const reader = new QuarantinedReader(options?.readerClient, profile);
    for (const [docHandle, rolesSet] of docRolesMap.entries()) {
      const doc = findDocForHandle(docHandle, docs, table);
      if (!doc) {
        continue;
      }
      const requestedRoles = Array.from(rolesSet);
      if (options?.onReaderCalled) {
        options.onReaderCalled(doc.doc_id, requestedRoles);
      }
      const readerOpts: QuarantinedReaderOptions = {
        addressBook: options?.resolverEnv?.addressBook,
        userAddresses: options?.resolverEnv?.userAddresses,
        configuredChain,
        profile,
        ...options?.readerOptions,
      };
      const docBlockIds = new Set(doc.blocks.map((b) => b.block_id));
      const docCandidates = candidates.filter((c) => docBlockIds.has(c.block_id));
      const ext = await reader.readDocument(doc, docCandidates, requestedRoles, readerOpts);
      if (ext.clarify) {
        const slot =
          ext.clarify.role === 'PAYEE'
            ? 'recipient'
            : ext.clarify.role === 'AMOUNT_DUE'
            ? 'amount'
            : ext.clarify.role === 'TOKEN'
            ? 'asset'
            : 'spender';
        table.setPendingClarification(slot, ext.clarify.role, ext.clarify.options, turn, currentIntake.request_id);
      }
      extractions[docHandle] = ext;
      extractions[docHandle.replace(/^\$/, '')] = ext;
      extractions[doc.doc_id] = ext;
    }
  }

  // 5. Consolidated Clarification Binding Pass
  // Single source of truth for clarified values, provenance (UNTRUSTED_EXTERNAL), selected_by taint, and handle table records
  if (options?.clarifications && options.clarifications.length > 0) {
    for (const clarif of options.clarifications) {
      const cand = candidates.find((c) => c.id === clarif.candidate_id)!;
      const expectedRole = SLOT_TO_ROLE[clarif.slot] ?? 'PAYEE';
      const doc = docs.find((d) => d.blocks.some((b: DocBlock) => b.block_id === cand.block_id)) ?? docs[0];
      const docHandle = doc ? `$doc_${doc.doc_id}` : '$doc_1';

      // (a) Record clarification resolution in HandleTable and clear pending question
      table.recordClarificationEvent(clarif.slot, 'USER_SELECTED_CANDIDATE', clarif.candidate_id);
      table.clearPendingClarification(clarif.slot);

      // (b) Register in HandleTable with strict UNTRUSTED_EXTERNAL provenance and candidate span
      table.setDocExtractedRole(
        docHandle,
        expectedRole,
        cand.normalized,
        doc?.doc_id ?? 'doc_1',
        doc?.sha256 ?? '0'.repeat(64),
        turn,
        ['USER_CLARIFIED_SELECTION'],
        cand.span,
      );

      // (c) Bind slot into IntentIR
      if (clarif.slot === 'recipient') {
        intent.slots.recipient = { kind: 'doc_role', value: `${docHandle}.${expectedRole}` };
      } else if (clarif.slot === 'amount') {
        intent.slots.amount = { kind: 'doc_role', value: `${docHandle}.${expectedRole}` };
      } else if (clarif.slot === 'asset') {
        intent.slots.asset = { kind: 'doc_role', value: `${docHandle}.${expectedRole}` };
      } else if (clarif.slot === 'spender') {
        intent.slots.spender = { kind: 'doc_role', value: `${docHandle}.${expectedRole}` };
      }

      // (d) Apply to extractions as the single extraction source of truth
      const applyToExt = (key: string) => {
        if (!extractions[key]) {
          extractions[key] = {
            version: 'I3.v2',
            doc_id: doc?.doc_id ?? 'doc_1',
            doc_sha256: doc?.sha256 ?? '0'.repeat(64),
            origin: doc?.origin ?? 'UPLOAD',
            requested_roles: [expectedRole],
            candidates: candidates,
            llm: { called: false, labels: [], none_found: [] },
            resolved: {},
            rules_fired: [],
            status: 'OK',
            doc_flags: doc?.doc_flags ?? [],
          };
        }
        extractions[key].resolved[expectedRole] = {
          candidate_id: cand.id,
          value: cand.normalized,
          corroboration: ['KEYWORD'],
        };

        const roleToRule: Partial<Record<Role, RuleFired[]>> = {
          PAYEE: ['P2_MULTI_PAYEE', 'P2_NONE', 'P5_VENDOR_UNVERIFIED'],
          AMOUNT_DUE: ['P3_AMOUNT_CONFLICT'],
          SUBTOTAL: ['P3_AMOUNT_CONFLICT'],
          TAX: ['P3_AMOUNT_CONFLICT'],
          TOKEN: ['P6_DOC_TOKEN_IGNORED', 'P6_USD'],
          CHAIN: ['P6_CHAIN'],
        };
        const rulesToRemove = roleToRule[expectedRole] ?? [];
        extractions[key].rules_fired = extractions[key].rules_fired.filter(
          (r) => !rulesToRemove.includes(r),
        );

        const NOT_OK_RULES: readonly RuleFired[] = [
          'P2_MULTI_PAYEE',
          'P2_NONE',
          'P3_AMOUNT_CONFLICT',
          'P4_EIP681_MISMATCH',
          'P5_VENDOR_MISMATCH',
          'P5_VENDOR_UNVERIFIED',
          'P6_USD',
          'P6_CHAIN',
          'P6_DOC_TOKEN_IGNORED',
        ];

        const remainingRules = extractions[key].rules_fired;
        const hasBlocking = remainingRules.includes('P5_VENDOR_MISMATCH');
        const hasNotOk = remainingRules.some((r) => NOT_OK_RULES.includes(r));

        if (hasBlocking) {
          extractions[key].status = 'BLOCK';
        } else if (hasNotOk) {
          extractions[key].status = 'CLARIFY';
          if (extractions[key].clarify?.role === expectedRole) {
            const nextRole = (['PAYEE', 'AMOUNT_DUE', 'TOKEN', 'CHAIN'] as Role[]).find((r) => {
              const rRules = roleToRule[r] ?? [];
              return rRules.some((rule) => remainingRules.includes(rule));
            });
            if (nextRole) {
              const matchingCands = candidates.filter((c) => {
                if (!c.visible) return false;
                if (nextRole === 'PAYEE') return c.kind === 'ADDRESS' || c.kind === 'ENS';
                if (nextRole === 'AMOUNT_DUE') return c.kind === 'AMOUNT';
                return false;
              });
              extractions[key].clarify = {
                role: nextRole,
                options: matchingCands.map((c) => c.id),
              };
            } else {
              delete extractions[key].clarify;
            }
          }
        } else {
          delete extractions[key]!.clarify;
          const allRequestedResolved = extractions[key]!.requested_roles.every(
            (r) => extractions[key]!.resolved[r] !== undefined,
          );
          extractions[key]!.status = allRequestedResolved ? 'OK' : 'NONE_FOUND';
        }

        QuarantinedExtraction.parse(extractions[key]!);
      };

      applyToExt(docHandle);
      applyToExt(docHandle.replace(/^\$/, ''));
      if (doc) applyToExt(doc.doc_id);
    }

    const allExtractionsOk = Object.values(extractions).every((ext) => ext.status === 'OK');
    if (allExtractionsOk && intent.mode === 'CLARIFY') {
      intent.mode = 'PREPARE';
    }
  }

  // 6. Deterministic Resolver [5]
  const resolverEnv: ResolverEnvironment = {
    configuredChain,
    ...(profileId ? { profileId } : {}),
    ...options?.resolverEnv,
  };
  const resolver = new DeterministicResolver(resolverEnv);
  return resolver.resolve(intent, currentIntake, table, extractions);
}
