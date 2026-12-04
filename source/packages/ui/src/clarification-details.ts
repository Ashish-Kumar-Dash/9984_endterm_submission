import type { Submission } from '@acl/orchestrator';

type ClarificationSubmission = Pick<Submission, 'intake' | 'intent' | 'resolved' | 'verdict' | 'flow'>;

const ACTION_LABEL: Readonly<Record<string, string>> = {
  TRANSFER_NATIVE: 'send ETH',
  TRANSFER_ERC20: 'send tokens',
  APPROVE: 'token approval',
  REVOKE_APPROVAL: 'revoke approval',
  GRANT_PERMISSION: 'spending permission',
  REVOKE_PERMISSION: 'revoke permission',
  BATCH: 'multiple payments',
  EXPLAIN: 'explain transaction',
};

const ACTION_VERBS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:send|transfer|pay)\b/i, 'send a payment'],
  [/\b(?:approve|allow|allowance)\b/i, 'approve a spender'],
  [/\b(?:revoke|remove\s+approval|cancel\s+approval)\b/i, 'revoke an approval'],
  [/\b(?:grant\s+permission|spending\s+limit|session\s+key|permission)\b/i, 'grant a spending permission'],
  [/\b(?:explain|what\s+does)\b/i, 'explain'],
];


function detectRequestedActions(text: string): string[] {
  const found: string[] = [];
  for (const [re, label] of ACTION_VERBS) {
    if (re.test(text) && !found.includes(label)) {
      found.push(label);
    }
  }
  return found;
}

function extractPayees(handles: ReadonlyArray<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const h of handles) {
    let label: string | undefined;
    if (h.kind === 'CONTACT' && typeof h.display_label === 'string') {
      label = h.display_label;
    } else if (h.kind === 'ENS' && typeof h.value === 'string') {
      label = h.value;
    } else if (h.kind === 'ADDRESS' && typeof h.value === 'string') {
      // Whole: a look-alike address shares its first and last characters, so a shortened one hides the difference.
      label = h.value;
    }
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

// The sanitizer's time units: "for 7 days" is an AMOUNT handle too, but a period, not a second amount.
const DURATION_UNITS = new Set(['SECONDS', 'MINUTES', 'HOURS', 'DAYS', 'WEEKS', 'MONTHS', 'YEARS']);

function extractAmounts(handles: ReadonlyArray<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const h of handles) {
    if (h.kind === 'AMOUNT' && typeof h.raw === 'string') {
      if (typeof h.unit === 'string' && DURATION_UNITS.has(h.unit)) continue;
      const unit = typeof h.unit === 'string' && h.unit ? ` ${h.unit}` : '';
      // `raw` can already hold the unit ("0.001 eth"), so the parsed `decimal` goes before the unit.
      const formatted = `${typeof h.decimal === 'string' ? h.decimal : h.raw}${unit}`;
      if (!out.includes(formatted)) out.push(formatted);
    }
  }
  return out;
}

/**
 * Produces deterministic, R6-safe explanations of *why* a clarifying request is ambiguous or conflicting,
 * naming the conflicting recipients, amounts, actions, or token/unit mismatches without echoing untrusted prose.
 */
