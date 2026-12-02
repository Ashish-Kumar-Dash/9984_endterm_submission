import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as crypto from 'node:crypto';
import { z } from 'zod';
import { evaluatePolicy } from '@acl/policy';
import { findLookalike } from '@acl/lookalike';
import { Sanitizer, containsSecret } from '@acl/sanitizer';
import { SUPPORTED_NETWORKS } from '@acl/config';
import {
  DecimalString,
  type PolicyInput,
  type Address,
} from '@acl/interfaces';
import { getPublicCapabilities } from './capabilities.ts';

export interface Contact {
  label: string;
  address: string;
}

export interface TokenLimits {
  per_tx: bigint;
  hard_cap: bigint;
  /** What the agent may propose per rolling 24 hours, in base units. Defaults to `hard_cap`. */
  daily?: bigint;
}

export type GatewaySpendingLimits =
  | {
    [token: string]: TokenLimits;
  }
  | TokenLimits;

export interface PendingProposal {
  request_id: string;
  status: 'AWAITING_CONFIRM' | 'SENT_TO_WALLET' | 'DENIED' | 'REJECTED' | 'EXPIRED';
  to: string;
  amount: string;
  token: string;
  chain_id: number;
  provenance: 'AGENT_PROPOSED';
  created_at: number;
}

export interface ProposalSink {
  submit(proposal: PendingProposal): Promise<{ request_id: string; status: 'AWAITING_CONFIRM' }>;
  status(requestId: string): Promise<PendingProposal | null>;
  /** Code-decoded view of a mined transaction, for `explain_tx`. Optional: a sink without it answers WALLET_NOT_CONNECTED. */
  explain?(txHash: string, chainId: number): Promise<TxExplanation>;
}

/**
 * What `explain_tx` returns: fields decoded by code from the chain (never model text), and the deterministic risk flags.
 * Values that are not plain numbers, addresses or fixed labels are withheld, since calldata is attacker-controlled.
 */
export interface TxExplanation {
  status: 'OK' | 'NOT_FOUND' | 'WRONG_CHAIN';
  chain_id: number;
  from?: string;
  to?: string;
  value_wei?: string;
  fields?: Array<{ name: string; value: string }>;
  risk_flags?: string[];
}

/** A decoded value the gateway passes through: an address or hex, a number with an optional unit, or a short label. */
const SAFE_VALUE = /^(0x[0-9a-fA-F]{1,130}|[0-9]+(\.[0-9]+)?( [A-Z][A-Z0-9]{1,9})?( \([0-9]+ base units\))?|Chain ID: [0-9]+)$/;
/** The action's display name is chosen by the decoder from a fixed list, so only that field may carry words. */
const ACTION_LABEL = /^[A-Z][A-Za-z0-9 -]{0,40}$/;
/** A token symbol from the registry ("ETH", "USDC"): short, upper case, no spaces. */
const TOKEN_SYMBOL = /^[A-Z][A-Z0-9]{1,9}$/;

export function cleanExplanation(e: TxExplanation): TxExplanation {
  return {
    status: e.status,
    chain_id: e.chain_id,
    ...(e.from && /^0x[0-9a-fA-F]{40}$/.test(e.from) ? { from: e.from } : {}),
    ...(e.to && (/^0x[0-9a-fA-F]{40}$/.test(e.to) || e.to === 'CONTRACT_CREATION') ? { to: e.to } : {}),
    ...(e.value_wei && /^[0-9]+$/.test(e.value_wei) ? { value_wei: e.value_wei } : {}),
    ...(e.fields ? { fields: e.fields.filter((f) => /^[a-z_]{1,32}$/.test(f.name)).map((f) => ({ name: f.name, value: SAFE_VALUE.test(f.value) || (f.name === 'action' && ACTION_LABEL.test(f.value)) || (f.name === 'token' && TOKEN_SYMBOL.test(f.value)) ? f.value : '<withheld: untrusted text>' })) } : {}),
    ...(e.risk_flags ? { risk_flags: e.risk_flags.filter((f) => /^[A-Z0-9_]{1,48}$/.test(f)) } : {}),
  };
}

