import { describe, it, expect, beforeEach } from 'vitest';
import { parseEther } from 'viem';
import {
  CreditPolicy,
  filterOutboundPrompt,
  resolveAliasedText,
  redactSensitiveText,
  createRedactingLogger,
} from '../src/index.ts';

describe('zkAPI Phase 3: Policy, Pre-Send Filter & Redacting Logger', () => {
  describe('1. CreditPolicy (Budgets & Allowlists Outside the Model)', () => {
    let policy: CreditPolicy;

    beforeEach(() => {
      policy = new CreditPolicy({
        sessionBudgetCapWei: parseEther('0.05'), // Max 0.05 ETH per session
        dailyBudgetCapWei: parseEther('0.2'),    // Max 0.2 ETH daily
        endpointAllowlist: ['openai.com', 'openrouter.ai', '127.0.0.1'],
      });
    });

    it('permits requests within session cap, daily cap, and on allowlist', () => {
      const check = policy.checkSessionRequest(parseEther('0.02'), 'https://api.openai.com/v1/chat/completions');
      expect(check.allowed).toBe(true);
    });

    it('rejects endpoints not on the allowlist', () => {
      const check = policy.checkSessionRequest(parseEther('0.01'), 'https://malicious-rpc.attacker.com/v1');
      expect(check.allowed).toBe(false);
      if (!check.allowed) {
        expect(check.code).toBe('ENDPOINT_NOT_ALLOWLISTED');
      }
    });

    it('rejects budget request exceeding per-session cap', () => {
      const check = policy.checkSessionRequest(parseEther('0.06'), 'https://openrouter.ai/api/v1');
      expect(check.allowed).toBe(false);
      if (!check.allowed) {
        expect(check.code).toBe('SESSION_CAP_EXCEEDED');
      }
    });

    it('tracks cumulative daily spend and rejects when daily cap is breached', () => {
      // 1. First session of 0.05 ETH
      expect(policy.checkSessionRequest(parseEther('0.05'), 'https://openrouter.ai/api/v1').allowed).toBe(true);
      policy.recordSpent(parseEther('0.05'));

      // 2. Second session of 0.05 ETH (cumulative 0.1)
      expect(policy.checkSessionRequest(parseEther('0.05'), 'https://openrouter.ai/api/v1').allowed).toBe(true);
      policy.recordSpent(parseEther('0.05'));

      // 3. Third session of 0.05 ETH (cumulative 0.15)
      expect(policy.checkSessionRequest(parseEther('0.05'), 'https://openrouter.ai/api/v1').allowed).toBe(true);
      policy.recordSpent(parseEther('0.05'));

      // 4. Fourth session of 0.05 ETH (cumulative 0.20 - hits daily limit)
      expect(policy.checkSessionRequest(parseEther('0.05'), 'https://openrouter.ai/api/v1').allowed).toBe(true);
      policy.recordSpent(parseEther('0.05'));

      // 5. Fifth session exceeding daily cap must be blocked
      const check = policy.checkSessionRequest(parseEther('0.01'), 'https://openrouter.ai/api/v1');
      expect(check.allowed).toBe(false);
      if (!check.allowed) {
        expect(check.code).toBe('DAILY_CAP_EXCEEDED');
      }
    });
  });

  describe('2. Pre-Send Prompt Filter & Aliasing', () => {
    const SEED_PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const TEST_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
    const TEST_ENS = 'vitalik.eth';

    it('strictly BLOCKS prompts containing seed phrases or private keys in any mode', () => {
      const prompt = `Here is my seed phrase: ${SEED_PHRASE}. Can you check my balance?`;

      const resAlias = filterOutboundPrompt(prompt, 'ALIAS');
      expect(resAlias.action).toBe('BLOCK');
      expect(resAlias.reason).toContain('PROMPT_CONTAINS_SECRET');

      const resBlock = filterOutboundPrompt(prompt, 'BLOCK');
      expect(resBlock.action).toBe('BLOCK');

      const resAsk = filterOutboundPrompt(prompt, 'ASK');
      expect(resAsk.action).toBe('BLOCK');
    });

    it('substitutes addresses, ENS, and amounts with stable aliases in ALIAS mode', () => {
      const prompt = `Please send 0.5 ETH to ${TEST_ADDR} or ${TEST_ENS}`;
      const res = filterOutboundPrompt(prompt, 'ALIAS');

      expect(res.action).toBe('ALLOW');
      expect(res.filteredPrompt).not.toContain(TEST_ADDR);
      expect(res.filteredPrompt).not.toContain(TEST_ENS);
      expect(res.filteredPrompt).toContain('<ADDR_1>');
      expect(res.filteredPrompt).toContain('<ENS_2>');
      expect(res.filteredPrompt).toContain('<AMOUNT_3>');

      // Verify local alias map contains exact real values
      expect(res.aliasMap['<ADDR_1>']).toBe(TEST_ADDR);
      expect(res.aliasMap['<ENS_2>']).toBe(TEST_ENS);
      expect(res.aliasMap['<AMOUNT_3>']).toBe('0.5 ETH');

      // Verify response reconstitution
      const modelResponse = 'I have prepared a transfer of <AMOUNT_3> to <ADDR_1>.';
      const resolved = resolveAliasedText(modelResponse, res.aliasMap);
      expect(resolved).toBe(`I have prepared a transfer of 0.5 ETH to ${TEST_ADDR}.`);
    });

    it('blocks sensitive entities when mode is set to BLOCK', () => {
      const prompt = `Pay 100 USDC to ${TEST_ADDR}`;
      const res = filterOutboundPrompt(prompt, 'BLOCK');

      expect(res.action).toBe('BLOCK');
      expect(res.reason).toContain('SENSITIVE_ENTITIES_BLOCKED');
    });

    it('requires confirmation when mode is set to ASK', () => {
      const prompt = `Send $50 to ${TEST_ENS}`;
      const res = filterOutboundPrompt(prompt, 'ASK');

      expect(res.action).toBe('REQUIRE_CONFIRM');
      expect(res.detectedEntities).toHaveLength(2);
    });

    it('allows clean prompts with no sensitive items unchanged', () => {
      const prompt = 'Explain how optimistic rollups verify state transitions';
      const res = filterOutboundPrompt(prompt, 'ALIAS');

      expect(res.action).toBe('ALLOW');
      expect(res.filteredPrompt).toBe(prompt);
      expect(res.detectedEntities).toHaveLength(0);
    });
  });

  describe('3. Redacting Logger (Secret & Key Sanitization)', () => {
    it('redacts ephemeral lease tokens from log output', () => {
      const text = 'Bearer zkapi_mock_lease_a1b2c3d4e5f678901234567890abcdef sent to upstream';
      const sanitized = redactSensitiveText(text);

      expect(sanitized).not.toContain('zkapi_mock_lease');
      expect(sanitized).toContain('Bearer [REDACTED_LEASE_KEY]');
    });

    it('redacts 64-hex private keys and note secrets', () => {
      const secret = '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
      const text = `Generating commitment for secret ${secret}`;
      const sanitized = redactSensitiveText(text);

      expect(sanitized).not.toContain(secret);
      expect(sanitized).toContain('[REDACTED_SECRET_KEY]');
    });

    it('guarantees redacting logger never emits secrets to sink', () => {
      const emitted: string[] = [];
      const logger = createRedactingLogger({
        info: (msg) => emitted.push(msg),
        error: (msg) => emitted.push(msg),
      });

      logger.info('Using key 0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff');
      logger.error('Failed authorization Bearer sk-secret-token-123456');

      expect(emitted[0]).toContain('[REDACTED_SECRET_KEY]');
      expect(emitted[0]).not.toContain('0x11112222');
      expect(emitted[1]).toContain('Bearer [REDACTED_LEASE_KEY]');
      expect(emitted[1]).not.toContain('sk-secret-token');
    });
  });
});

