import { styleText } from 'node:util';

type Fmt = Parameters<typeof styleText>[0];

/** Colours are on only for a real terminal (and off when NO_COLOR is set), so tests and pipes get plain text. */
let enabled = Boolean(process.stdout.isTTY) && !process.env['NO_COLOR'];
export function setColour(on: boolean): void {
  enabled = on;
}

const s = (fmt: Fmt) => (t: string) => (enabled ? styleText(fmt, t, { validateStream: false }) : t);

export const c = {
  bold: s('bold'),
  dim: s('dim'),
  red: s('red'),
  green: s('green'),
  yellow: s('yellow'),
  cyan: s('cyan'),
  magenta: s('magenta'),
  head: s(['bold', 'underline']),
};

/** Show invisible and non-ASCII characters as \uXXXX so nothing hides in the terminal either. */
export function visible(t: string): string {
  return t.replace(/[^\x20-\x7e\n]/g, (ch) => {
    const cp = ch.codePointAt(0)!;
    // Keep ordinary letters of other scripts readable; escape controls, format characters and separators.
    if (/[\p{L}\p{N}\p{P}\p{S}]/u.test(ch) && !/\p{Cf}/u.test(ch)) return ch;
    return c.magenta(`\\u${cp.toString(16).toUpperCase().padStart(4, '0')}`);
  });
}

export function statusColour(status: string): string {
  switch (status) {
    case 'OK':
      return c.green(status);
    case 'BLOCK':
      return c.red(c.bold(status));
    case 'CLARIFY':
      return c.yellow(status);
    default:
      return c.dim(status);
  }
}