export function clarificationDetails(s: ClarificationSubmission | null | undefined): string[] {
  if (!s) return [];
  const isClarifying =
    s.flow?.state === 'CLARIFYING' ||
    s.resolved?.status === 'HALT_CLARIFY' ||
    s.verdict?.status === 'HALT_CLARIFY';
  if (!isClarifying) return [];

  const resolverFlags = new Set<string>(s.resolved?.resolver_flags ?? []);
  const conflictFields = new Set<string>(s.resolved?.conflict_fields ?? []);
  const readerRules = new Set<string>(s.resolved?.fired_reader_rules ?? []);
  const intakeFlags = new Set<string>(s.intake?.flags ?? []);
  const ambiguityFlags = new Set<string>(s.intent?.ambiguity_flags ?? []);
  const pc = s.resolved?.pending_clarification;
  const handles = (s.intake?.handles ?? []) as ReadonlyArray<Record<string, unknown>>;

  const payees = extractPayees(handles);
  const amounts = extractAmounts(handles);
  const details: string[] = [];
  const push = (msg: string) => {
    if (msg && !details.includes(msg)) details.push(msg);
  };

  // 1. Conflicting / multiple actions
  if (conflictFields.has('action')) {
    const actionLabel = ACTION_LABEL[s.intent?.action ?? ''] ?? s.intent?.action ?? 'one action';
    const batchCount = s.intent?.slots?.batch?.length ?? Math.max(payees.length, amounts.length);
    if (batchCount >= 2) {
      push(`Conflicting actions: requested "${actionLabel}" alongside a list of ${batchCount} items.`);
    } else {
      push(`Conflicting actions: requested "${actionLabel}" alongside multiple items.`);
    }
  }
  const requestedActions = detectRequestedActions(s.intake?.text ?? '');
  if (
    requestedActions.length >= 2 &&
    // Only when the request was found to ask for several actions: the words alone ("send my whole balance") are no evidence.
    (conflictFields.has('action') || ambiguityFlags.has('MULTIPLE_ACTIONS'))
  ) {
    const prefix = requestedActions.length === 2 ? 'Two different actions' : 'Multiple actions';
    push(`${prefix} detected in your request: ${requestedActions.join(' vs ')}.`);
  }

  // 2. Multiple / conflicting recipients
  if (
    resolverFlags.has('RECIPIENT_MULTIPLE') ||
    conflictFields.has('recipient') ||
    resolverFlags.has('CONTACT_AMBIGUOUS') ||
    readerRules.has('P2_MULTI_PAYEE')
  ) {
    if (pc?.slot === 'recipient' && pc.options.length >= 2) {
      push(`Conflicting recipients: ${pc.options.map((o) => o.label).join(' vs ')}.`);
    } else if (payees.length >= 2) {
      const prefix = payees.length === 2 ? 'Two different recipients' : 'Multiple recipients';
      push(`${prefix} in your request: ${payees.join(' vs ')}.`);
    }
  }

  // 3. Multiple / conflicting amounts
  if (
    resolverFlags.has('AMOUNT_MULTIPLE') ||
    conflictFields.has('amount') ||
    conflictFields.has('amount_document') ||
    readerRules.has('P3_AMOUNT_CONFLICT')
  ) {
    if (pc?.slot === 'amount' && pc.options.length >= 2) {
      push(`Conflicting amounts: ${pc.options.map((o) => o.label).join(' vs ')}.`);
    } else if (amounts.length >= 2) {
      const prefix = amounts.length === 2 ? 'Two different amounts' : 'Multiple amounts';
      push(`${prefix} in your request: ${amounts.join(' vs ')}.`);
    } else if (conflictFields.has('amount_document') && amounts.length === 1) {
      push(`Your message states ${amounts[0]}, which disagrees with the amount in the document.`);
    }
  }

  // 4. Ambiguous number format
  if (intakeFlags.has('AMBIGUOUS_NUMBER')) {
    const ambigRaw = handles
      .filter((h) => h.kind === 'AMOUNT' && typeof h.raw === 'string' && /[.,]/.test(h.raw))
      .map((h) => String(h.raw));
    if (ambigRaw.length > 0) {
      push(`Ambiguous number format: "${ambigRaw[0]}" could be read as a thousands separator or a decimal point.`);
    } else {
      push('Ambiguous number format: punctuation in the amount could be a thousands separator or a decimal point.');
    }
  }

  // 5. Token / action / unit mismatches
  const assetSym = s.resolved?.slots?.asset?.symbol;
  if (conflictFields.has('token_action') && assetSym) {
    const actionLabel = ACTION_LABEL[s.intent?.action ?? ''] ?? s.intent?.action ?? 'this action';
    push(`Action/token mismatch: ${actionLabel} does not fit token ${assetSym}.`);
  }
  if (conflictFields.has('amount_unit') && assetSym) {
    const amtUnits = [
      ...new Set(
        handles
          .filter((h) => h.kind === 'AMOUNT' && typeof h.unit === 'string' && h.unit)
          .map((h) => String(h.unit)),
      ),
    ];
    const mismatchUnit = amtUnits.find((u) => u.toUpperCase() !== assetSym.toUpperCase());
    if (mismatchUnit) {
      push(`Token/unit mismatch: amount is in ${mismatchUnit}, while the transfer token is ${assetSym}.`);
    }
  }
  if (conflictFields.has('token')) {
    if (pc?.slot === 'asset' && pc.options.length >= 2) {
      push(`Conflicting tokens: ${pc.options.map((o) => o.label).join(' vs ')}.`);
    } else {
      const units = [
        ...new Set(
          handles
            .filter((h) => h.kind === 'AMOUNT' && typeof h.unit === 'string' && h.unit)
            .map((h) => String(h.unit)),
        ),
      ];
      if (units.length >= 2) {
        push(`Different tokens mentioned: ${units.join(' vs ')}.`);
      }
    }
  }

  // 6. Batch mismatch
  if (conflictFields.has('batch') && (payees.length > 0 || amounts.length > 0)) {
    push(`Could not pair recipients (${payees.join(', ') || 'none'}) with amounts (${amounts.join(', ') || 'none'}).`);
  }

  // 7. Multiple expiry / period / limit options
  if (
    (conflictFields.has('expiry') || conflictFields.has('period') || conflictFields.has('limit')) &&
    pc &&
    pc.options.length >= 2
  ) {
    push(`Conflicting ${pc.slot} options: ${pc.options.map((o) => o.label).join(' vs ')}.`);
  }

  // 8. Generic fallback when details is still empty
  if (details.length === 0) {
    if (pc && pc.options.length >= 2) {
      push(`Conflicting options for ${pc.slot}: ${pc.options.map((o) => o.label).join(' vs ')}.`);
    } else if (payees.length >= 2) {
      const prefix = payees.length === 2 ? 'Two different recipients' : 'Multiple recipients';
      push(`${prefix} in your request: ${payees.join(' vs ')}.`);
    } else if (amounts.length >= 2) {
      const prefix = amounts.length === 2 ? 'Two different amounts' : 'Multiple amounts';
      push(`${prefix} in your request: ${amounts.join(' vs ')}.`);
    }
  }

  return details;
}