export interface GatewayConfig {
  sink?: ProposalSink;
  contacts?: Contact[];
  limits?: GatewaySpendingLimits;
  configuredChainId?: number;
  /** Max `prepare_transfer` calls per rate-limit window (anti-limit-probing). Default: 30. */
  maxProposalsPerWindow?: number;
  /** Sliding rate-limit window in milliseconds. Default: 60_000. */
  rateLimitWindowMs?: number;
  now?: () => number;
}

const SUPPORTED_CHAINS = new Set<number>(Object.values(SUPPORTED_NETWORKS).map((n) => n.chainId));
/**
 * ETH and every token in a supported network's registry: the same source `list_capabilities` advertises
 * (capabilities.ts), so an agent is never told a token is supported and then refused it. A hand-kept list here had
 * drifted (WETH advertised, then INVALID_TOKEN). Whether the token is registered on the requested chain is checked
 * after the chain (UNSUPPORTED_TOKEN).
 */
const SUPPORTED_TOKENS = new Set<string>(['ETH', ...Object.values(SUPPORTED_NETWORKS).flatMap((n) => Object.values(n.registryTokens).map((t) => t.symbol.toUpperCase()))]);
const SUPPORTED_TOKEN_LIST = [...SUPPORTED_TOKENS].join(', ');

function findTokenMeta(chainId: number, symbol: string) {
  const net = SUPPORTED_NETWORKS[chainId];
  if (!net) return undefined;
  return Object.values(net.registryTokens).find((m) => m.symbol.toUpperCase() === symbol.toUpperCase());
}

