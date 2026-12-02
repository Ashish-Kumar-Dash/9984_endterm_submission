import { emitKeypressEvents, createInterface } from 'node:readline';

const NO_COLOR = Boolean(process.env.NO_COLOR);
const fg = (r: number, g: number, b: number, s: string) => (NO_COLOR ? s : `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m`);
const wrap = (code: string, s: string) => (NO_COLOR ? s : `\x1b[${code}m${s}\x1b[0m`);

// Exact dark-emerald palette from packages/ui/app/styles.css
export const bold = (s: string) => wrap('1', s);
export const dim = (s: string) => fg(155, 161, 157, s);         // --ink-3 #9ba19d
export const ink = (s: string) => fg(236, 238, 237, s);         // --ink   #eceeed
export const green = (s: string) => fg(69, 192, 139, s);        // --ok / --accent #45c08b
export const yellow = (s: string) => fg(230, 162, 60, s);       // --warn  #e6a23c
export const red = (s: string) => fg(240, 112, 122, s);         // --bad   #f0707a
export const cyan = (s: string) => fg(69, 192, 139, s);         // --accent #45c08b
export const lineTone = (s: string) => fg(54, 57, 59, s);       // --line  #36393b
// Highlighted pill: --accent #45c08b background with inverted --on-accent #06261b bold text
export const bgAccent = (s: string) => (NO_COLOR ? s : `\x1b[1;48;2;69;192;139;38;2;6;38;27m${s}\x1b[0m`);

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

