/**
 * [3] Planner LLM — AI1 Intent Compiler (architecture_v2 §5.4).
 * Prompts are data: loaded dynamically via loadPrompt('planner', profile).
 */
import { IntentIRSchema, type IntentIR, type SanitizedIntake } from './types.ts';
import type { HandleTable } from './handleTable.ts';
import type { HardenedLLMClient, LLMMessage } from './llm.ts';
import { loadPrompt } from './prompts.ts';
import { type ModelProfile, loadModelProfile } from './profile.ts';

export const PLANNER_SYSTEM_PROMPT = loadPrompt('planner');

export interface IntentCompilerOptions {
  configuredChain?: string;
  enableScratchpad?: boolean;
  stripScratchpad?: boolean;
  profile?: ModelProfile | string;
  systemPrompt?: string;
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

    // Prior history excludes the current turn so the current turn is not duplicated in prompt
    const priorHistory = this.handleTable.getPlannerHistory().filter((h) => h.turn < intake.turn);
    const plannerView = this.handleTable.ingestIntake(intake);

    const messages: LLMMessage[] = [
      { role: 'system', content: prompt },
    ];

    for (const h of priorHistory) {
      if (h.kind === 'USER_TEXT') {
        messages.push({ role: 'user', content: `Turn ${h.turn}: ${h.text}` });
      } else if (h.kind === 'PLANNER_INTENT') {
        messages.push({ role: 'assistant', content: JSON.stringify(h.intent) });
      } else if (h.kind === 'CLARIFICATION_EVENT') {
        const replyStr = h.user_reply ? ` -> Answer: ${h.user_reply}` : '';
        messages.push({ role: 'assistant', content: `CLARIFY(slot=${h.clarify_slot}, reason=${h.reason_code})${replyStr}` });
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

    messages.push({ role: 'user', content: userPrompt });

    let resp;
    try {
      if (!this.client) {
        throw new Error('LLM client required to compile intent');
      }

      resp = await this.client.complete<IntentIR>({
        messages,
        schema: IntentIRSchema,
        schemaName: 'IntentIR',
        channel: 'AI1_PLANNER',
      });
    } catch {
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
