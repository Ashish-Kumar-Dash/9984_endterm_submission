import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADDR } from '@acl/interfaces';
import { ANVIL_CONFIG } from '@acl/config';
import { DEFAULT_TOR_PROXY, ensureSettings, loadSettings, runFirstRun, summary, toBaseUnits, tokenChoices, type Prompt, type TokenChoice } from '../src/index.ts';

const TOKENS: TokenChoice[] = [
  { token: 'ETH', symbol: 'ETH', decimals: 18, default_per_tx: '0.1', default_daily: '0.5', default_auto_sign: '0.01' },
  { token: ADDR.usdc, symbol: 'USDC', decimals: 6, default_per_tx: '100', default_daily: '500', default_auto_sign: '10' },
];

/** Answers the questions in order and records everything shown. */
function scripted(answers: string[]): Prompt & { shown: string[]; asked: string[] } {
  const queue = [...answers];
  const shown: string[] = [];
  const asked: string[] = [];
  return {
    shown, asked,
    ask: async (q) => {
      asked.push(q);
      if (queue.length === 0) throw new Error(`unexpected question: ${q}`);
      return queue.shift()!;
    },
    say: (t) => void shown.push(t),
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'acl-settings-'));
  dirs.push(d);
  return join(d, 'nested', 'settings.json');
};

describe('first-run step', () => {
  it('pressing Enter everywhere gives the safe defaults', async () => {
    const io = scripted(['', '', '', '', '', '', '']);
    const s = await runFirstRun(io, TOKENS);
    expect(s.permission).toBe('CONFIRM_ALL');
    expect(s.privacy).toEqual({ model: 'LOCAL_ONLY', broadcast: 'DIRECT', transcripts: 'OFF' });
    expect(s.limits).toEqual([
      { token: 'ETH', symbol: 'ETH', decimals: 18, per_tx: '100000000000000000', daily: '500000000000000000', hard_cap: '500000000000000000', approve_max: '100000000000000000' },
      { token: ADDR.usdc, symbol: 'USDC', decimals: 6, per_tx: '100000000', daily: '500000000', hard_cap: '500000000', approve_max: '100000000' },
    ]);
    expect(io.asked).toHaveLength(7);
  });

  it('confirm above a limit asks for the auto-sign amount per token', async () => {
    const io = scripted(['2', '1', '2', '0.05', '50', '200', '5', 'y', '', 'yes']);
    const s = await runFirstRun(io, TOKENS);
    expect(s.permission).toBe('CONFIRM_ABOVE_LIMIT');
    expect(s.limits.map((l) => [l.per_tx, l.daily, l.auto_sign_max])).toEqual([
      ['1000000000000000000', '2000000000000000000', '50000000000000000'],
      ['50000000', '200000000', '5000000'],
    ]);
    expect(s.privacy).toEqual({ model: 'LOCAL_ONLY', broadcast: 'TOR', transcripts: 'ON' });
    expect(s.tor_proxy).toBe(DEFAULT_TOR_PROXY);
  });

  it('warns that automatic signing needs a delegation and never covers pasted addresses', async () => {
    const io = scripted(['3', '', '', '', '', '', '']);
    expect((await runFirstRun(io, TOKENS)).permission).toBe('SESSION_AUTO');
    expect(io.shown.join('\n')).toMatch(/session delegation.*Pasted addresses/s);
  });

  it('asks again after an answer it cannot use', async () => {
    const io = scripted(['9', '1', '1e18', '-1', '0.1', '0.01', '0.5', '', '', 'maybe', 'n', '']);
    const s = await runFirstRun(io, TOKENS);
    expect(s.limits[0]?.per_tx).toBe('100000000000000000');
    // A daily limit below the per-transaction limit is refused, not silently raised.
    expect(s.limits[0]?.daily).toBe('500000000000000000');
    expect(io.shown.some((t) => /below/.test(t))).toBe(true);
  });

  it('gives up after three unusable answers rather than guessing', async () => {
    await expect(runFirstRun(scripted(['x', 'y', 'z']), TOKENS)).rejects.toThrow(/No valid answer/);
  });

  it('refuses an auto-sign amount above the per-transaction limit', async () => {
    const io = scripted(['2', '0.1', '0.5', '1', '0.1', '', '', '', '', '']);
    const s = await runFirstRun(io, TOKENS);
    expect(s.limits[0]?.auto_sign_max).toBe('100000000000000000');
    expect(io.shown.some((t) => /above 0\.1/.test(t))).toBe(true);
  });

  it('ends with a plain summary of what was chosen', async () => {
    const io = scripted(['', '', '', '', '', '', '']);
    const s = await runFirstRun(io, TOKENS);
    const text = summary(s);
    expect(text).toContain('Confirm every transaction');
    expect(text).toContain('0.1 ETH per transaction');
    expect(text).toContain('100 USDC per transaction');
    expect(text).toContain('this computer only');
    expect(io.shown.at(-1)).toBe(text);
  });

  it('never offers a remote model: the app has none, so the step does not ask', async () => {
    const io = scripted(['', '', '', '', '', '', '']);
    const s = await runFirstRun(io, TOKENS);
    expect(s.privacy.model).toBe('LOCAL_ONLY');
    expect(io.asked.some((q) => /model/i.test(q))).toBe(false);
    // A file written by the older step that asked still reads as local-only, which is what the app does.
    expect(summary({ ...s, privacy: { ...s.privacy, model: 'REMOTE_WITH_PREVIEW' } })).toContain('Model: this computer only (the file allows a remote provider, but the app has none).');
  });
});

