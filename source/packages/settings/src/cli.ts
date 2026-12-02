/**
 * First-run settings in the terminal.
 *
 *   node packages/settings/src/cli.ts            run the step if no settings exist yet, else show them
 *   node packages/settings/src/cli.ts --reset    run the step again and overwrite the file
 *
 * File: $ACL_SETTINGS, else ~/.acl/settings.json. Network (for the token list): $CHAIN_ENV = anvil | sepolia.
 * Both may be set in the repository's .env (load-env.ts) or in the shell.
 */
import './load-env.ts';
import { createInterface } from 'node:readline';
import { ensureSettings, loadSettings, runFirstRun, saveSettings, summary, type Prompt } from './first-run.ts';
import { settingsPath, tokenChoices } from './tokens.ts';

/** Reads answers line by line, so piped input (a script, CI) works as well as a terminal. */
function terminalPrompt(): Prompt & { close(): void } {
  const rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY === true });
  const lines: string[] = [];
  const waiting: Array<{ resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  let closed = false;
  rl.on('line', (l) => (waiting.length ? waiting.shift()!.resolve(l) : lines.push(l)));
  rl.on('close', () => {
    closed = true;
    for (const w of waiting.splice(0)) w.reject(new Error('Input ended before the settings step finished; nothing was saved.'));
  });
  return {
    ask: (q) => {
      process.stdout.write(q);
      if (lines.length) return Promise.resolve(lines.shift()!);
      if (closed) return Promise.reject(new Error('Input ended before the settings step finished; nothing was saved.'));
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    say: (t) => console.log(t),
    close: () => rl.close(),
  };
}

async function main(): Promise<void> {
  const io = terminalPrompt();
  const path = settingsPath();
  const existing = loadSettings(path);
  try {
    if (process.argv.includes('--reset')) {
      saveSettings(path, await runFirstRun(io, tokenChoices()));
      console.log(`Saved to ${path}.`);
    } else if (existing) {
      console.log(summary(existing));
      console.log(`(from ${path}; use --reset to change)`);
    } else {
      await ensureSettings(path, io, tokenChoices());
    }
  } finally {
    io.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
