#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { DevSession } from './session.ts';
import { c } from './style.ts';

const session = new DevSession();
const rl = createInterface({ input: process.stdin, output: process.stdout, historySize: 200, prompt: c.cyan('you> ') });
// One iterator for every line, so piped scripts (`node main.ts < cmds.txt`) work the same as typing.
const lines = rl[Symbol.asyncIterator]();
const interactive = Boolean(process.stdin.isTTY);

const print = (out: string[]) => {
  if (out.length) process.stdout.write(`${out.join('\n')}\n`);
};

let closed = false;
rl.on('close', () => (closed = true));

async function next(prompt: string): Promise<string | undefined> {
  // After piped input hits EOF the interface closes, but buffered lines are still queued in the iterator.
  if (!closed) {
    rl.setPrompt(prompt);
    rl.prompt();
  }
  const r = await lines.next();
  if (r.done) return undefined;
  if (!interactive) process.stdout.write(`${r.value}\n`); // echo, so piped transcripts read naturally
  return r.value;
}

/** Read lines until one is exactly "." (for /paste and /docpaste). */
async function readBlock(): Promise<string> {
  const block: string[] = [];
  print([c.dim('(multi-line: finish with a line containing only ".")')]);
  for (;;) {
    const l = await next(c.dim('... '));
    if (l === undefined || l === '.') return block.join('\n');
    block.push(l);
  }
}

print([c.bold('ACL dev TUI') + c.dim(' - /help for commands, /demo for samples, /quit to exit')]);

for (;;) {
  const line = await next(c.cyan('you> '));
  if (line === undefined) break;
  const cmd = line.trim().toLowerCase();
  if (cmd === '/quit' || cmd === '/exit' || cmd === '/q') break;
  try {
    if (cmd === '/paste') {
      const block = await readBlock();
      print(session.chat(block, block ? [{ text: block, pasted: true }] : undefined));
    }
    else if (cmd === '/docpaste') print(await session.pastedDoc(await readBlock()));
    else print(await session.handle(line));
  } catch (e) {
    print([c.red(`error: ${(e as Error).stack ?? e}`)]);
  }
  print(['']);
}
rl.close();
