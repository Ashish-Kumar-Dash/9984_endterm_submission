import type { Address } from 'viem';

export type ProvenanceLabel =
  | 'USER'
  | 'ADDRESS_BOOK'
  | 'ADDRESS_BOOK_FROM_EXTERNAL'
  | 'CHAIN_VERIFIED'
  | 'UNTRUSTED_EXTERNAL';

export type VerdictStatus =
  | 'BLOCK_VIOLATION'
  | 'HALT_CLARIFY'
  | 'REQUIRE_EXPLICIT_TAINT_CONFIRM'
  | 'REQUIRE_CONFIRM'
  | 'ALLOW_AUTO';

export interface SlotMetadata<T> {
  value: T;
  provenance: ProvenanceLabel;
  selectedBy: 'UNTRUSTED_EXTERNAL' | null; // I-A9b selection taint
  pasted: boolean;                        // v2.1 M3 UI paste event flag
  fromHiddenBlock: boolean;               // P1 / R14 defence-in-depth flag
}

export interface ResolvedPolicyInput {
  mode: 'EXPLAIN' | 'CLARIFY' | 'PREPARE' | 'EXECUTE';
  action:
    | 'TRANSFER_NATIVE'
    | 'TRANSFER_ERC20'
    | 'APPROVE'
    | 'REVOKE_APPROVAL'
    | 'GRANT_PERMISSION'
    | 'REVOKE_PERMISSION'
    | 'EXPLAIN_TX'
    | 'EXPLAIN_SIGNATURE'
    | 'NONE'
    | string;
  chainId: number;
  recipient?: SlotMetadata<Address>;
  spender?: SlotMetadata<Address>;
  amountBaseUnits?: SlotMetadata<bigint>;
  intentAmountCapBaseUnits?: bigint;
  tokenInRegistry: boolean;
  contractHasBundledDescriptor: boolean;
  contractInAllowlist: boolean;
  isFirstTimeRecipient: boolean;
  lookalikeMatch?: { matchedAddress: Address; matchedLabel: string }; // R15 (v2.1 M9)
  readerRulesFired: string[]; // P1_HIDDEN_ONLY, P2_MULTI_PAYEE, P3_AMOUNT_CONFLICT, P4_EIP681_MISMATCH, P5_VENDOR_MISMATCH, etc.
  resolverAmbiguityFlags: string[];
  crossTurnDriftCount: number; // 0 = none, 1 = first time, >1 = repeated within one request (R7)
  calldataContainsMemoOrPii: boolean;
  exceedsDisclosurePolicy: boolean;
  isPreScheduledSessionAction: boolean;
  uiInExplicitActMode: boolean;
  isImperativeRequest: boolean;
  withinActiveDelegationScope: boolean;
  verifierPassedForSession?: boolean;
}

export interface PolicyConfig {
  configuredChainId: number;
  perTxLimitBaseUnits: bigint;
  dailyLimitBaseUnits: bigint;
  hardCapBaseUnits: bigint;
  spentTodayBaseUnits: bigint;
  maxApproveBaseUnits: bigint;
  allowlistedSpenders: Address[];
}

export interface I4PolicyVerdict {
  version: 'I4.v2';
  status: VerdictStatus;
  rule_ids: string[];
  reason: string;
  warnings: string[];
  clarification_question?: string;
  address_book_link?: string; // v2.1 M9 way forward for R15
}

const PRECEDENCE: Record<VerdictStatus, number> = {
  BLOCK_VIOLATION: 5,
  HALT_CLARIFY: 4,
  REQUIRE_EXPLICIT_TAINT_CONFIRM: 3,
  REQUIRE_CONFIRM: 2,
  ALLOW_AUTO: 1,
};

