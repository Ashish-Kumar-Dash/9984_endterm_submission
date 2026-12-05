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
  type I2,
  type NormalisedDoc,
  type DocBlock,
  type Candidate,
  type ClarificationRole,
  type ClarificationSlot,
  type ContactRef,
  type PendingClarificationInfo,
  type ResolvedIntent,
  Role,
  QuarantinedExtraction,
  type RuleFired,
  isSelectable,
  ROLE_KINDS,
} from './types.ts';
import { sourceContext } from '@acl/candidates';
import { NOT_OK_RULES, chainLabel } from '@acl/interfaces';
import { devStep } from '@acl/interfaces/dev-trace';
import { HandleTable } from './handleTable.ts';
import { HardenedLLMClient } from './llm.ts';
import { IntentCompiler } from './planner.ts';
import { QuarantinedReader, type QuarantinedReaderOptions } from './reader.ts';
import {
  configuredChainIdOf,
  DURATION_UNIT_SECONDS,
  DeterministicResolver,
  amountSum,
  amountSumChoice,
  namedVendor,
  type ClarifiedGrantSlots,
  type ResolverEnvironment,
} from './resolver.ts';
import { makeFxQuoteKey } from './fx.ts';
import { type ModelProfile, loadModelProfile } from './profile.ts';

export interface ClarificationResolution {
  slot: ClarificationSlot;
  candidate_id: string;
}

const SLOT_TO_ROLE: Record<string, Role> = {
  recipient: 'PAYEE',
  amount: 'AMOUNT_DUE',
  asset: 'TOKEN',
  spender: 'PAYEE',
  chain: 'CHAIN',
};

/** The one role-to-slot mapping. A CHAIN question has its own slot: an answer to it is never a TOKEN. */
function slotForRole(role: Role | undefined, spenderOnly = false): string | undefined {
  switch (role) {
    case 'PAYEE':
      return spenderOnly ? 'spender' : 'recipient';
    case 'AMOUNT_DUE':
    case 'SUBTOTAL':
    case 'TAX':
      return 'amount';
    case 'TOKEN':
      return 'asset';
    case 'CHAIN':
      return 'chain';
    default:
      return undefined;
  }
}

