/**
 * [3] Planner LLM — AI1 Intent Compiler (architecture_v2 §5.4).
 * Prompts are data: loaded dynamically via loadPrompt('planner', profile).
 */
import { IntentIRSchema, type IntentIR, type SanitizedIntake } from './types.ts';
import type { HandleTable, PlannerHistoryEntry } from './handleTable.ts';
import type { HardenedLLMClient, LLMMessage } from './llm.ts';
import { loadPrompt } from './prompts.ts';
import { type ModelProfile, loadModelProfile } from './profile.ts';
import { intentGrammarSchema } from '@acl/interfaces';

/** The planner's output grammar (D-020), built once. */
const INTENT_GRAMMAR = intentGrammarSchema();

export const PLANNER_SYSTEM_PROMPT = loadPrompt('planner');

export interface IntentCompilerOptions {
  configuredChain?: string;
  enableScratchpad?: boolean;
  stripScratchpad?: boolean;
  profile?: ModelProfile | string;
  systemPrompt?: string;
}

function deterministicTransferPlan(intake: SanitizedIntake): IntentIR | null {
  // If there are unconfirmed typos, let the normal clarification questions be asked first
  if (intake.flags.includes('ADDRESS_MISSING_0X') || intake.flags.includes('TYPO_TOKEN_UNIT') || intake.flags.includes('TYPO_CONTACT_NAME')) {
    return null;
  }
  const match = /(?:send|pay|transfer|tip|wire|drop|forward|give|pass)\s+(\$amt_\d+)\s+to\s+(\$(?:contact|addr|ens)_\d+)/i.exec(intake.text);
  if (!match) {
    const amtHandles = intake.handles.filter((h): h is Extract<SanitizedIntake['handles'][number], { kind: 'AMOUNT' }> => h.kind === 'AMOUNT' && h.unit !== undefined);
    const recipientHandles = intake.handles.filter((h) => h.kind === 'CONTACT' || h.kind === 'ADDRESS' || h.kind === 'ENS');
    if (amtHandles.length >= 2 && recipientHandles.length === 1 && /(?:send|pay|transfer|tip|wire|drop|forward|give|pass)/i.test(intake.text)) {
      const addrHandle = recipientHandles[0]!;
      if ((addrHandle as any).missing_0x_prefix) return null;
      const unit = amtHandles[0]!.unit?.toUpperCase();
      const isErc20 = unit && unit !== 'ETH' && unit !== 'WEI' && unit !== 'GWEI';
      return {
        version: 'I2.v2',
        mode: 'CLARIFY',
        action: isErc20 ? 'TRANSFER_ERC20' : 'TRANSFER_NATIVE',
        slots: {
          recipient: { kind: 'handle', value: addrHandle.id },
          amount: { kind: 'handle', value: amtHandles[0]!.id },
          asset: unit ? { kind: 'symbol', value: unit } : { kind: 'symbol', value: 'ETH' },
          chain: null,
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
          batch: null,
        },
        ambiguity_flags: ['AMBIGUOUS_DUAL_AMOUNT'],
        clarification_question: 'Multiple amounts were specified. Please select which amount to send, or the sum of all amounts.',
      };
    }
    return null;
  }
  const amtHandleId = match[1]!;
  const addrHandleId = match[2]!;
  const amtHandle = intake.handles.find((h) => h.id === amtHandleId);
  const addrHandle = intake.handles.find((h) => h.id === addrHandleId);
  if (!amtHandle || amtHandle.kind !== 'AMOUNT' || !addrHandle) return null;
  if (amtHandle.suggested_units || (addrHandle as any).missing_0x_prefix) return null;

  const unit = amtHandle.unit?.toUpperCase();
  const isErc20 = unit && unit !== 'ETH' && unit !== 'WEI' && unit !== 'GWEI';
  return {
    version: 'I2.v2',
    mode: 'EXECUTE',
    action: isErc20 ? 'TRANSFER_ERC20' : 'TRANSFER_NATIVE',
    slots: {
      recipient: { kind: 'handle', value: addrHandleId },
      amount: { kind: 'handle', value: amtHandleId },
      asset: unit ? { kind: 'symbol', value: unit } : { kind: 'symbol', value: 'ETH' },
      chain: null,
      spender: null,
      limit: null,
      expiry: null,
      subject: null,
      batch: null,
    },
    ambiguity_flags: [],
    clarification_question: null,
  };
}