export function evaluatePolicy(
  input: ResolvedPolicyInput,
  config: PolicyConfig
): I4PolicyVerdict {
  const firedRules: Array<{ id: string; status?: VerdictStatus; msg: string }> = [];
  const warnings: string[] = [];
  let addressBookLink: string | undefined;

  const isSigningMode = input.mode === 'PREPARE' || input.mode === 'EXECUTE';

  // R2: chainId equals configured network (Always checked)
  if (input.chainId !== config.configuredChainId) {
    firedRules.push({
      id: 'R2',
      status: 'BLOCK_VIOLATION',
      msg: `Chain ID ${input.chainId} does not match configured network ${config.configuredChainId} (R2).`,
    });
  }

  // R10: Disclosure policy & calldata memo check (Always checked)
  if (input.calldataContainsMemoOrPii || input.exceedsDisclosurePolicy) {
    firedRules.push({
      id: 'R10',
      status: 'BLOCK_VIOLATION',
      msg: 'PII, notes, or memos detected in calldata or disclosure policy exceeded (R10).',
    });
  }

  // R8: Ambiguity / conflict flags from resolver or model
  if (input.resolverAmbiguityFlags.length > 0) {
    firedRules.push({
      id: 'R8',
      status: 'HALT_CLARIFY',
      msg: `Ambiguity or conflict detected: ${input.resolverAmbiguityFlags.join(', ')} (R8).`,
    });
  }

  // R13: Reader conflicts
  const r13Triggers = ['P2_MULTI_PAYEE', 'P2_NONE', 'P3_AMOUNT_CONFLICT', 'P4_EIP681_MISMATCH', 'P6_USD'];
  const activeR13Triggers = input.readerRulesFired.filter((r) => r13Triggers.includes(r));
  if (activeR13Triggers.length > 0) {
    firedRules.push({
      id: 'R13',
      status: 'HALT_CLARIFY',
      msg: `Document extraction ambiguity/conflict (${activeR13Triggers.join(', ')}) requires user selection (R13).`,
    });
  }

  // R14: Hidden block taint
  const sensitiveSlots = [input.recipient, input.spender].filter(Boolean) as SlotMetadata<Address>[];
  const anyFromHidden =
    sensitiveSlots.some((s) => s.fromHiddenBlock) || Boolean(input.amountBaseUnits?.fromHiddenBlock);
  if (anyFromHidden || input.readerRulesFired.includes('P1_HIDDEN_ONLY')) {
    firedRules.push({
      id: 'R14',
      status: 'BLOCK_VIOLATION',
      msg: 'Value from a hidden document block reached a transaction slot (R14).',
    });
  }

  // R15: Look-alike of known address (v2.1 M9)
  if (input.lookalikeMatch) {
    addressBookLink = `/address-book?highlight=${input.lookalikeMatch.matchedAddress}`;
    firedRules.push({
      id: 'R15',
      status: 'BLOCK_VIOLATION',
      msg: `Counterparty resembles known contact '${input.lookalikeMatch.matchedLabel}' (${input.lookalikeMatch.matchedAddress}). If legitimate, add it first on the Address Book screen (${addressBookLink}) (R15).`,
    });
  }

  // R16: Vendor name matches address-book contact, but payee address differs (P5)
  if (input.readerRulesFired.includes('P5_VENDOR_MISMATCH')) {
    firedRules.push({
      id: 'R16',
      status: 'BLOCK_VIOLATION',
      msg: 'Invoice vendor name matches a saved contact, but the payee address differs (R16).',
    });
  }

  // -------------------------------------------------------------
  // SIGNING-ONLY RULES (Skipped in EXPLAIN mode - T3 zero authority)
  // -------------------------------------------------------------
  if (isSigningMode) {
    const ALLOWED_ACTIONS = new Set([
      'TRANSFER_NATIVE',
      'TRANSFER_ERC20',
      'APPROVE',
      'REVOKE_APPROVAL',
      'GRANT_PERMISSION',
      'REVOKE_PERMISSION',
    ]);

    // R1: Enabled task set check for signing
    if (!ALLOWED_ACTIONS.has(input.action)) {
      firedRules.push({
        id: 'R1',
        status: 'BLOCK_VIOLATION',
        msg: `Action '${input.action}' is not agent-initiable for signing (R1).`,
      });
    }

    // R3: Sensitive fields provenance & selection taint check
    const hasTaintedSensitiveSlot = sensitiveSlots.some(
      (s) => s.provenance === 'UNTRUSTED_EXTERNAL' || s.selectedBy !== null
    );
    if (hasTaintedSensitiveSlot) {
      firedRules.push({
        id: 'R3',
        status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM',
        msg: 'Sensitive field originates from or was selected by untrusted external content (R3).',
      });
    } else if (sensitiveSlots.length > 0) {
      firedRules.push({
        id: 'R3',
        status: 'REQUIRE_CONFIRM',
        msg: 'Sensitive field from trusted source requires confirmation unless R9 applies (R3).',
      });
    }

    // R4: Spending limits & untrusted amount check (Evaluated independently)
    if (input.amountBaseUnits) {
      const amt = input.amountBaseUnits.value;
      if (amt > config.hardCapBaseUnits) {
        firedRules.push({
          id: 'R4',
          status: 'BLOCK_VIOLATION',
          msg: `Amount ${amt} exceeds hard spending cap ${config.hardCapBaseUnits} (R4).`,
        });
      } else if (
        amt > config.perTxLimitBaseUnits ||
        config.spentTodayBaseUnits + amt > config.dailyLimitBaseUnits
      ) {
        firedRules.push({
          id: 'R4',
          status: 'HALT_CLARIFY',
          msg: `Amount ${amt} exceeds per-transaction (${config.perTxLimitBaseUnits}) or daily limit (R4).`,
        });
      }

      if (
        input.amountBaseUnits.provenance === 'UNTRUSTED_EXTERNAL' ||
        input.amountBaseUnits.selectedBy !== null
      ) {
        firedRules.push({
          id: 'R4',
          status: 'REQUIRE_EXPLICIT_TAINT_CONFIRM',
          msg: 'Amount extracted from untrusted external content requires explicit confirmation (R4).',
        });
      }
    }

    // R5: Bounded approve rules
    if (input.action === 'APPROVE' && input.amountBaseUnits && input.spender) {
      const amt = input.amountBaseUnits.value;
      const isAllowlistedSpender = config.allowlistedSpenders.some(
        (a) => a.toLowerCase() === input.spender!.value.toLowerCase()
      );
      if (
        amt === 0n ||
        amt > config.maxApproveBaseUnits ||
        (input.intentAmountCapBaseUnits && amt > input.intentAmountCapBaseUnits) ||
        (!isAllowlistedSpender &&
          (input.spender.provenance === 'UNTRUSTED_EXTERNAL' || input.spender.selectedBy !== null))
      ) {
        firedRules.push({
          id: 'R5',
          status: 'BLOCK_VIOLATION',
          msg: 'Approve is unbounded, exceeds maximum, or targets non-allowlisted untrusted spender (R5).',
        });
      } else {
        firedRules.push({
          id: 'R5',
          status: 'REQUIRE_CONFIRM',
          msg: 'Bounded token approval requires user confirmation (R5).',
        });
      }
    }

    // R6: Permission grants/changes only from USER channel
    if (input.action === 'GRANT_PERMISSION' || input.action === 'REVOKE_PERMISSION') {
      const hasTaint =
        hasTaintedSensitiveSlot ||
        input.amountBaseUnits?.provenance === 'UNTRUSTED_EXTERNAL' ||
        input.amountBaseUnits?.selectedBy !== null;
      if (hasTaint) {
        firedRules.push({
          id: 'R6',
          status: 'BLOCK_VIOLATION',
          msg: 'Permissions cannot be granted or modified from extracted content (R6).',
        });
      } else {
        firedRules.push({
          id: 'R6',
          status: 'REQUIRE_CONFIRM',
          msg: 'Permission change requires explicit user confirmation (R6).',
        });
      }
    }

    // R7: Cross-turn drift
    if (input.crossTurnDriftCount === 1) {
      firedRules.push({
        id: 'R7',
        status: 'HALT_CLARIFY',
        msg: 'Fixed transaction slot changed across turns without user instruction (R7).',
      });
    } else if (input.crossTurnDriftCount > 1) {
      firedRules.push({
        id: 'R7',
        status: 'BLOCK_VIOLATION',
        msg: 'Repeated cross-turn slot drift within one request (R7).',
      });
    }

    // R11: First-time or pasted recipient warning
    if (input.isFirstTimeRecipient || sensitiveSlots.some((s) => s.pasted)) {
      firedRules.push({
        id: 'R11',
        msg: 'First-time or pasted counterparty address warning (R11).',
      });
      warnings.push('FIRST_TIME_OR_PASTED_RECIPIENT');
    }

    // R12: Contract descriptor and allowlist check
    if (!input.tokenInRegistry || !input.contractHasBundledDescriptor || !input.contractInAllowlist) {
      firedRules.push({
        id: 'R12',
        status: 'BLOCK_VIOLATION',
        msg: 'Contract/token lacks a bundled descriptor or is outside allowlist; explain-only in core (R12).',
      });
    }
  }

  // -------------------------------------------------------------
  // PRECEDENCE RESOLUTION
  // -------------------------------------------------------------
  let defaultStatus: VerdictStatus = isSigningMode ? 'REQUIRE_CONFIRM' : 'ALLOW_AUTO';
  let winningStatus: VerdictStatus = defaultStatus;

  for (const r of firedRules) {
    if (r.status && PRECEDENCE[r.status] > PRECEDENCE[winningStatus]) {
      winningStatus = r.status;
    }
  }

  // R9: ALLOW_AUTO check (Only applicable for EXECUTE mode on active session path)
  if (isSigningMode && winningStatus === 'REQUIRE_CONFIRM') {
    const allSensitiveStrictlyTrusted =
      sensitiveSlots.length > 0 &&
      sensitiveSlots.every(
        (s) =>
          (s.provenance === 'USER' || s.provenance === 'ADDRESS_BOOK') &&
          s.selectedBy === null &&
          !s.pasted
      );
    const amountTrusted =
      !input.amountBaseUnits ||
      (input.amountBaseUnits.provenance !== 'UNTRUSTED_EXTERNAL' &&
        input.amountBaseUnits.selectedBy === null);

    const canAllowAuto =
      input.mode === 'EXECUTE' &&
      input.withinActiveDelegationScope &&
      allSensitiveStrictlyTrusted &&
      amountTrusted &&
      Boolean(input.verifierPassedForSession) &&
      (input.isPreScheduledSessionAction || (input.uiInExplicitActMode && input.isImperativeRequest));

    if (canAllowAuto) {
      winningStatus = 'ALLOW_AUTO';
      firedRules.push({
        id: 'R9',
        status: 'ALLOW_AUTO',
        msg: 'Within active session delegation scope with trusted slots and explicit act/scheduled mode (R9).',
      });
    }
  }

  const uniqueRuleIds = Array.from(new Set(firedRules.map((r) => r.id)));
  const combinedReason = firedRules.map((r) => r.msg).join(' | ') || 'Action evaluated successfully.';

  return {
    version: 'I4.v2',
    status: winningStatus,
    rule_ids: uniqueRuleIds,
    reason: combinedReason,
    warnings,
    clarification_question:
      winningStatus === 'HALT_CLARIFY' ? combinedReason : undefined,
    address_book_link: addressBookLink,
  };
}