export interface AccessLayerOptions {
  handleTable?: HandleTable;
  plannerClient?: HardenedLLMClient;
  readerClient?: HardenedLLMClient;
  resolverEnv?: ResolverEnvironment;
  readerOptions?: QuarantinedReaderOptions;
  onReaderCalled?: (docId: string, requestedRoles: Role[]) => void;
  /**
   * The IntentIR the planner [3] proposed, before the clarification-binding pass can rewrite any slot. The audit log
   * records the model's own proposal separately from what the resolver settled on, so a reader can tell the two apart
   * (§5.13, "Inspect"). Called synchronously, so a consumer that needs the pre-binding value must copy it here.
   */
  onIntentCompiled?: (intent: I2) => void;
  clarifications?: ClarificationResolution[];
  /**
   * @security Must only be set by the trusted host/UI layer in response to an explicit user confirmation
   * click—never parsed from chat text, LLM output (`IntentIR`), or document content.
   */
  confirmFxConversion?: boolean;
  /**
   * @security The user pressed "Initiate payment" on the yes/no answer to "can you send…?" (request-shape.ts
   * ABILITY_QUESTION). Must only be set by the trusted UI button handler, never from chat text, LLM output or a document.
   */
  initiated?: boolean;
  configuredChain?: string;
  profile?: ModelProfile | string;
  /** Lazily resolves `.eth` names only after Planner [3] and Reader [4] select a document candidate. */
  resolveEns?: (names: readonly string[]) => Promise<Record<string, string>>;
  /** The account's balances for the INSUFFICIENT_BALANCE check, read only when the request moves funds. */
  readBalances?: () => Promise<Record<string, bigint> | undefined>;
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

function hasDocReference(intent: I2, uploadDocIds: ReadonlySet<string>): boolean {
  const checkSlot = (slot: { kind: string; value: string } | null | undefined): boolean => {
    if (!slot) return false;
    if (slot.kind === 'doc_role') return true;
    return slot.kind === 'handle' && uploadDocIds.has(slot.value);
  };
  if (
    checkSlot(intent.slots.recipient) ||
    checkSlot(intent.slots.amount) ||
    checkSlot(intent.slots.asset) ||
    checkSlot(intent.slots.spender) ||
    checkSlot(intent.slots.subject)
  ) {
    return true;
  }
  return Boolean(
    intent.slots.batch?.some(
      (item) => checkSlot(item.recipient) || checkSlot(item.amount) || checkSlot(item.asset) || checkSlot(item.spender),
    ),
  );
}

/**
 * Connecting loop for uploaded documents: when the user attaches a document (origin UPLOAD) and either sends it with
 * no text ("Attached: $doc_1"), sends a brief reference ("pay this") that the planner marked CLARIFY/NONE, or leaves a
 * required payment/approval slot null, bind the missing slot(s) to $doc_i.<ROLE> so QuarantinedReader [4] runs.
 * Never runs for PASTED blocks or when all required slots are already filled from chat.
 */
function bindUploadDocumentSlots(
  intent: I2,
  intake: SanitizedIntake,
  docs: NormalisedDoc[],
  candidates: Candidate[],
  table: HandleTable,
): I2 {
  if (docs.length === 0) return intent;
  const uploadHandles = intake.handles.filter((h) => h.kind === 'DOC' && h.origin === 'UPLOAD');
  if (uploadHandles.length === 0) return intent;
  const uploadIds = new Set<string>(uploadHandles.map((h) => h.id));
  if (hasDocReference(intent, uploadIds)) return intent;
  if (intent.ambiguity_flags.includes('LLM_FAILURE') || intent.ambiguity_flags.includes('PENDING_QUESTION')) {
    return intent;
  }

  const docHandle = uploadHandles[0]!.id;

  // 1. Document-only submission: "Attached: $doc_1" with no user words.
  if (/^Attached:\s*\$doc_\d+(?:,\s*\$doc_\d+)*$/i.test(intake.text.trim()) && intent.action === 'NONE') {
    const doc = findDocForHandle(docHandle, docs, table);
    const visibleText = doc?.blocks.filter((b) => b.visible).map((b) => b.text).join('\n') ?? '';
    const docBlockIds = new Set(doc?.blocks.map((b) => b.block_id) ?? []);
    const hasPaymentCandidates = candidates.some(
      (c) => docBlockIds.has(c.block_id) && (c.kind === 'ADDRESS' || c.kind === 'AMOUNT' || c.kind === 'EIP681'),
    );
    const looksLikeTypedData =
      !hasPaymentCandidates &&
      visibleText.includes('{') &&
      visibleText.includes('"domain"') &&
      visibleText.includes('"types"') &&
      visibleText.includes('"message"');

    if (looksLikeTypedData) {
      return {
        ...intent,
        mode: 'EXPLAIN',
        action: 'EXPLAIN_SIGNATURE',
        slots: { ...intent.slots, subject: { kind: 'handle', value: docHandle } },
        ambiguity_flags: [],
        clarification_question: null,
      };
    }

    return {
      ...intent,
      mode: 'PREPARE',
      action: 'TRANSFER_ERC20',
      slots: {
        ...intent.slots,
        recipient: { kind: 'doc_role', value: `${docHandle}.PAYEE` },
        amount: { kind: 'doc_role', value: `${docHandle}.AMOUNT_DUE` },
        asset: { kind: 'doc_role', value: `${docHandle}.TOKEN` },
      },
      ambiguity_flags: [],
      clarification_question: null,
    };
  }

  // 2. Brief payment/attachment prompt that Planner turned into CLARIFY/NONE.
  if (intent.mode === 'CLARIFY' && intent.action === 'NONE') {
    const userText = intake.text.replace(/\n?Attached:.*$/s, '').trim();
    const looksLikeHelp =
      /^(?:how|what|why|when|where|who|which|can i|could i|would i|should i|is it|are there|do i|does )\b|\?\s*$/i.test(
        userText,
      );
    const missingSlotFlag = intent.ambiguity_flags.some((f) =>
      ['MISSING_RECIPIENT', 'MISSING_AMOUNT', 'MISSING_ASSET', 'MISSING_SPENDER'].includes(f),
    );
    // A payment needs a payment verb in the user's own words (or the planner's own missing-slot flag). "this", "it",
    // "pdf", "file" or "invoice" alone are not one: "tell me about this pdf" or "summarise the invoice" with an
    // invoice attached was turned into a payment to the document's payee. Asking about the document never pays it.
    const payVerb = /\b(?:pay|send|transfer|wire|settle|approve)\b/i.test(userText);
    const aboutTheDoc = /\b(?:explain|summari[sz]e|summary|describe|read|review|check|verify|analy[sz]e|translate|tell me|show me|look at|what)\b/i.test(userText);
    const partyHandles = intake.handles.filter((h) => h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS');
    const amtHandles = intake.handles.filter((h) => h.kind === 'AMOUNT');
    const isApprove = intent.ambiguity_flags.includes('MISSING_SPENDER') || /\bapprove\b/i.test(userText);
    // Code does not choose between two payees or two amounts the user typed, and a spender always comes from the
    // user's words: a document's address is never made a spender. Those stay the planner's question.
    const unambiguous = partyHandles.length <= 1 && amtHandles.length <= 1 && (!isApprove || partyHandles.length === 1);

    if (!looksLikeHelp && !aboutTheDoc && (missingSlotFlag || payVerb) && unambiguous) {
      const partyHandle = partyHandles[0];
      const amtHandle = amtHandles[0];
      const rawUnit = amtHandle?.kind === 'AMOUNT' ? amtHandle.unit?.toUpperCase() : undefined;
      const unit = rawUnit === 'WEI' || rawUnit === 'GWEI' ? 'ETH' : rawUnit;

      const partySlot = partyHandle
        ? ({ kind: 'handle', value: partyHandle.id } as const)
        : ({ kind: 'doc_role', value: `${docHandle}.PAYEE` } as const);
      const amountSlot = amtHandle
        ? ({ kind: 'handle', value: amtHandle.id } as const)
        : ({ kind: 'doc_role', value: `${docHandle}.AMOUNT_DUE` } as const);
      const assetSlot = unit
        ? ({ kind: 'symbol', value: unit } as const)
        : ({ kind: 'doc_role', value: `${docHandle}.TOKEN` } as const);

      const action = isApprove
        ? 'APPROVE'
        : assetSlot.kind === 'symbol' && assetSlot.value === 'ETH'
          ? 'TRANSFER_NATIVE'
          : 'TRANSFER_ERC20';

      return {
        ...intent,
        mode: 'EXECUTE',
        action,
        slots: {
          ...intent.slots,
          ...(isApprove ? { spender: partySlot } : { recipient: partySlot }),
          amount: amountSlot,
          asset: assetSlot,
        },
        ambiguity_flags: [],
        clarification_question: null,
      };
    }
  }

  // 3. Partial payment/approval intent with missing (null) slots.
  if (intent.action === 'TRANSFER_NATIVE' || intent.action === 'TRANSFER_ERC20' || intent.action === 'APPROVE') {
    const isApprove = intent.action === 'APPROVE';
    const partyMissing = isApprove ? !intent.slots.spender : !intent.slots.recipient;
    const amountMissing = !intent.slots.amount;
    const assetMissing = !intent.slots.asset;
    if (partyMissing || amountMissing || assetMissing) {
      return {
        ...intent,
        slots: {
          ...intent.slots,
          // A missing spender stays missing (the resolver asks): a document's address is never made a spender.
          ...(partyMissing && !isApprove ? { recipient: { kind: 'doc_role', value: `${docHandle}.PAYEE` } } : {}),
          ...(amountMissing ? { amount: { kind: 'doc_role', value: `${docHandle}.AMOUNT_DUE` } } : {}),
          ...(assetMissing ? { asset: { kind: 'doc_role', value: `${docHandle}.TOKEN` } } : {}),
        },
      };
    }
  }

  return intent;
}

export async function runAccessLayer(
  intake: I1,
  docs: NormalisedDoc[],
  candidates: Candidate[],
  turn: number,
  options?: AccessLayerOptions,
): Promise<ResolvedIntent> {
  // `let`: the user's answer to a token-typo question rewrites one amount handle below, before the planner runs.
  let currentIntake: SanitizedIntake = {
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
  // A key completed across turns: an open "add the 0x prefix?" question may be about its first 40 digits read as an
  // address, so it can no longer be answered and the address never becomes a recipient.
  if (currentIntake.flags.includes('CROSS_TURN_SECRET') && table.getPendingClarification('recipient')?.options.some((o) => o.startsWith(ADDR_TYPO))) {
    table.clearPendingClarification('recipient');
  }
  const addressBook = options?.resolverEnv?.addressBook ?? [];
  const activeChainId = configuredChainIdOf(configuredChain);
  // An option code adds to a document's question. Its id is also the handle an answer binds: the sanitiser never mints
  // that form, so no request or document can reuse it.
  //   - a payee question about a document that mentions a saved contact also offers that contact's own address (P5);
  //   - a chain question offers only the active network: paying on the document's chain is never allowed (R2).
  const extraOption = (ext: QuarantinedExtraction) => {
    if (ext.clarify?.role === 'CHAIN') {
      const id = `chain:${activeChainId}`;
      return { id, label: `Pay on ${chainLabel(activeChainId)} (current network)`, kind: 'CHAIN' as const, only: true, values: { [id]: String(activeChainId) } };
    }
    const contact = ext.clarify?.role === 'PAYEE' ? namedVendor({ ext }, addressBook) : undefined;
    if (!contact) return undefined;
    const id = `contact:${contact.contact_id}`;
    return { id, label: `${contact.label} (${contact.address})`, kind: 'ADDRESS' as const, only: false, values: { [id]: contact.contact_id } };
  };
  const withExtra = (ids: string[], extra: ReturnType<typeof extraOption>) => (extra?.only ? [extra.id] : [...ids, ...(extra ? [extra.id] : [])]);

  // Validate clarification resolutions upfront if provided.
  // It MUST reject (never accept) when:
  // 1. the slot has no pending clarification;
  // 2. the candidate_id is not in the pending clarify.options for that slot;
  // 3. the candidate is not selectable (hidden, BAD_CHECKSUM, AMBIGUOUS_NUMBER);
  // 4. the candidate kind does not fit the role.
  const answeredRoles = new Map<string, ClarificationRole>();
  const answeredOptionValues = new Map<string, string>();
  /** Requests whose pending question this turn answers: the resolver lets this turn use their handles. */
  const continuedRequests = new Set<string>();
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
          trustedDomains: options?.resolverEnv?.trustedDomains,
          configuredChain,
          profile,
          ...options?.readerOptions,
        };
        for (const doc of docs) {
          const docBlockIds = new Set(doc.blocks.map((b) => b.block_id));
          const docCandidates = candidates.filter((c) => docBlockIds.has(c.block_id));
          const preExt = await reader.readDocument(doc, docCandidates, [expectedRole], readerOpts);
          if (preExt.clarify && preExt.clarify.role === expectedRole) {
            const extra = extraOption(preExt);
            pending = {
              role: preExt.clarify.role,
              options: withExtra(preExt.clarify.options, extra),
              ...(extra ? { optionValues: extra.values } : {}),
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

      // An option with no bound value must be a document candidate, checked below.
      const optionVal = pending.optionValues?.[clarif.candidate_id];
      if (optionVal !== undefined) {
        answeredOptionValues.set(clarif.slot, optionVal);
      } else {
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
        const allowedKinds = ROLE_KINDS[pending.role as Role];
        if (!allowedKinds || !allowedKinds.includes(cand.kind)) {
          throw new Error(
            `Clarification rejected: candidate kind "${cand.kind}" does not fit role "${pending.role}" for slot "${clarif.slot}"`,
          );
        }
      }
      answeredRoles.set(clarif.slot, pending.role);
      if (pending.request_id) continuedRequests.add(pending.request_id);
    }
  }

  // 1b. Typo answered: a token ("5 eht" -> "Did you mean ETH?" -> ETH) or a contact ("to Alcie" -> "Did you mean your
  //     contact Alice?" -> yes). This turn's answer, or one given earlier in this request: the sanitiser mints the same
  //     typo again from the same words on every turn. Only the handle the question was about changes, so the planner and
  //     the resolver see "5 ETH" / Alice as if typed.
  const earlier = docs.length === 0 ? table.getAnsweredClarifications(currentIntake.request_id) : [];
  const tokenAnswer = answeredOptionValues.get('asset') ?? earlier.find((a) => a.slot === 'asset' && a.role === 'TOKEN')?.normalized;
  if (tokenAnswer !== undefined) currentIntake = applyTypoAnswer(currentIntake, tokenAnswer, table);
  const nameAnswer = [answeredOptionValues.get('recipient'), ...earlier.filter((a) => a.slot === 'recipient').map((a) => a.normalized)]
    .find((v) => v?.startsWith(CONTACT_TYPO));
  if (nameAnswer !== undefined) currentIntake = applyContactTypoAnswer(currentIntake, nameAnswer.slice(CONTACT_TYPO.length));
  const addrAnswer = [answeredOptionValues.get('recipient'), ...earlier.filter((a) => a.slot === 'recipient').map((a) => a.normalized)]
    .find((v) => v?.startsWith(ADDR_TYPO));
  if (addrAnswer !== undefined) currentIntake = applyMissing0xAnswer(currentIntake, addrAnswer.slice(ADDR_TYPO.length));
  const amountAnswer = [answeredOptionValues.get('amount'), ...earlier.filter((a) => a.slot === 'amount').map((a) => a.normalized)]
    .find((v) => v?.startsWith(MULTI_AMOUNT_PREFIX));
  if (amountAnswer !== undefined) currentIntake = applyMultiAmountAnswer(currentIntake, amountAnswer.slice(MULTI_AMOUNT_PREFIX.length), table);

  // 2. IntentCompiler [3] (Planner) - forward configuredChain and profile
  const compiler = new IntentCompiler(options?.plannerClient, table, { configuredChain, profile });
  let intent = await compiler.compileIntent(currentIntake, { configuredChain });
  options?.onIntentCompiled?.(intent);
  intent = bindUploadDocumentSlots(intent, currentIntake, docs, candidates, table);
  devStep('planner', () => ({ model_saw: { text: currentIntake.text, handles: currentIntake.handles, flags: currentIntake.flags }, intent: structuredClone(intent), model: options?.plannerClient ? 'llm' : 'deterministic stub' }));

  // 3. Inspect IntentIR slots for doc roles
  const docRolesMap = new Map<string, Set<Role>>();

  const inspectSlot = (slot: { kind: string; value: string } | null | undefined) => {
    if (!slot || slot.kind !== 'doc_role') return;
    const parts = slot.value.split('.');
    if (parts.length >= 2) {
      const docHandle = parts[0]!;
      const baseRole = parts[parts.length - 1] as Role;
      if (!docRolesMap.has(docHandle)) {
        docRolesMap.set(docHandle, new Set());
      }
      if (Role.options.includes(baseRole)) {
        docRolesMap.get(docHandle)!.add(baseRole);
      }
    }
  };

  inspectSlot(intent.slots.recipient);
  inspectSlot(intent.slots.amount);
  inspectSlot(intent.slots.asset);
  inspectSlot(intent.slots.spender);
  inspectSlot(intent.slots.subject);
  if (intent.slots.batch) {
    for (const item of intent.slots.batch) {
      inspectSlot(item.recipient);
      inspectSlot(item.amount);
      inspectSlot(item.asset);
      inspectSlot(item.spender);
    }
  }

  // 3b. Payee cross-check (E6/E11, business email compromise). In "pay the attached invoice from Acme" the user names
  // the payee and the document names one too, and they must agree, whichever of them the planner used:
  //   - party by handle ($contact_1), amount from the document: the document's payee is read as well and compared;
  //   - party from the document ($doc_1.PAYEE) while the request names a contact: the payee must be that contact.
  // A mismatch means the invoice may be forged, so the user is asked before anything is built.
  const isPayment = ['TRANSFER_NATIVE', 'TRANSFER_ERC20', 'APPROVE'].includes(intent.action);
  const partyByHandle = [intent.slots.recipient, intent.slots.spender].some((s) => s?.kind === 'handle');
  const payeeCrossCheck = new Set<string>();
  if (isPayment && partyByHandle) {
    for (const [docHandle, roles] of docRolesMap) {
      if (!roles.has('PAYEE')) {
        roles.add('PAYEE');
        payeeCrossCheck.add(docHandle);
      }
    }
  }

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
        trustedDomains: options?.resolverEnv?.trustedDomains,
        configuredChain,
        profile,
        ...options?.readerOptions,
      };
      const docBlockIds = new Set(doc.blocks.map((b) => b.block_id));
      const docCandidates = candidates.filter((c) => docBlockIds.has(c.block_id));
      const ext = await reader.readDocument(doc, docCandidates, requestedRoles, readerOpts);
      if (ext.clarify) {
        // Only offer what can be accepted: a doc-supplied contract address cannot fill the TOKEN role (P6).
        const { role, options: offered } = ext.clarify;
        const answerable = offered.filter((id) => {
          const c = ext.candidates.find((x) => x.id === id);
          return c !== undefined && ROLE_KINDS[role].includes(c.kind);
        });
        const slot = slotForRole(role, Boolean(intent.slots.spender) && !intent.slots.recipient);
        const extra = extraOption(ext);
        if (slot && answerable.length > 0) {
          table.setPendingClarification(slot, role, withExtra(answerable, extra), turn, currentIntake.request_id, extra?.values);
        }
      }
      extractions[docHandle] = ext;
      extractions[docHandle.replace(/^\$/, '')] = ext;
      extractions[doc.doc_id] = ext;
      devStep('reader', () => ({ doc_handle: docHandle, doc_id: doc.doc_id, requested_roles: requestedRoles, extraction: structuredClone(ext), model: options?.readerClient ? 'llm (only when rules are not OK)' : 'rules only' }));
    }
  }