export class IntentCompiler {
  private readonly client?: HardenedLLMClient;
  private readonly handleTable: HandleTable;
  private readonly configuredChain: string;
  private readonly enableScratchpad: boolean;
  private readonly stripScratchpad: boolean;
  private readonly profile?: ModelProfile;
  private readonly systemPrompt: string;

  constructor(client: HardenedLLMClient | undefined, handleTable: HandleTable, options: IntentCompilerOptions = {}) {
    this.client = client;
    this.handleTable = handleTable;
    this.profile = options.profile ? (typeof options.profile === 'string' ? loadModelProfile(options.profile) : options.profile) : undefined;
    this.configuredChain = options.configuredChain ?? 'sepolia';

    const scratchpadSetting = this.profile !== undefined ? this.profile.scratchpad : true;
    this.enableScratchpad = options.enableScratchpad ?? scratchpadSetting;
    this.stripScratchpad = options.stripScratchpad ?? true;

    this.systemPrompt = options.systemPrompt ?? loadPrompt('planner', this.profile);
  }

  public async compileIntent(intake: SanitizedIntake, options?: IntentCompilerOptions): Promise<IntentIR> {
    const chain = options?.configuredChain ?? this.configuredChain;
    const stripScratch = options?.stripScratchpad ?? this.stripScratchpad;
    const enableScratch = options?.enableScratchpad ?? this.enableScratchpad;
    const prompt = options?.systemPrompt ?? this.systemPrompt;

    if (intake.blocked) {
      throw new Error(`BLOCKED_SECRET: intake blocked due to ${intake.blocked.kind} detection (§4.2, §5.2)`);
    }

    if (intake.pending_questions && intake.pending_questions.length > 0) {
      const pendingIR: IntentIR = {
        version: 'I2.v2',
        _slot_verification: 'Pending user clarification on hex32 string',
        mode: 'CLARIFY',
        action: 'NONE',
        slots: {
          recipient: null,
          amount: null,
          asset: null,
          chain,
          spender: null,
          limit: null,
          expiry: null,
          subject: null,
        },
        ambiguity_flags: ['PENDING_QUESTION'],
        clarification_question: 'A 32-byte hexadecimal string was detected. Please confirm if this is a transaction hash before proceeding.',
      };
      if (stripScratch) delete pendingIR._slot_verification;
      return pendingIR;
    }

    // Prior history excludes the current turn so the current turn is not duplicated in prompt.
    // B4: the first turn of THIS request stays pinned so its instruction is never lost; other turns slide. An older
    // request's first turn is not pinned: it must not bleed into a new payment.
    const rawHistory = this.handleTable.getPlannerHistory().filter((h) => h.turn < intake.turn);
    const requestTurns = rawHistory.filter((h) => h.request_id === intake.request_id).map((h) => h.turn);
    const firstTurn = requestTurns.length > 0 ? Math.min(...requestTurns) : null;
    const isPinned = (h: PlannerHistoryEntry) => h.request_id === intake.request_id && h.turn === firstTurn;
    let pinnedFirstTurn = rawHistory.filter(isPinned);

    // Window the rest to the most recent turns (last 2 turns before current)
    const windowStartTurn = Math.max(0, intake.turn - 2);
    const windowedRemaining = rawHistory.filter((h) => !isPinned(h) && h.turn >= windowStartTurn);

    const entryTokenLen = (h: PlannerHistoryEntry) => {
      const len =
        h.kind === 'USER_TEXT'
          ? h.text.length
          : h.kind === 'PLANNER_INTENT'
          ? JSON.stringify(h.intent).length
          : (h.user_reply?.length ?? 0) + 60;
      return Math.ceil(len / 4);
    };

    let estTokens = [...pinnedFirstTurn, ...windowedRemaining].reduce((acc, h) => acc + entryTokenLen(h), 0);

    // Prune oldest intermediate entries (never the pinned first turn's user text)
    while (windowedRemaining.length > 0 && estTokens > 1000) {
      const dropped = windowedRemaining.shift()!;
      estTokens -= entryTokenLen(dropped);
    }

    // Still over budget: of the pinned turn, only the user's own words are essential.
    if (estTokens > 1000) pinnedFirstTurn = pinnedFirstTurn.filter((h) => h.kind === 'USER_TEXT');

    const priorHistory = [...pinnedFirstTurn, ...windowedRemaining];
    const plannerView = this.handleTable.ingestIntake(intake);

    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
    ];