export function truncateAnsi(s: string, maxCols: number): string {
  if (maxCols <= 0) return '';
  if (stripAnsi(s).length <= maxCols) return s;
  const limit = Math.max(0, maxCols - 1);
  let out = '';
  let vis = 0;
  let i = 0;
  let hasAnsi = false;
  while (i < s.length) {
    if (s[i] === '\x1b' && s[i + 1] === '[') {
      const m = /^\x1b\[[0-9;]*[A-Za-z]/.exec(s.slice(i));
      if (m) {
        out += m[0];
        hasAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    if (vis >= limit) break;
    out += s[i];
    vis += 1;
    i += 1;
  }
  return out + (maxCols >= 1 ? '…' : '') + (hasAnsi && !NO_COLOR ? '\x1b[0m' : '');
}

export function padAnsi(s: string, width: number): string {
  const truncated = truncateAnsi(s, width);
  const len = stripAnsi(truncated).length;
  return len < width ? truncated + ' '.repeat(width - len) : truncated;
}

const PIXEL_LOGO = [
  '█ █ █▀▀ █ █▀▄▀█ █▀▄ ▄▀█ █   █',
  '█▀█ ██▄ █ █ ▀ █ █▄▀ █▀█ █▄▄ █▄▄',
];

export interface TuiContext {
  step?: number;
  totalSteps?: number;
  trail?: string[];
  subtitle?: string;
}

let tuiContext: TuiContext = {};

export function setStepContext(ctx: TuiContext): void {
  tuiContext = { ...ctx };
}

export interface SelectOption<T> {
  value: T;
  label: string;
  badge?: string;
  badgeTone?: 'ok' | 'warn' | 'dim';
  hint?: string;
  disabled?: boolean;
}

function getBoxWidth(): number {
  const cols = process.stdout.columns || 80;
  return Math.max(52, Math.min(76, cols - 4));
}

let inAltScreen = false;
let exitHookInstalled = false;

function enterAltScreen(): void {
  if (process.stdout.isTTY && !inAltScreen) {
    inAltScreen = true;
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.once('exit', () => leaveAltScreen());
    }
    process.stdout.write('\x1b[?1049h');
  }
}

function leaveAltScreen(): void {
  if (process.stdout.isTTY && inAltScreen) {
    inAltScreen = false;
    process.stdout.write('\x1b[?1049l');
  }
}

function clearViewport(): void {
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[3J\x1b[2J\x1b[H');
  }
}

function boxTop(w: number): string {
  return lineTone(`  ╭${'─'.repeat(w - 2)}╮`);
}

function boxSep(w: number): string {
  return lineTone(`  ├${'─'.repeat(w - 2)}┤`);
}

function boxBottom(w: number): string {
  return lineTone(`  ╰${'─'.repeat(w - 2)}╯`);
}

function boxRow(w: number, content = ''): string {
  const inner = w - 4;
  return `${lineTone('  │')} ${padAnsi(content, inner)} ${lineTone('│')}`;
}

function progressBar(step: number, total: number): string {
  const filled = Math.max(0, Math.min(total, step));
  return `${green('█'.repeat(filled))}${dim('░'.repeat(total - filled))}`;
}

function renderHeaderLines(w: number): string[] {
  const lines: string[] = [
    boxTop(w),
    boxRow(w, bold(cyan(PIXEL_LOGO[0]!))),
    boxRow(w, bold(cyan(PIXEL_LOGO[1]!))),
  ];
  const parts: string[] = [];
  if (tuiContext.step !== undefined && tuiContext.totalSteps !== undefined) {
    parts.push(`${dim(`Step ${tuiContext.step}/${tuiContext.totalSteps}`)} ${progressBar(tuiContext.step, tuiContext.totalSteps)}`);
  }
  if (tuiContext.trail && tuiContext.trail.length > 0) {
    parts.push(dim(tuiContext.trail.join(' · ')));
  } else if (tuiContext.subtitle) {
    parts.push(dim(tuiContext.subtitle));
  }
  if (parts.length > 0) {
    lines.push(boxRow(w, parts.join('   ')));
  }
  lines.push(boxSep(w));
  return lines;
}

export function banner(title: string, subtitle?: string): void {
  tuiContext = { ...tuiContext, ...(subtitle ? { subtitle } : {}) };
  if (!process.stdout.isTTY) {
    console.log('');
    console.log(bold(cyan(`  ${title}`)));
    if (subtitle) console.log(dim(`  ${subtitle}`));
    console.log('');
  }
}

export function prepareStreamScreen(title: string, subtitle?: string): void {
  leaveAltScreen();
  clearViewport();
  if (process.stdout.isTTY) process.stdout.write('\x1b[?25h');
  const w = getBoxWidth();
  const lines = [
    boxTop(w),
    boxRow(w, bold(cyan(PIXEL_LOGO[0]!))),
    boxRow(w, bold(cyan(PIXEL_LOGO[1]!))),
    boxSep(w),
    boxRow(w, bold(title)),
    ...(subtitle ? [boxRow(w, dim(subtitle))] : []),
    boxBottom(w),
    '',
  ];
  console.log(lines.join('\n'));
}

export function showCard(title: string, rows: ReadonlyArray<string>): void {
  enterAltScreen();
  clearViewport();
  const w = getBoxWidth();
  const lines = [
    ...renderHeaderLines(w),
    boxRow(w, bold(title)),
    boxRow(w, ''),
    ...rows.map((r) => boxRow(w, r)),
    boxBottom(w),
  ];
  console.log(lines.join('\n'));
}

export function statusLine(kind: 'ok' | 'warn' | 'err' | 'info', text: string): void {
  const icon = kind === 'ok' ? green('✓') : kind === 'warn' ? yellow('!') : kind === 'err' ? red('✗') : cyan('•');
  console.log(`  ${icon} ${text}`);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** i;
  return `${val >= 10 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
}

export function renderProgress(label: string, received: number, total: number | null): void {
  if (!process.stdout.isTTY) return;
  const width = 24;
  if (total && total > 0) {
    const ratio = Math.min(1, received / total);
    const filled = Math.round(ratio * width);
    const bar = `${green('█'.repeat(filled))}${dim('░'.repeat(width - filled))}`;
    const pct = Math.round(ratio * 100);
    process.stdout.write(`\r  ${cyan(label)} [${bar}] ${pct}% (${formatBytes(received)} / ${formatBytes(total)})  `);
  } else {
    process.stdout.write(`\r  ${cyan(label)} ${formatBytes(received)} downloaded...  `);
  }
}

export function clearProgressLine(): void {
  if (process.stdout.isTTY) process.stdout.write('\r\x1b[K');
}

function colorBadge(text: string, tone: 'ok' | 'warn' | 'dim' = 'dim'): string {
  if (tone === 'ok') return green(`[${text}]`);
  if (tone === 'warn') return yellow(`[${text}]`);
  return dim(`[${text}]`);
}

function moveToNextEnabled<T>(options: ReadonlyArray<SelectOption<T>>, from: number, delta: 1 | -1): number {
  const n = options.length;
  for (let step = 0; step < n; step++) {
    const idx = (from + delta * step + n * 2) % n;
    if (!options[idx]?.disabled) return idx;
  }
  return from;
}

/**
 * Full-screen pixelated box-drawing option menu (`↑`/`↓` + `Enter`).
 * Repaints from the top-left of the viewport on every keypress so only one question is visible at a time.
 */
export async function select<T>(
  message: string,
  options: ReadonlyArray<SelectOption<T>>,
  bodyLines?: ReadonlyArray<string>,
): Promise<T> {
  if (options.length === 0) throw new Error('select() requires at least one option');
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    console.log(bold(`? ${message}`));
    if (bodyLines?.length) {
      for (const line of bodyLines) console.log(`  ${line}`);
    }
    options.forEach((opt, i) => {
      const badge = opt.badge ? ` [${opt.badge}]` : '';
      console.log(`  ${i + 1}) ${opt.label}${badge}${opt.hint ? ` — ${opt.hint}` : ''}`);
    });
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((resolve) => rl.question('Choose number: ', resolve));
    rl.close();
    const idx = Math.max(0, Math.min(options.length - 1, (Number.parseInt(answer.trim(), 10) || 1) - 1));
    return options[idx]!.value;
  }

  let cursor = moveToNextEnabled(options, 0, 1);

  const draw = () => {
    enterAltScreen();
    clearViewport();
    const w = getBoxWidth();
    const lines: string[] = [
      ...renderHeaderLines(w),
      boxRow(w, bold(`${cyan('?')} ${message}`)),
      boxRow(w, ''),
      ...(bodyLines?.length ? [...bodyLines.map((l) => boxRow(w, l)), boxRow(w, '')] : []),
    ];

    for (let i = 0; i < options.length; i++) {
      const opt = options[i]!;
      const active = i === cursor;
      const badge = opt.badge ? ` ${colorBadge(opt.badge, opt.badgeTone)}` : '';
      const rowText = opt.disabled
        ? `  ${dim(opt.label)}${badge}`
        : active
          ? `${cyan('▸')} ${bgAccent(` ${opt.label} `)}${badge}`
          : `  ${ink(opt.label)}${badge}`;
      lines.push(boxRow(w, rowText));
      if (opt.hint) {
        lines.push(boxRow(w, `    ${dim(opt.hint)}`));
      }
      lines.push(boxRow(w, ''));
    }

    lines.push(boxSep(w));
    lines.push(boxRow(w, dim('↑/↓ navigate  ·  enter select  ·  ctrl+c exit')));
    lines.push(boxBottom(w));

    process.stdout.write(lines.join('\n') + '\n');
  };

  return new Promise<T>((resolve) => {
    emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('\x1b[?25l');
    draw();

    const cleanup = () => {
      process.stdin.removeListener('keypress', onKey);
      process.stdout.removeListener('resize', draw);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
      process.stdout.write('\x1b[?25h');
    };

    const onKey = (str: string, key: { name?: string; ctrl?: boolean }) => {
      if (key?.ctrl && key.name === 'c') {
        cleanup();
        leaveAltScreen();
        clearViewport();
        process.exit(130);
      }
      if (key?.name === 'up' || key?.name === 'k') {
        cursor = moveToNextEnabled(options, (cursor - 1 + options.length) % options.length, -1);
        draw();
        return;
      }
      if (key?.name === 'down' || key?.name === 'j') {
        cursor = moveToNextEnabled(options, (cursor + 1) % options.length, 1);
        draw();
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        const picked = options[cursor]!;
        if (picked.disabled) return;
        cleanup();
        resolve(picked.value);
        return;
      }
      if (options.length === 2 && (str === 'y' || str === 'Y' || str === 'n' || str === 'N')) {
        const want = str.toLowerCase() === 'y' ? 0 : 1;
        const picked = options[want];
        if (picked && !picked.disabled) {
          cleanup();
          resolve(picked.value);
        }
      }
    };

    process.stdout.on('resize', draw);
    process.stdin.on('keypress', onKey);
  });
}

/** Horizontal side-by-side Yes / No pill prompt (`←`/`→` + `Enter`, `y`/`n`, `esc` to cancel). */
export async function confirm(message: string, defaultYes = true): Promise<boolean> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((resolve) => rl.question(`${message} (${defaultYes ? 'Y/n' : 'y/N'}): `, resolve));
    rl.close();
    const v = answer.trim().toLowerCase();
    if (!v) return defaultYes;
    return v.startsWith('y');
  }

  let yesSelected = defaultYes;

  const draw = () => {
    enterAltScreen();
    clearViewport();
    const w = getBoxWidth();
    const yesPill = yesSelected ? bgAccent('  Yes  ') : dim('  Yes  ');
    const noPill = !yesSelected ? bgAccent('  No  ') : dim('  No  ');
    const lines: string[] = [
      ...renderHeaderLines(w),
      boxRow(w, bold(ink(message))),
      boxRow(w, ''),
      boxRow(w, `  ${yesPill}   ${noPill}`),
      boxRow(w, ''),
      boxSep(w),
      boxRow(w, dim('←/→ navigate  ·  enter confirm  ·  esc cancel')),
      boxBottom(w),
    ];
    process.stdout.write(lines.join('\n') + '\n');
  };

  return new Promise<boolean>((resolve) => {
    emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('\x1b[?25l');
    draw();

    const cleanup = () => {
      process.stdin.removeListener('keypress', onKey);
      process.stdout.removeListener('resize', draw);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
      process.stdout.write('\x1b[?25h');
    };

    const onKey = (str: string, key: { name?: string; ctrl?: boolean }) => {
      if (key?.ctrl && key.name === 'c') {
        cleanup();
        leaveAltScreen();
        clearViewport();
        process.exit(130);
      }
      if (key?.name === 'left' || key?.name === 'right' || key?.name === 'h' || key?.name === 'l' || key?.name === 'tab') {
        yesSelected = !yesSelected;
        draw();
        return;
      }
      if (key?.name === 'escape') {
        cleanup();
        resolve(false);
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        cleanup();
        resolve(yesSelected);
        return;
      }
      if (str === 'y' || str === 'Y') {
        cleanup();
        resolve(true);
        return;
      }
      if (str === 'n' || str === 'N') {
        cleanup();
        resolve(false);
      }
    };

    process.stdout.on('resize', draw);
    process.stdin.on('keypress', onKey);
  });
}

/** Single-line text prompt inside the TUI frame (used only for custom model name / GGUF path). */
export async function input(
  message: string,
  opts: { placeholder?: string; validate?: (v: string) => string | null } = {},
): Promise<string> {
  let errMsg: string | null = null;
  for (;;) {
    enterAltScreen();
    clearViewport();
    const w = getBoxWidth();
    const lines = [
      ...renderHeaderLines(w),
      boxRow(w, bold(`${cyan('?')} ${message}`)),
      ...(opts.placeholder ? [boxRow(w, dim(`Example: ${opts.placeholder}`))] : []),
      ...(errMsg ? [boxRow(w, red(`✗ ${errMsg}`))] : []),
      boxBottom(w),
      '',
    ];
    console.log(lines.join('\n'));
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const raw = await new Promise<string>((resolve) => rl.question(`  ${cyan('❯')} `, resolve));
    rl.close();
    const val = raw.trim();
    errMsg = opts.validate ? opts.validate(val) : val.length === 0 ? 'Please enter a value.' : null;
    if (!errMsg) return val;
  }
}

export function startSpinner(text: string): { stop: (finalLine?: string) => void } {
  if (!process.stdout.isTTY) {
    console.log(`  • ${text}`);
    return {
      stop: (finalLine) => {
        if (finalLine) console.log(`  ${finalLine}`);
      },
    };
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let idx = 0;
  const timer = setInterval(() => {
    process.stdout.write(`\r  ${cyan(frames[idx++ % frames.length]!)} ${text}  `);
  }, 80);
  return {
    stop: (finalLine) => {
      clearInterval(timer);
      process.stdout.write('\r\x1b[K');
      if (finalLine) console.log(`  ${finalLine}`);
    },
  };
}