  // 5. Consolidated Clarification Binding Pass
  // Single source of truth for clarified values, provenance (UNTRUSTED_EXTERNAL), selected_by taint, and handle table records
  // The reader runs again every turn, so answers from earlier turns of this request are applied again first.
  const newAnswers = options?.clarifications ?? [];
  const docOfCandidate = (c: Candidate) => docs.find((d) => d.blocks.some((b: DocBlock) => b.block_id === c.block_id));
  const docsInPlay = new Set<string>(Object.values(extractions).map((e) => e.doc_id));
  for (const a of newAnswers) {
    const c = candidates.find((x) => x.id === a.candidate_id);
    const d = c && docOfCandidate(c);
    if (d) docsInPlay.add(d.doc_id);
  }
  const isNonDocSlot = (slot: string, role?: ClarificationRole, candidateId?: string) =>
    slot === 'limit' ||
    slot === 'period' ||
    slot === 'expiry' ||
    (slot === 'amount' && docs.length === 0) ||
    (slot === 'asset' && role === 'TOKEN' && docs.length === 0) ||
    Boolean(candidateId?.startsWith('contact:') || candidateId?.startsWith('doc-contact:'));
  const replayed = table.getAnsweredClarifications(currentIntake.request_id).filter((a) => {
    if (newAnswers.some((n) => n.slot === a.slot)) return false;
    if (isNonDocSlot(a.slot, a.role, a.candidate_id)) return true;
    const c = candidates.find((x) => x.id === a.candidate_id);
    const d = c && docOfCandidate(c);
    return c?.normalized === a.normalized && d !== undefined && docsInPlay.has(d.doc_id);
  });
  for (const a of replayed) answeredRoles.set(a.slot, a.role);
  const isNewAnswer = (slot: string) => newAnswers.some((n) => n.slot === slot);
  const allAnswers: ClarificationResolution[] = [
    ...replayed.map((a) => ({ slot: a.slot as ClarificationResolution['slot'], candidate_id: a.candidate_id })),
    ...newAnswers,
  ];
  const clarifiedGrantSlots: ClarifiedGrantSlots = {};
  let resolverIntake = currentIntake;