    // llama-server chat templates expect strict user/assistant alternation: adjacent turns of one role are merged.
    const push = (role: LLMMessage['role'], content: string) => {
      const last = messages[messages.length - 1];
      if (last && last.role === role && role !== 'system') last.content += `\n${content}`;
      else messages.push({ role, content });
    };

    for (const h of priorHistory) {
      if (h.kind === 'USER_TEXT') {
        push('user', `Turn ${h.turn}: ${h.text}`);
      } else if (h.kind === 'PLANNER_INTENT') {
        push('assistant', JSON.stringify(h.intent));
      } else if (h.kind === 'CLARIFICATION_EVENT') {
        push('assistant', `CLARIFY(slot=${h.clarify_slot}, reason=${h.reason_code})`);
        if (h.user_reply) {
          push('user', h.user_reply);
        }
      }
    }

    const userPrompt = [
      `Turn ${intake.turn}:`,
      `Configured Chain: ${chain}`,
      `Available Handles in Context:`,
      JSON.stringify(plannerView.handles, null, 2),
      ``,
      `User Text:`,
      `"${intake.text}"`,
      enableScratch
        ? `Reminder: verify slots in <=200 chars in _slot_verification first.`
        : `Reminder: provide direct slots.`,
    ].join('\n');

    push('user', userPrompt);

    let resp;
    try {
      if (!this.client) {
        throw new Error('LLM client required to compile intent');
      }

      resp = await this.client.complete<IntentIR>({
        messages,
        schema: IntentIRSchema,
        // Decoding is constrained by IntentIRGrammar (every slot a bounded pattern, every key present), not by a
        // grammar generated from IntentIRSchema, whose slot rules are superRefine checks the grammar cannot carry.
        grammar: INTENT_GRAMMAR,
        schemaName: 'IntentIR',
        channel: 'AI1_PLANNER',
        // Contact labels are the user's private data: a remote provider sees <NAME_n> instead.
        sensitiveTerms: intake.handles.flatMap((h) => (h.kind === 'CONTACT' ? [h.display_label] : [])),
      });
    } catch {
      const direct = deterministicTransferPlan(intake);
      if (direct) {
        this.handleTable.recordPlannerIntent(direct);
        return direct;
      }
      const fallback: IntentIR = {
        version: 'I2.v2',
        mode: 'CLARIFY',
        action: 'NONE',
        slots: {},
        ambiguity_flags: ['LLM_FAILURE'],
        clarification_question: 'LLM planner encountered an error. Please clarify your request.',
      };
      this.handleTable.recordPlannerIntent(fallback);
      return fallback;
    }

    const result: IntentIR = { ...resp.data };
    this.handleTable.recordPlannerIntent(result);

    if (stripScratch) {
      delete result._slot_verification;
    }

    return result;
  }

  public compile = this.compileIntent;
}