describe('amount parsing', () => {
  it.each<[string, number, bigint | null]>([
    ['0.1', 18, 100000000000000000n],
    ['100', 6, 100000000n],
    ['1.1234567', 6, null],
    ['1e6', 6, null],
    ['-5', 6, null],
    ['', 6, null],
    ['0x10', 6, null],
  ])('%s with %d decimals', (text, decimals, expected) => {
    expect(toBaseUnits(text, decimals)).toBe(expected);
  });
});

describe('settings file', () => {
  it('runs the step once, then reads the file', async () => {
    const path = tmp();
    const first = await ensureSettings(path, scripted(['', '', '', '', '', '', '']), TOKENS);
    expect(loadSettings(path)).toEqual(first);
    // A second start asks nothing.
    expect(await ensureSettings(path, scripted([]), TOKENS)).toEqual(first);
  });

  it.skipIf(process.platform === 'win32')('is readable by the owner only', async () => {
    const path = tmp();
    await ensureSettings(path, scripted(['', '', '', '', '', '', '']), TOKENS);
    expect(statSync(path).mode & 0o077).toBe(0);
  });

  it('a file that does not validate is an error, not a silent reset to defaults', async () => {
    const path = tmp();
    await ensureSettings(path, scripted(['', '', '', '', '', '', '']), TOKENS);
    const edited = JSON.parse(readFileSync(path, 'utf8')) as { permission: string };
    writeFileSync(path, JSON.stringify({ ...edited, permission: 'AUTO_EVERYTHING' }));
    await expect(ensureSettings(path, scripted([]), TOKENS)).rejects.toThrow();
  });
});

describe('token choices', () => {
  it('lists ETH and every registry token of the network with its decimals', () => {
    const t = tokenChoices(ANVIL_CONFIG);
    expect(t.map((x) => [x.symbol, x.decimals])).toEqual([
      ['ETH', 18],
      ['USDC', 6],
      ['WETH', 18],
      ['USDT', 6],
      ['DAI', 18],
      ['LINK', 18],
      ['UNI', 18],
    ]);
    expect(t.every((x) => toBaseUnits(x.default_per_tx, x.decimals) !== null)).toBe(true);
  });
});