  // Every role the user has answered in this request, this turn's answers and the replayed ones together. A rule that
  // names its fields is cleared against this set, not against the one answer being applied.
  const answeredRoleSet = new Set<ClarificationRole>(allAnswers.map((a) => answeredRoles.get(a.slot) ?? SLOT_TO_ROLE[a.slot] ?? 'PAYEE'));

  if (allAnswers.length > 0) {
    for (const clarif of allAnswers) {
      if (answeredOptionValues.has(clarif.slot) || isNonDocSlot(clarif.slot, answeredRoles.get(clarif.slot), clarif.candidate_id)) {
        const val = isNewAnswer(clarif.slot)
          ? answeredOptionValues.get(clarif.slot)
          : replayed.find((r) => r.slot === clarif.slot)?.normalized;
        if (val !== undefined) {
          const grantRole =
            answeredRoles.get(clarif.slot) ??
            (clarif.slot === 'limit' ? 'LIMIT' : clarif.slot === 'period' ? 'PERIOD' : clarif.slot === 'expiry' ? 'EXPIRY' : 'TOKEN');
          if (isNewAnswer(clarif.slot)) {
            table.recordClarificationEvent(clarif.slot, 'USER_SELECTED_CANDIDATE', clarif.candidate_id);
            table.recordAnsweredClarification({
              request_id: currentIntake.request_id,
              slot: clarif.slot,
              role: grantRole,
              candidate_id: clarif.candidate_id,
              normalized: val,
            });
          }
          table.clearPendingClarification(clarif.slot);
          if (clarif.slot === 'asset' || clarif.slot === 'limit' || clarif.slot === 'period' || clarif.slot === 'expiry') {
            clarifiedGrantSlots[clarif.slot] = val;
          }
          if (clarif.slot === 'chain') {
            // The user chose to pay on the active network. The confirmation screen still names the document's (P6).
            intent.slots.chain = configuredChain;
            for (const ext of Object.values(extractions)) {
              if (ext.clarify?.role !== 'CHAIN') continue;
              ext.rules_fired = ext.rules_fired.filter((r) => r !== 'P6_CHAIN');
              delete ext.clarify;
              ext.status = ext.rules_fired.some((r) => NOT_OK_RULES.includes(r)) ? 'NONE_FOUND' : 'OK';
            }
          }
          const contact = (clarif.slot === 'recipient' || clarif.slot === 'spender') ? addressBook.find((c) => c.contact_id === val) : undefined;
          if (contact) {
            // The user chose the saved contact over the document's payee: pay it as if the message had named it.
            const handle: Extract<SanitizedIntake['handles'][number], { kind: 'CONTACT' }> = { id: clarif.candidate_id, kind: 'CONTACT', contact_id: contact.contact_id, display_label: contact.label, label: contact.provenance ?? 'ADDRESS_BOOK' };
            table.setEntry({ handle: handle.id, kind: 'CONTACT', value: contact.contact_id, display_label: contact.label, provenance: handle.label, selected_by: null, pasted: false, confidentiality: 'PRIVATE', corroboration: [], turn_fixed_at: turn });
            resolverIntake = { ...resolverIntake, handles: [...resolverIntake.handles, handle] };
            if (clarif.slot === 'spender') intent.slots.spender = { kind: 'handle', value: handle.id };
            else intent.slots.recipient = { kind: 'handle', value: handle.id };
            for (const ext of Object.values(extractions)) {
              const isDocContactAnswer = clarif.candidate_id.startsWith('doc-contact:');
              if (ext.clarify?.role !== 'PAYEE' && !(isDocContactAnswer && ext.rules_fired.includes('P2_NONE'))) continue;
              ext.rules_fired = ext.rules_fired.filter((r) => r !== 'P5_VENDOR_UNVERIFIED' && !(isDocContactAnswer && r === 'P2_NONE'));
              if (ext.clarify?.role === 'PAYEE') delete ext.clarify;
              ext.status = ext.rules_fired.some((r) => NOT_OK_RULES.includes(r)) ? 'NONE_FOUND' : 'OK';
            }
          }
        }
        continue;
      }

      const cand = candidates.find((c) => c.id === clarif.candidate_id);
      if (!cand || !isSelectable(cand)) continue;
      const expectedRole = (answeredRoles.get(clarif.slot) ?? SLOT_TO_ROLE[clarif.slot] ?? 'PAYEE') as Role;
      const doc = docOfCandidate(cand) ?? docs[0];
      // The document's real handle: "$doc_<id>" would break on a doc_id with a dot, and on the I2 grammar.
      const docHandle =
        (doc && table.getAllEntries().find((e) => e.kind === 'DOC' && e.value === doc.doc_id)?.handle) ??
        `$doc_${doc ? docs.indexOf(doc) + 1 : 1}`;

      // (a) Record clarification resolution in HandleTable and clear pending question
      if (isNewAnswer(clarif.slot)) {
        table.recordClarificationEvent(clarif.slot, 'USER_SELECTED_CANDIDATE', clarif.candidate_id);
        table.recordAnsweredClarification({
          request_id: currentIntake.request_id,
          slot: clarif.slot,
          role: expectedRole,
          candidate_id: cand.id,
          normalized: cand.normalized,
        });
      }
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
        // The system asked about this role, so it is in scope for this extraction (I3: resolved ⊆ requested).
        if (!extractions[key].requested_roles.includes(expectedRole)) extractions[key].requested_roles.push(expectedRole);
        extractions[key].resolved[expectedRole] = {
          candidate_id: cand.id,
          value: cand.normalized,
          // The user picked it (G12: an explicit choice, not a silent pick). Was KEYWORD, which was not what happened.
          corroboration: ['USER_SELECTED'],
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
        // A rule that named the fields it is about (P4, `rule_fields`) clears once every one of them has been
        // answered — and only then. Picking a payee never clears a link mismatch that was about the amount; the
        // amount question is still asked below, and answering it clears the rule.
        const fields = extractions[key].rule_fields ?? {};
        const settled = (r: RuleFired): boolean => {
          const roles = fields[r];
          return roles !== undefined && roles.length > 0 && roles.every((role) => answeredRoleSet.has(role));
        };
        extractions[key].rules_fired = extractions[key].rules_fired.filter(
          (r) => !rulesToRemove.includes(r) && !settled(r),
        );
        // I3: a field list belongs to a rule that is still fired.
        const stillFired = extractions[key].rules_fired;
        const keptFields = Object.fromEntries(
          Object.entries(fields).filter(([r]) => stillFired.includes(r as RuleFired)),
        ) as typeof fields;
        if (Object.keys(keptFields).length > 0) extractions[key].rule_fields = keptFields;
        else delete extractions[key].rule_fields;

        const remainingRules = extractions[key].rules_fired;
        const hasBlocking = remainingRules.includes('P5_VENDOR_MISMATCH');
        const hasNotOk = remainingRules.some((r) => NOT_OK_RULES.includes(r));

        if (hasBlocking) {
          extractions[key].status = 'BLOCK';
        } else if (hasNotOk) {
          extractions[key].status = 'CLARIFY';
          if (extractions[key].clarify?.role === expectedRole) {
            // A field named by a rule that is still fired is a question in its own right: without this, a link
            // mismatch about the amount would leave CLARIFY with nothing to ask, which is a dead end for the user.
            const openFields = Object.values(extractions[key].rule_fields ?? {}).flat();
            const nextRole = (['PAYEE', 'AMOUNT_DUE', 'TOKEN', 'CHAIN'] as Role[]).find((r) => {
              const rRules = roleToRule[r] ?? [];
              return rRules.some((rule) => remainingRules.includes(rule)) || (openFields.includes(r) && !answeredRoleSet.has(r));
            });
            if (nextRole) {
              const docBlockIds = new Set(doc ? doc.blocks.map((b: DocBlock) => b.block_id) : []);
              const docCands = doc ? candidates.filter((c) => docBlockIds.has(c.block_id)) : candidates;

              const matchingCands = docCands.filter((c) => {
                if (!isSelectable(c)) return false;
                if (nextRole === 'PAYEE') return c.kind === 'ADDRESS' || c.kind === 'ENS';
                if (nextRole === 'AMOUNT_DUE') return c.kind === 'AMOUNT';
                // P6: a token resolves only through a registry symbol; a doc-supplied contract is never an option.
                if (nextRole === 'TOKEN') return c.kind === 'TOKEN_SYMBOL';
                if (nextRole === 'CHAIN') return c.kind === 'CHAIN' || c.kind === 'EIP681';
                return false;
              });

              const opts = matchingCands.map((c) => c.id);

              if (opts.length > 0) {
                extractions[key].clarify = {
                  role: nextRole,
                  options: opts,
                };
              } else {
                delete extractions[key].clarify;
                extractions[key].status = 'NONE_FOUND';
              }
            } else {
              // Nothing left to ask, but a rule that forbids OK is still fired: the document resolves nothing. I3
              // requires a CLARIFY to carry a question, and claiming one that cannot be answered used to throw here.
              delete extractions[key].clarify;
              extractions[key].status = 'NONE_FOUND';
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

        if (extractions[key]?.clarify) {
          const nextCl = extractions[key]!.clarify!;
          const nextSlot = slotForRole(nextCl.role);
          if (nextSlot) {
            const extra = extraOption(extractions[key]!);
            table.setPendingClarification(nextSlot, nextCl.role, withExtra(nextCl.options, extra), turn, currentIntake.request_id, extra?.values);
          }
        }
      };

      applyToExt(docHandle);
      applyToExt(docHandle.replace(/^\$/, ''));
      if (doc) applyToExt(doc.doc_id);
    }

    const allExtractionsOk = Object.values(extractions).every((ext) => ext.status === 'OK');
    if (allExtractionsOk && intent.mode === 'CLARIFY' && intent.action !== 'NONE') {
      intent.mode = 'PREPARE';
    }
  }

  // 6. Deterministic Resolver [5]
  let docEnsRegistry: Record<string, string> | undefined;
  if (options?.resolveEns && intent.mode !== 'EXPLAIN' && intent.mode !== 'CLARIFY') {
    const byId = new Map(candidates.map((c) => [c.id, c]));
    const selectedEns = new Set<string>();
    const addEns = (name: string | null | undefined) => {
      if (name && !options.resolverEnv?.ensRegistry?.[name.toLowerCase().trim()]) selectedEns.add(name);
    };
    const addHandleEns = (slot: unknown) => {
      if (!slot || typeof slot !== 'object') return;
      const s = slot as { kind?: unknown; value?: unknown };
      if (s.kind !== 'handle' || typeof s.value !== 'string') return;
      const entry = table.getEntry(s.value);
      if (entry?.kind === 'ENS') addEns(entry.value);
    };
    addHandleEns(intent.slots.recipient);
    addHandleEns(intent.slots.spender);
    if (Array.isArray(intent.slots.batch)) {
      for (const item of intent.slots.batch) {
        addHandleEns(item.recipient);
        addHandleEns(item.spender);
      }
    }
    for (const ext of Object.values(extractions)) {
      for (const sel of Object.values(ext.resolved)) {
        if (!sel) continue;
        const c = byId.get(sel.candidate_id);
        if (!c || !c.visible) continue;
        const name = c.kind === 'ENS' && c.normalized
          ? c.normalized
          : typeof c.raw === 'string' && c.raw.toLowerCase().endsWith('.eth')
            ? c.raw
            : null;
        addEns(name);
      }
    }
    if (selectedEns.size > 0) docEnsRegistry = await options.resolveEns([...selectedEns]);
  }
  const TRANSFERS: readonly string[] = ['TRANSFER_NATIVE', 'TRANSFER_ERC20'];
  const movesFunds = intent.mode !== 'EXPLAIN' && intent.mode !== 'CLARIFY' &&
    (TRANSFERS.includes(intent.action) || (intent.slots.batch ?? []).some((b) => TRANSFERS.includes(b.action)));
  const accountBalances = movesFunds ? await options?.readBalances?.() : undefined;
  const resolverEnv: ResolverEnvironment = {
    configuredChain,
    ...(profileId ? { profileId } : {}),
    ...options?.resolverEnv,
    ...(docEnsRegistry ? { ensRegistry: { ...options?.resolverEnv?.ensRegistry, ...docEnsRegistry } } : {}),
    ...(accountBalances ? { accountBalances } : {}),
    ...(options?.confirmFxConversion ? { fxConversionConfirmed: true } : {}),
    ...(options?.initiated ? { paymentInitiated: true } : {}),
    attachedDocText: docs.flatMap((d) => d.blocks.map((b) => b.text)),
  };
  const resolver = new DeterministicResolver(resolverEnv);
  const hasClarifiedGrant = Object.keys(clarifiedGrantSlots).length > 0;
  if (hasClarifiedGrant && intent.mode === 'CLARIFY' && intent.action === 'GRANT_PERMISSION') {
    intent.mode = 'PREPARE';
  }
  let resolved = resolver.resolve(
    intent,
    resolverIntake,
    table,
    extractions,
    [...continuedRequests],
    hasClarifiedGrant ? clarifiedGrantSlots : undefined,
  );
  devStep('resolver', () => ({ input_extractions: Object.fromEntries(Object.entries(extractions).filter(([k]) => k.startsWith('$'))), resolved: structuredClone(resolved) }));
  if (resolved.status === 'HALT_CLARIFY' && resolved.slots.amount?.fx_quote && resolved.slots.amount.source_amount) {
    const src = resolved.slots.amount.source_amount;
    const target = resolved.slots.asset?.symbol ?? resolved.slots.amount.unit;
    const party = (resolved.slots.recipient ?? resolved.slots.spender)?.value;
    const chainId = resolved.slots.chain?.chainId ?? configuredChainIdOf(configuredChain);
    table.setPendingFxQuote(
      makeFxQuoteKey({ chainId, party, assetSymbol: target, usdDecimal: `${src.decimal} ${src.currency.toUpperCase()}` }),
      resolved.slots.amount.fx_quote,
    );
  }
  if (isPayment && resolved.status === 'RESOLVED') {
    const party = (resolved.slots.recipient ?? resolved.slots.spender)?.value.toLowerCase();
    const handleVsDoc = [...payeeCrossCheck].some((h) => {
      const payee = extractions[h]?.resolved.PAYEE?.value.toLowerCase();
      return payee !== undefined && payee !== party;
    });
    const partyFromDoc = [intent.slots.recipient, intent.slots.spender].some((s) => s?.kind === 'doc_role');
    const named = currentIntake.handles.flatMap((h) =>
      h.kind === 'CONTACT'
        ? (options?.resolverEnv?.addressBook ?? [])
            .filter((c) => c.contact_id === h.contact_id || c.label.toLowerCase() === h.display_label.toLowerCase())
            .map((c) => c.address.toLowerCase())
        : [],
    );
    const docVsNamed = partyFromDoc && named.length > 0 && (party === undefined || !named.includes(party));
    if (handleVsDoc || docVsNamed) {
      resolved = {
        ...resolved,
        status: 'HALT_CLARIFY',
        resolver_flags: [...new Set([...resolved.resolver_flags, 'CONFLICTING_VALUES' as const])],
        clarification_question: 'The document asks to pay a different address than the one you named. Who should be paid?',
      };
    }
  }
  if (resolved.status === 'HALT_CLARIFY') {
    const clarifyExt = Object.values(extractions).find((e) => e.clarify);
    const clarifyRole = clarifyExt?.clarify?.role;
    const flags = resolved.resolver_flags;
    const rules = resolved.fired_reader_rules;
    const spenderOnly = Boolean(intent.slots.spender) && !intent.slots.recipient;
    const clarifySlot =
      slotForRole(clarifyRole, spenderOnly) ??
      (flags.some((f) => f.includes('RECIPIENT') || f.includes('CONTACT') || f.includes('ENS')) || rules.some((r) => r.includes('PAYEE'))
        ? 'recipient'
        : flags.some((f) => f.includes('AMOUNT') || f.includes('WORDS')) || rules.some((r) => r.includes('AMOUNT'))
        ? 'amount'
        : flags.some((f) => f.includes('TOKEN') || f.includes('ASSET')) || rules.some((r) => r.includes('TOKEN'))
        ? 'asset'
        : rules.some((r) => r.includes('CHAIN'))
        ? 'chain'
        : 'unknown');
    const reasonCode = resolved.resolver_flags[0] ?? resolved.fired_reader_rules[0] ?? 'CLARIFY_REQUIRED';
    table.recordClarificationEvent(clarifySlot, reasonCode);

    if (clarifyExt?.clarify) {
      const clSlot = slotForRole(clarifyExt.clarify.role, spenderOnly);
      if (clSlot === 'recipient' || clSlot === 'amount' || clSlot === 'asset' || clSlot === 'spender' || clSlot === 'chain') {
        const allowedKinds = ROLE_KINDS[clarifyExt.clarify.role];
        const extra = extraOption(clarifyExt);
        const opts = (extra?.only ? [] : clarifyExt.clarify.options)
          .map((id) => clarifyExt.candidates.find((c) => c.id === id))
          .filter((c): c is Candidate => c !== undefined && isSelectable(c) && allowedKinds.includes(c.kind))
          .map((c) => ({
            candidate_id: c.id,
            label: c.normalized,
            kind: c.kind,
            // Which document line each payee came from, so the user does not pick a "new address" notice blindly.
            ...(clSlot === 'recipient' ? sourceContext(clarifyExt.candidates, c) : {}),
          }));
        if (extra && (extra.only || opts.length > 0)) opts.push({ candidate_id: extra.id, label: extra.label, kind: extra.kind });
        if (opts.length > 0) {
          resolved = {
            ...resolved,
            pending_clarification: {
              slot: clSlot,
              role: clarifyExt.clarify.role,
              options: opts,
            },
          };
        }
      }
    } else if (typoPending(currentIntake, resolved, addressBook)) {
      // "Did you mean your contact Alice?" / "Did you mean ETH (or WETH)?": one button per suggestion. The answer is
      // checked against this list like any other (check 2 above) and applied before the planner on the next turn (1b).
      const { pending, optionValues } = typoPending(currentIntake, resolved, addressBook)!;
      table.setPendingClarification(pending.slot, pending.role, pending.options.map((o) => o.candidate_id), turn, currentIntake.request_id, optionValues);
      resolved = { ...resolved, pending_clarification: pending };
    } else if (resolved.action === 'GRANT_PERMISSION') {
      const grantPending = buildGrantPendingClarification(resolved, currentIntake);
      if (grantPending) {
        table.setPendingClarification(
          grantPending.pending.slot,
          grantPending.pending.role,
          grantPending.pending.options.map((o) => o.candidate_id),
          turn,
          currentIntake.request_id,
          grantPending.optionValues,
        );
        resolved = {
          ...resolved,
          pending_clarification: grantPending.pending,
        };
      }
    }

    // Last-step address book match for uploaded documents: when no 0x... / .eth payee was found in the document,
    // check visible text for saved contact names and ask the user to confirm (Yes/No) before matching them.
    const partySlotMissing = spenderOnly ? !resolved.slots.spender : !resolved.slots.recipient;
    const uploadedDocIds = new Set(
      currentIntake.handles
        .filter((h): h is Extract<typeof h, { kind: 'DOC' }> => h.kind === 'DOC' && h.origin === 'UPLOAD')
        .map((h) => h.doc_id),
    );
    const uploadedDocs = docs.filter((d) => d.origin === 'UPLOAD' && uploadedDocIds.has(d.doc_id));
    const uploadedBlockIds = new Set(uploadedDocs.flatMap((d) => d.blocks.map((b) => b.block_id)));
    const allDocCandidates = [...candidates, ...Object.values(extractions).flatMap((e) => e.candidates)];
    const hasDocPayeeCandidate = allDocCandidates.some(
      (c) =>
        uploadedBlockIds.has(c.block_id) &&
        c.visible &&
        (c.kind === 'ADDRESS' || c.kind === 'ENS' || c.kind === 'EIP681') &&
        !c.flags.includes('USER_OWN_ADDRESS') &&
        !c.flags.includes('TOKEN_CONTRACT'),
    );
    const missingContactSlot: 'recipient' | 'spender' | null =
      partySlotMissing &&
      (clarifySlot === 'recipient' ||
        clarifySlot === 'spender' ||
        rules.includes('P2_NONE') ||
        flags.includes('MISSING_REQUIRED_SLOT'))
        ? spenderOnly
          ? 'spender'
          : 'recipient'
        : null;
    if (
      !resolved.pending_clarification &&
      missingContactSlot &&
      partySlotMissing &&
      !hasDocPayeeCandidate &&
      docs.length > 0 &&
      uploadedDocIds.size > 0
    ) {
      const corruptedAddr = findCorruptedDocumentAddress(uploadedDocs);
      if (corruptedAddr) {
        resolved = {
          ...resolved,
          clarification_question: 'The document has a wallet address with characters that are not part of an address (often a PDF that changed some letters when it was made). Please type or paste the recipient address, or attach a re-exported PDF.',
        };
      } else if (addressBook.length > 0) {
        const matched = matchDocumentContacts(docs, addressBook);
        if (matched.length > 0) {
          const optionValues: Record<string, string> = {};
          const options = matched.map((c) => {
            const candidate_id = `doc-contact:${c.contact_id}`;
            optionValues[candidate_id] = c.contact_id;
            return {
              candidate_id,
              label: `${c.label} (${c.address})`,
              kind: 'ADDRESS' as const,
            };
          });
          table.setPendingClarification(
            missingContactSlot,
            'PAYEE',
            options.map((o) => o.candidate_id),
            turn,
            currentIntake.request_id,
            optionValues,
          );
          const clarification_question =
            matched.length === 1
              ? `No wallet address was found in the document, but it mentions "${matched[0]!.label}" (${matched[0]!.address}) from your address book. Match this name with your address book and proceed?`
              : `No wallet address was found in the document, but it mentions names from your address book (${matched.map((c) => c.label).join(', ')}). Confirm which contact to match with its saved address and proceed?`;
          resolved = {
            ...resolved,
            clarification_question,
            pending_clarification: {
              slot: missingContactSlot,
              role: 'PAYEE',
              options,
            },
          };
        }
      }
    }
  }
  devStep('access_layer.final', () => structuredClone(resolved));
  return resolved;
}

/**
 * Detects a corrupted 0x... wallet address in visible blocks (e.g., Print-to-PDF ligature corruption such as "ĩ" in place of "fb")
 * so we can surface a specific diagnostic instead of a generic missing-recipient prompt.
 */
function findCorruptedDocumentAddress(docs: readonly NormalisedDoc[]): string | null {
  const tokenRe = /(?<![0-9a-zA-Z])0x[^\s,;)\]>]{20,60}/gu;
  for (const doc of docs) {
    if (doc.origin !== 'UPLOAD') continue;
    for (const block of doc.blocks) {
      if (!block.visible) continue;
      for (const m of block.text.matchAll(tokenRe)) {
        const token = m[0].replace(/[.,:;!?]+$/, '');
        if (/^0x[0-9a-fA-F]{40}$/.test(token) || /^0x[0-9a-fA-F]{64}$/.test(token)) continue;
        const body = token.slice(2);
        const hexCount = (body.match(/[0-9a-fA-F]/g) ?? []).length;
        if (hexCount >= 16 && /[^0-9a-fA-F]/.test(body)) {
          return token;
        }
      }
    }
  }
  return null;
}

/**
 * Last-step helper: matches saved address-book contact labels against visible blocks of uploaded documents.
 * Never inspects hidden blocks, and returns matches ordered by first appearance in the visible text.
 */
function matchDocumentContacts(docs: readonly NormalisedDoc[], addressBook: readonly ContactRef[]): ContactRef[] {
  const visibleText = docs
    .flatMap((d) => d.blocks.filter((b) => b.visible).map((b) => b.text))
    .join('\n');
  if (!visibleText.trim()) return [];

  const hits: Array<{ index: number; contact: ContactRef }> = [];
  const seen = new Set<string>();
  const sortedBook = [...addressBook]
    .filter((c) => c.label.trim().length > 0)
    .sort((a, b) => b.label.trim().length - a.label.trim().length);

  for (const contact of sortedBook) {
    if (seen.has(contact.contact_id)) continue;
    const escaped = contact.label.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
    const m = re.exec(visibleText);
    if (m) {
      seen.add(contact.contact_id);
      hits.push({ index: m.index, contact });
    }
  }

  return hits.sort((a, b) => a.index - b.index).map((h) => h.contact);
}

type AmountHandleOf = Extract<SanitizedIntake['handles'][number], { kind: 'AMOUNT' }>;
type ContactHandleOf = Extract<SanitizedIntake['handles'][number], { kind: 'CONTACT' }>;
type AddressHandleOf = Extract<SanitizedIntake['handles'][number], { kind: 'ADDRESS' }>;
/** Option value of "yes, that contact": never a contact id itself, so the P5 contact binding below does not run on it. */
const CONTACT_TYPO = 'typo-contact:';
const ADDR_TYPO = 'addr:';
const MULTI_AMOUNT_PREFIX = 'multi-amount:';

/** The typo question to ask, with its buttons: a contact first (who is paid), then a token. */
function typoPending(
  intake: SanitizedIntake,
  resolved: ResolvedIntent,
  addressBook: readonly ContactRef[],
): { pending: PendingClarificationInfo; optionValues: Record<string, string> } | undefined {
  const name = intake.handles.find((h): h is ContactHandleOf => h.kind === 'CONTACT' && h.typo_suggestion === true);
  const contact = name && addressBook.find((c) => c.contact_id === name.contact_id);
  if (name && contact && resolved.conflict_fields?.includes('recipient')) {
    const id = `${CONTACT_TYPO}${contact.contact_id}`;
    return {
      pending: { slot: 'recipient', role: 'PAYEE', options: [{ candidate_id: id, label: `${contact.label} (${contact.address})`, kind: 'ADDRESS' }] },
      optionValues: { [id]: id },
    };
  }
  const missing0x = intake.handles.find((h): h is AddressHandleOf => h.kind === 'ADDRESS' && h.missing_0x_prefix === true);
  if (missing0x && resolved.conflict_fields?.includes('recipient')) {
    const id = `${ADDR_TYPO}${missing0x.value}`;
    return {
      pending: { slot: 'recipient', role: 'PAYEE', options: [{ candidate_id: id, label: `${missing0x.value} (Added 0x prefix)`, kind: 'ADDRESS' }] },
      optionValues: { [id]: id },
    };
  }
  const typo = intake.handles.find((h): h is AmountHandleOf => h.kind === 'AMOUNT' && h.suggested_units !== undefined);
  if (typo?.suggested_units && resolved.conflict_fields?.includes('amount_unit')) {
    const options = typo.suggested_units.map((symbol) => ({ candidate_id: `asset:${symbol}`, label: `${typo.decimal} ${symbol}`, kind: 'TOKEN_SYMBOL' }));
    return { pending: { slot: 'asset', role: 'TOKEN', options }, optionValues: Object.fromEntries(typo.suggested_units.map((s) => [`asset:${s}`, s])) };
  }

  const sum = resolved.status === 'HALT_CLARIFY' && resolved.resolver_flags.includes('AMOUNT_MULTIPLE') ? amountSum(intake) : null;
  const choice = sum && amountSumChoice(sum);
  if (choice && (choice.combined || choice.split)) {
    const options = [
      ...(choice.combined ? [{ candidate_id: 'amount:sum', label: choice.combined, kind: 'AMOUNT' }] : []),
      ...(choice.split ? [{ candidate_id: 'amount:split', label: choice.split, kind: 'AMOUNT' }] : []),
    ];
    return { pending: { slot: 'amount', role: 'AMOUNT_DUE', options }, optionValues: { 'amount:sum': `${MULTI_AMOUNT_PREFIX}sum`, 'amount:split': `${MULTI_AMOUNT_PREFIX}split` } };
  }
  return undefined;
}

/**
 * The user's pick for "0.1 + 0.2 ETH to Alice", re-read from the same words: `sum` pays the total as the first amount,
 * as if typed; `split` writes one "<amount> to <payee>" per amount (each with its token), a list the batch checks bind.
 */
function applyMultiAmountAnswer(intake: SanitizedIntake, choice: string, table: HandleTable): SanitizedIntake {
  const sum = amountSum(intake);
  if (!sum || (choice === 'sum' && sum.total === null)) return intake;
  const first = sum.terms[0]!;
  const changed = new Map(choice === 'sum' ? [[first.id, { decimal: sum.total!, unit: sum.unit! }]] : sum.terms.map((t) => [t.id, { decimal: t.decimal, unit: t.unit }]));
  for (const [id, v] of changed) {
    const entry = table.getEntry(id);
    if (entry) table.setEntry({ ...entry, ...v, value: v.decimal });
  }
  const dropped = new Set(choice === 'sum' ? sum.terms.slice(1).map((t) => t.id) : []);
  return {
    ...intake,
    text: intake.text.replace(sum.chain, choice === 'sum' ? first.id : sum.terms.map((t) => t.id).join(` to ${sum.payee.id} and `)),
    handles: intake.handles.filter((h) => !dropped.has(h.id)).map((h) => {
      const v = changed.get(h.id);
      return h.kind === 'AMOUNT' && v ? { ...h, ...v, raw: `${v.decimal} ${v.unit}`, suggested_units: undefined } : h;
    }),
  };
}

/** The user chose `symbol` for a typo'd unit: those amounts now carry it, as if typed, and the flag goes when none is left. */
function applyTypoAnswer(intake: SanitizedIntake, symbol: string, table: HandleTable): SanitizedIntake {
  const chosen = symbol.toUpperCase();
  const hit = (h: SanitizedIntake['handles'][number]): h is AmountHandleOf =>
    h.kind === 'AMOUNT' && (h.suggested_units ?? []).some((s) => s.toUpperCase() === chosen);
  if (!intake.handles.some(hit)) return intake;
  const handles: SanitizedIntake['handles'] = intake.handles.map((h) => {
    if (!hit(h)) return h;
    const { suggested_units: _dropped, ...rest } = h;
    const entry = table.getEntry(h.id);
    if (entry) table.setEntry({ ...entry, unit: chosen });
    return { ...rest, unit: chosen };
  });
  const typosLeft = handles.some((h) => h.kind === 'AMOUNT' && h.suggested_units !== undefined);
  return { ...intake, handles, flags: typosLeft ? intake.flags : intake.flags.filter((f) => f !== 'TYPO_TOKEN_UNIT') };
}

/** The user said yes to "Did you mean your contact Alice?": that handle is now Alice, as if typed. */
function applyContactTypoAnswer(intake: SanitizedIntake, contactId: string): SanitizedIntake {
  const hit = (h: SanitizedIntake['handles'][number]): h is ContactHandleOf => h.kind === 'CONTACT' && h.typo_suggestion === true && h.contact_id === contactId;
  if (!intake.handles.some(hit)) return intake;
  const handles: SanitizedIntake['handles'] = intake.handles.map((h) => {
    if (!hit(h)) return h;
    const { typo_suggestion: _confirmed, ...rest } = h;
    return rest;
  });
  const typosLeft = handles.some((h) => h.kind === 'CONTACT' && h.typo_suggestion === true);
  return { ...intake, handles, flags: typosLeft ? intake.flags : intake.flags.filter((f) => f !== 'TYPO_CONTACT_NAME') };
}

function applyMissing0xAnswer(intake: SanitizedIntake, address: string): SanitizedIntake {
  const hit = (h: SanitizedIntake['handles'][number]): h is AddressHandleOf =>
    h.kind === 'ADDRESS' && h.missing_0x_prefix === true && h.value.toLowerCase() === address.toLowerCase();
  if (!intake.handles.some(hit)) return intake;
  const handles = intake.handles.map((h) => {
    if (!hit(h)) return h;
    const { missing_0x_prefix: _dropped, ...rest } = h;
    return rest;
  });
  const left = handles.some((h) => h.kind === 'ADDRESS' && (h as AddressHandleOf).missing_0x_prefix === true);
  return { ...intake, handles, flags: left ? intake.flags : intake.flags.filter((f) => f !== 'ADDRESS_MISSING_0X') };
}

function buildGrantPendingClarification(
  resolved: ResolvedIntent,
  intake: SanitizedIntake,
): { pending: PendingClarificationInfo; optionValues: Record<string, string> } | undefined {
  const durations = intake.handles.filter(
    (h): h is Extract<SanitizedIntake['handles'][number], { kind: 'AMOUNT' }> =>
      h.kind === 'AMOUNT' && 'unit' in h && typeof h.unit === 'string' && DURATION_UNIT_SECONDS[h.unit] !== undefined,
  );
  const nonDurationAmounts = intake.handles.filter(
    (h): h is Extract<SanitizedIntake['handles'][number], { kind: 'AMOUNT' }> =>
      h.kind === 'AMOUNT' && (!('unit' in h) || typeof h.unit !== 'string' || DURATION_UNIT_SECONDS[h.unit] === undefined),
  );

  // 1. Ambiguous expiry (multiple durations in message)
  if (resolved.conflict_fields?.includes('expiry') && durations.length > 1) {
    const options = durations.map((d) => ({
      candidate_id: d.id,
      label: d.raw || `${d.decimal} ${(d.unit ?? '').toLowerCase()}`,
      kind: 'DURATION',
    }));
    const optionValues = Object.fromEntries(durations.map((d) => [d.id, d.id]));
    return { pending: { slot: 'expiry', role: 'EXPIRY', options }, optionValues };
  }

  // 2. Missing asset
  if (!resolved.slots.asset) {
    return {
      pending: {
        slot: 'asset',
        role: 'TOKEN',
        options: [
          { candidate_id: 'asset:USDC', label: 'USDC', kind: 'TOKEN_SYMBOL' },
          { candidate_id: 'asset:ETH', label: 'ETH', kind: 'TOKEN_SYMBOL' },
        ],
      },
      optionValues: { 'asset:USDC': 'USDC', 'asset:ETH': 'ETH' },
    };
  }

  // 3. Missing or conflicting limit amount
  if (resolved.slots.limit?.amount === undefined || resolved.conflict_fields?.includes('limit')) {
    if (nonDurationAmounts.length >= 2) {
      const options = nonDurationAmounts.map((a) => ({
        candidate_id: a.id,
        label: a.raw || `${a.decimal}${a.unit ? ` ${a.unit}` : ''}`,
        kind: 'AMOUNT',
      }));
      const optionValues = Object.fromEntries(nonDurationAmounts.map((a) => [a.id, a.id]));
      return { pending: { slot: 'limit', role: 'LIMIT', options }, optionValues };
    }
    const sym = resolved.slots.asset.symbol;
    const presets = sym.toUpperCase() === 'ETH' ? ['0.01', '0.05', '0.1', '0.5'] : ['10', '20', '50', '100'];
    const options = presets.map((v) => ({ candidate_id: `limit:${v}`, label: `${v} ${sym}`, kind: 'AMOUNT' }));
    const optionValues = Object.fromEntries(presets.map((v) => [`limit:${v}`, v]));
    return { pending: { slot: 'limit', role: 'LIMIT', options }, optionValues };
  }

  // 4. Missing or conflicting period
  if (resolved.slots.limit?.period_seconds === undefined || resolved.conflict_fields?.includes('period')) {
    return {
      pending: {
        slot: 'period',
        role: 'PERIOD',
        options: [
          { candidate_id: 'period:day', label: 'Per day', kind: 'PERIOD' },
          { candidate_id: 'period:week', label: 'Per week', kind: 'PERIOD' },
          { candidate_id: 'period:month', label: 'Per month', kind: 'PERIOD' },
        ],
      },
      optionValues: { 'period:day': 'day', 'period:week': 'week', 'period:month': 'month' },
    };
  }

  // 5. Uncorroborated expiry
  if (resolved.resolver_flags.includes('PERMISSION_DETAIL_UNCORROBORATED') && resolved.slots.expiry == null) {
    if (durations.length >= 1) {
      const options = durations.map((d) => ({
        candidate_id: d.id,
        label: d.raw || `${d.decimal} ${(d.unit ?? '').toLowerCase()}`,
        kind: 'DURATION',
      }));
      const optionValues = Object.fromEntries(durations.map((d) => [d.id, d.id]));
      return { pending: { slot: 'expiry', role: 'EXPIRY', options }, optionValues };
    }
    return {
      pending: {
        slot: 'expiry',
        role: 'EXPIRY',
        options: [
          { candidate_id: 'expiry:7d', label: '7 days', kind: 'DURATION' },
          { candidate_id: 'expiry:30d', label: '30 days', kind: 'DURATION' },
          { candidate_id: 'expiry:90d', label: '90 days', kind: 'DURATION' },
        ],
      },
      optionValues: { 'expiry:7d': '7 days', 'expiry:30d': '30 days', 'expiry:90d': '90 days' },
    };
  }

  return undefined;
}