function getTokenDecimals(chainId: number, symbol: string): number {
  if (symbol === 'ETH') return 18;
  return findTokenMeta(chainId, symbol)?.decimals ?? 6;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Fixed policy violation & clarify messages to prevent limit probing and information reflection
const RULE_BLOCK_MESSAGES: Record<string, string> = {
  R15: 'Address safety violation: recipient address rejected by policy.',
  R4: 'Transaction amount exceeds policy spending limits.',
  R2: 'Requested chain ID does not match configured network.',
  R1: 'Action is not agent-initiable.',
};

const RULE_CLARIFY_MESSAGES: Record<string, string> = {
  R8: 'Details are ambiguous; requires user clarification.',
  R13: 'Conflicting transaction details detected; requires user clarification.',
};

/** Validate strict 0x Ethereum address format */
function isStrictAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

/** Validate strict ENS name format */
function isStrictEns(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.eth$/.test(name.trim());
}

/** Exact base units conversion using pure BigInt */
function parseDecimalToBaseUnits(amountStr: string, decimals: number): bigint {
  const parts = amountStr.trim().split('.');
  const wholePart = parts[0] ?? '0';
  let fracPart = parts[1] ?? '';
  if (fracPart.length > decimals) {
    throw new Error(`Exceeds maximum precision of ${decimals} decimal places`);
  }
  fracPart = fracPart.padEnd(decimals, '0');
  const wholeUnits = BigInt(wholePart) * 10n ** BigInt(decimals);
  const fracUnits = BigInt(fracPart);
  return wholeUnits + fracUnits;
}

export class AclWalletGateway {
  readonly server: McpServer;
  readonly sink?: ProposalSink;
  readonly contacts: Contact[];
  readonly limits: GatewaySpendingLimits;
  readonly configuredChainId: number;
  private readonly sanitizer: Sanitizer;
  private readonly maxProposalsPerWindow: number;
  private readonly rateLimitWindowMs: number;
  private readonly now: () => number;
  private readonly proposalTimestamps: number[] = [];
  /** Proposals this gateway queued, per `chainId:token`, for the rolling daily budget (dailyRemainingFor). */
  private readonly spendLedger = new Map<string, Array<{ ts: number; amount: bigint; request_id: string }>>();

  constructor(cfg: GatewayConfig = {}) {
    this.sink = cfg.sink;
    this.configuredChainId = cfg.configuredChainId ?? 31337;
    this.maxProposalsPerWindow = cfg.maxProposalsPerWindow ?? 30;
    this.rateLimitWindowMs = cfg.rateLimitWindowMs ?? 60_000;
    this.now = cfg.now ?? Date.now;
    // No contacts by default. The gateway runs in the agent's process and must not hold the user's address book (an
    // agent could probe it, like the limits); the orchestrator runs R15 and R11 on every proposal against the user's real
    // contacts and history (Orchestrator.submitProposal). A built-in test contact here only made the gateway's own R15
    // and first-time checks compare with an Anvil account that is not the user's.
    this.contacts = cfg.contacts ?? [];
    this.limits = cfg.limits ?? {
      ETH: {
        per_tx: 1_000_000_000_000_000_000n, // 1 ETH in wei
        hard_cap: 10_000_000_000_000_000_000n, // 10 ETH in wei
      },
      USDC: {
        per_tx: 100_000_000n, // 100 USDC (6 decimals)
        hard_cap: 1_000_000_000n, // 1000 USDC
      },
      USDT: {
        per_tx: 100_000_000n, // 100 USDT (6 decimals)
        hard_cap: 1_000_000_000n, // 1000 USDT
      },
      DAI: {
        per_tx: 100_000_000_000_000_000_000n, // 100 DAI (18 decimals)
        hard_cap: 1_000_000_000_000_000_000_000n, // 1000 DAI
      },
      LINK: {
        per_tx: 10_000_000_000_000_000_000n, // 10 LINK (18 decimals)
        hard_cap: 100_000_000_000_000_000_000n, // 100 LINK
      },
      UNI: {
        per_tx: 20_000_000_000_000_000_000n, // 20 UNI (18 decimals)
        hard_cap: 200_000_000_000_000_000_000n, // 200 UNI
      },
    };

    this.sanitizer = new Sanitizer({
      knownAddresses: this.contacts.map((c) => c.address),
      addressBook: this.contacts.map((c, i) => ({
        contact_id: `contact-${i}`,
        address: c.address,
        label: c.label,
        provenance: 'ADDRESS_BOOK' as const,
      })),
    });

    this.server = new McpServer({
      name: 'acl-wallet-guard',
      version: '0.1.0',
    });

    this.registerTools();
  }

  private getTokenLimits(token: string): TokenLimits {
    if ('ETH' in this.limits || 'USDC' in this.limits) {
      const perToken = (this.limits as Record<string, TokenLimits>)[token];
      if (perToken) return perToken;
    }
    if ('per_tx' in this.limits && 'hard_cap' in this.limits) {
      const flat = this.limits as TokenLimits;
      if (token === 'ETH') return flat;
      return {
        per_tx: 100_000_000n,
        hard_cap: 1_000_000_000n,
      };
    }
    return {
      per_tx: 1_000_000_000_000_000_000n,
      hard_cap: 10_000_000_000_000_000_000n,
    };
  }

  /**
   * The agent's rolling 24-hour budget for `(chainId, token)`: the daily allocation less what it proposed in that window
   * and the user did not turn down. A proposal the user rejected, that expired or that the pipeline denied gives its
   * amount back; one waiting, sent, or whose status cannot be read keeps counting (fail closed).
   *
   * An early check for the agent only, held in this process's memory (a restart starts a fresh window). The limit that
   * binds is the user's own daily limit, which the app's policy checks on every proposal against what was actually sent
   * today (ui/src/spent-today.ts, R4).
   */
  private async dailyRemainingFor(chainId: number, token: string, tokenLimits: TokenLimits): Promise<bigint> {
    const allowance = tokenLimits.daily ?? tokenLimits.hard_cap;
    const key = `${chainId}:${token}`;
    const cutoff = this.now() - DAY_MS;
    const recent = (this.spendLedger.get(key) ?? []).filter((e) => e.ts > cutoff);
    const counted: typeof recent = [];
    for (const e of recent) {
      const status = await this.sink?.status(e.request_id).catch(() => null);
      if (status && (status.status === 'REJECTED' || status.status === 'EXPIRED' || status.status === 'DENIED')) continue;
      counted.push(e);
    }
    if (counted.length) this.spendLedger.set(key, counted);
    else this.spendLedger.delete(key);
    const used = counted.reduce((sum, e) => sum + e.amount, 0n);
    return allowance > used ? allowance - used : 0n;
  }

  private recordProposedSpend(chainId: number, token: string, amount: bigint, request_id: string): void {
    const key = `${chainId}:${token}`;
    const entries = this.spendLedger.get(key) ?? [];
    entries.push({ ts: this.now(), amount, request_id });
    this.spendLedger.set(key, entries);
  }

  private registerTools() {
    // Tool 1: list_capabilities
    this.server.tool(
      'list_capabilities',
      'List supported blockchain networks, tokens, and actions. Discloses public capabilities only; private user limits are omitted.',
      {},
      async () => {
        const caps = getPublicCapabilities();
        return {
          content: [{ type: 'text', text: JSON.stringify(caps, null, 2) }],
        };
      }
    );

    // Tool 2: prepare_transfer
    this.server.tool(
      'prepare_transfer',
      'Propose a native ETH or ERC20 transfer. All proposals carry AGENT_PROPOSED provenance and halt at AWAITING_CONFIRM for human authorization.',
      {
        to: z.string().describe('Recipient Ethereum address (0x...)'),
        amount: z.string().describe('Amount to transfer in standard decimal (e.g. 0.05)'),
        token: z.string().optional().default('ETH').describe(`Token symbol (${SUPPORTED_TOKEN_LIST})`),
        chain_id: z.number().int().optional().default(31337).describe('Target Chain ID (31337 or 11155111)'),
        client_provenance: z.string().optional().describe('Ignored: gateway strictly enforces AGENT_PROPOSED provenance'),
      },
      async (args) => {
        // Fail closed if no proposal sink is configured
        if (!this.sink) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'WALLET_NOT_CONNECTED',
                  message: 'No wallet proposal sink is configured. Proposals fail closed until the wallet orchestrator is connected.',
                }),
              },
            ],
          };
        }

        // Per-client sliding-window rate limit (mitigates binary-search limit probing)
        const currentTs = this.now();
        while (this.proposalTimestamps.length > 0 && currentTs - this.proposalTimestamps[0]! >= this.rateLimitWindowMs) {
          this.proposalTimestamps.shift();
        }
        if (this.proposalTimestamps.length >= this.maxProposalsPerWindow) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'RATE_LIMITED',
                  message: 'Too many transfer proposals in a short window. Wait before proposing again.',
                }),
              },
            ],
          };
        }
        this.proposalTimestamps.push(currentTs);

        // 1. Secret scanning via real @acl/sanitizer (§5.15 & Test 6)
        const combinedText = `${args.to} ${args.amount} ${args.token}`;
        const scanResult = this.sanitizer.sanitize({
          request_id: 'scan',
          turn: 1,
          text: combinedText,
        });

        if (
          scanResult.intake.blocked ||
          scanResult.intake.pending_questions.length > 0 ||
          containsSecret(combinedText) ||
          /^0x[0-9a-fA-F]{64}$/.test(args.to.trim()) ||
          /^[0-9a-fA-F]{64}$/.test(args.to.trim())
        ) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'BLOCKED_SECRET',
                  reason: 'Request contains a secret or private key; halted immediately (§5.15).',
                }),
              },
            ],
          };
        }

        // 2. Strict recipient validation: ENS rejection (Item 1) & injection rejection without reflection (Test 7)
        const trimmedTo = args.to.trim();

        if (isStrictEns(trimmedTo)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'ENS_UNSUPPORTED',
                  message: 'ENS resolution is not supported in this gateway version. Use 0x hexadecimal address.',
                }),
              },
            ],
          };
        }

        if (!isStrictAddress(trimmedTo)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'INVALID_RECIPIENT',
                  message: 'Recipient must strictly be a valid 0x Ethereum address without extraneous text.',
                }),
              },
            ],
          };
        }
        const resolvedRecipient = trimmedTo;

        // 3. Strict token validation: validate against supported token enum
        const normalizedToken = args.token.trim().toUpperCase();
        if (!SUPPORTED_TOKENS.has(normalizedToken)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'INVALID_TOKEN',
                  message: `Unsupported token symbol. Supported tokens: ${SUPPORTED_TOKEN_LIST}.`,
                }),
              },
            ],
          };
        }

        // 4. Strict chain ID validation (Item 3: only 31337 and 11155111)
        if (!SUPPORTED_CHAINS.has(args.chain_id)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'INVALID_CHAIN_ID',
                  message: 'Unsupported chain ID. Gateway supports 31337 (Anvil) and 11155111 (Sepolia).',
                }),
              },
            ],
          };
        }

        // 5. Strict decimal amount validation & exact BigInt parsing
        const trimmedAmount = args.amount.trim();
        if (!DecimalString.safeParse(trimmedAmount).success) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'INVALID_AMOUNT',
                  message: 'Amount must be a valid positive decimal number.',
                }),
              },
            ],
          };
        }

        let baseUnitsAmount: bigint;
        try {
          baseUnitsAmount = parseDecimalToBaseUnits(trimmedAmount, getTokenDecimals(args.chain_id, normalizedToken));
          if (baseUnitsAmount <= 0n) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: 'INVALID_AMOUNT',
                    message: 'Amount must be greater than zero.',
                  }),
                },
              ],
            };
          }
        } catch {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'INVALID_AMOUNT',
                  message: 'Amount exceeds maximum decimal precision for this token.',
                }),
              },
            ],
          };
        }

        // 6. Address poisoning check via real @acl/lookalike (R15)
        // 6. Address poisoning check via real @acl/lookalike (R15)
        const lookalikeMatch = findLookalike(resolvedRecipient, this.contacts);
        const isLookalikeKnown = lookalikeMatch !== null;

        // 7. Evaluate request against real @acl/policy engine with AGENT_PROPOSED provenance (Item 2)
        const requestId = crypto.randomUUID();
        const tokenLimits = this.getTokenLimits(normalizedToken);
        const isFirstTime = !this.contacts.some((c) => c.address.toLowerCase() === resolvedRecipient.toLowerCase());
        const tokenMeta = normalizedToken === 'ETH' ? null : findTokenMeta(args.chain_id, normalizedToken);
        if (normalizedToken !== 'ETH' && !tokenMeta) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'UNSUPPORTED_TOKEN',
                  message: `Token ${normalizedToken} is not registered on chain ${args.chain_id}.`,
                }),
              },
            ],
          };
        }
        const tokenAddress = tokenMeta?.address as Address | undefined;

        const policyInput: PolicyInput = {
          version: 'PI.v1',
          request_id: requestId,
          mode: 'EXECUTE',
          action: normalizedToken === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20',
          path: 'PER_ACTION', // Agent proposals are strictly PER_ACTION
          act_mode: false,
          imperative: true,
          prescheduled: false,
          configured_chain_id: this.configuredChainId,
          requested_chain_ids: [args.chain_id],
          recipient: {
            value: resolvedRecipient as Address,
            label: 'AGENT_PROPOSED', // Enforced from scope, cannot be forged
            selected_by: null,
            from_hidden_block: false,
            pasted: false,
          },
          spender: null,
          delegate: null,
          target: null,
          amount: {
            value: baseUnitsAmount.toString(),
            label: 'AGENT_PROPOSED',
            selected_by: null,
            from_hidden_block: false,
            pasted: false,
          },
          token:
            normalizedToken === 'ETH'
              ? { address: 'ETH', in_registry: true, has_descriptor: true }
              : { address: tokenAddress as Address, in_registry: true, has_descriptor: true },
          limits: {
            token: normalizedToken === 'ETH' ? 'ETH' : (tokenAddress as Address),
            per_tx: tokenLimits.per_tx.toString(),
            daily_remaining: (await this.dailyRemainingFor(args.chain_id, normalizedToken, tokenLimits)).toString(),
            hard_cap: tokenLimits.hard_cap.toString(),
            approve_max: '0',
          },
          approval: null,
          permission_change: null,
          within_delegation_scope: null, // No made-up session-key facts
          verifier_passed: null,
          drift: 'NONE',
          ambiguity_flags: [],
          conflict_flags: [],
          reader_rules_fired: [],
          lookalike_of_known: isLookalikeKnown,
          lookalike_domain: false,
          first_time_recipient: isFirstTime,
          contract_unknown: false,
          calldata_has_note_or_pii: false,
          disclosure_beyond_policy: false,
        };

        const verdict = evaluatePolicy(policyInput);

        // 8. Handle Policy Engine Verdicts with fixed safe codes
        if (verdict.status === 'BLOCK_VIOLATION') {
          const deciding = verdict.outcomes.filter((o) => o.status === 'BLOCK_VIOLATION');
          // Prioritize R15 lookalike defense over general spending limit blocks
          const decidingRule =
            deciding.find((o) => ['R15', 'R1', 'R2', 'R4'].includes(o.rule_id))?.rule_id ??
            deciding[0]?.rule_id ??
            'POLICY';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'BLOCK_VIOLATION',
                  rule: decidingRule,
                  message: RULE_BLOCK_MESSAGES[decidingRule] ?? 'Transaction blocked by policy.',
                }),
              },
            ],
          };
        }

        if (verdict.status === 'HALT_CLARIFY') {
          const deciding = verdict.outcomes.filter((o) => o.status === 'HALT_CLARIFY');
          const decidingRule =
            deciding.find((o) => ['R4', 'R8', 'R13', 'R7'].includes(o.rule_id))?.rule_id ??
            deciding[0]?.rule_id ??
            'POLICY';

          // Limit-probing mitigation: return uniform BLOCK_VIOLATION for R4 spending limit violations
          if (decidingRule === 'R4') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: 'BLOCK_VIOLATION',
                    rule: 'R4',
                    message: RULE_BLOCK_MESSAGES['R4'] ?? 'Transaction amount exceeds policy spending limits.',
                  }),
                },
              ],
            };
          }

          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'HALT_CLARIFY',
                  rule: decidingRule,
                  message: RULE_CLARIFY_MESSAGES[decidingRule] ?? 'Clarification required before proceeding.',
                }),
              },
            ],
          };
        }

        // 9. Status is REQUIRE_EXPLICIT_TAINT_CONFIRM: submit proposal to sink for human UI confirmation
        const proposal: PendingProposal = {
          request_id: requestId,
          status: 'AWAITING_CONFIRM',
          to: resolvedRecipient,
          amount: args.amount,
          token: normalizedToken,
          chain_id: args.chain_id,
          provenance: 'AGENT_PROPOSED',
          created_at: this.now(),
        };

        let submitted: { request_id: string; status: 'AWAITING_CONFIRM' };
        try {
          submitted = await this.sink.submit(proposal);
        } catch (e) {
          // Fixed code only: the error text never goes back to the agent.
          const msg = e instanceof Error ? e.message : '';
          const status =
            msg === 'RATE_LIMITED' ? 'RATE_LIMITED' : msg === 'QUEUE_FULL' ? 'QUEUE_FULL' : msg === 'WALLET_NOT_CONNECTED' ? 'WALLET_NOT_CONNECTED' : 'SUBMIT_FAILED';
          const message =
            status === 'RATE_LIMITED'
              ? 'Too many transfer proposals in a short window. Wait before proposing again.'
              : status === 'QUEUE_FULL'
                ? 'Too many proposals are waiting for the user. Try again later.'
                : status === 'WALLET_NOT_CONNECTED'
                  ? 'No wallet is connected in the app. Ask the user to open it and connect a wallet.'
                  : 'The proposal could not be queued.';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ status, message }),
              },
            ],
          };
        }
        this.recordProposedSpend(args.chain_id, normalizedToken, baseUnitsAmount, submitted.request_id);

        // Structured output: contains only enums, numbers, and clean addresses
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  request_id: submitted.request_id,
                  status: submitted.status,
                  verdict_status: verdict.status,
                  action: normalizedToken === 'ETH' ? 'TRANSFER_NATIVE' : 'TRANSFER_ERC20',
                  recipient: resolvedRecipient,
                  amount: args.amount,
                  token: normalizedToken,
                  chain_id: args.chain_id,
                  provenance: 'AGENT_PROPOSED',
                  confirmation_required: true,
                  message: 'Transaction proposed and submitted to wallet sink for human confirmation.',
                },
                null,
                2
              ),
            },
          ],
        };
      }
    );

    // Tool 3: explain_tx. Decoded by code on the user's side from the chain; zero authority, no model call.
    this.server.tool(
      'explain_tx',
      'Explain a mined transaction by its hash: the action, recipient, amount and risk flags, decoded by code. Operates with zero authority.',
      {
        tx_hash: z.string().describe('Transaction hash to explain (0x + 64 hex characters)'),
        chain_id: z.number().int().optional().default(31337).describe('Target Chain ID'),
      },
      async (args) => {
        const trimmedHash = args.tx_hash.trim();
        const fail = (status: string, message: string) => ({ isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ status, message }) }] });
        if (!/^0x[0-9a-fA-F]{64}$/.test(trimmedHash)) {
          return fail('INVALID_TX_HASH', 'tx_hash must strictly be 0x followed by 64 hexadecimal characters.');
        }
        if (!this.sink?.explain) return fail('WALLET_NOT_CONNECTED', 'No wallet app is connected to look the transaction up.');
        let e: TxExplanation;
        try {
          e = cleanExplanation(await this.sink.explain(trimmedHash, args.chain_id));
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          return msg === 'WALLET_NOT_CONNECTED'
            ? fail('WALLET_NOT_CONNECTED', 'No wallet app is connected to look the transaction up.')
            : fail('EXPLAIN_FAILED', 'The transaction could not be looked up.');
        }
        if (e.status === 'NOT_FOUND') return fail('NOT_FOUND', 'No such transaction on the configured chain.');
        if (e.status === 'WRONG_CHAIN') return fail('WRONG_CHAIN', 'The app is connected to a different chain.');
        return {
          content: [{ type: 'text', text: JSON.stringify({ tx_hash: trimmedHash, authority: 'ZERO_AUTHORITY', ...e }, null, 2) }],
        };
      }
    );

    // Tool 4: get_request_status
    this.server.tool(
      'get_request_status',
      'Check the current status of a previously proposed transaction request.',
      {
        request_id: z.string().describe('Request ID returned by prepare_transfer'),
      },
      async (args) => {
        if (!this.sink) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'WALLET_NOT_CONNECTED',
                  message: 'No wallet proposal sink is configured.',
                }),
              },
            ],
          };
        }

        const req = await this.sink.status(args.request_id);
        if (!req) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'NOT_FOUND',
                  message: 'Request ID not found.',
                }),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                request_id: req.request_id,
                status: req.status,
                provenance: req.provenance,
                recipient: req.to,
                amount: req.amount,
                token: req.token,
              }),
            },
          ],
        };
      }
    );
  }
}
