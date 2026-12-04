/**
 * Deterministic local date, time and payment-reminder parser (Code only, zero model authority).
 *
 * Security invariants:
 *   - Multi-line/email/HTML/JSON/role-marked pasted blocks (`UNTRUSTED_EXTERNAL`) never trigger reminders.
 *     Clean single-line pastes copied into the composer can propose a reminder (never auto-saved), with
 *     pasted provenance (`pasted: true`) preserved on every segment so review/confirmation checks still fire.
 *   - Stripping the reminder phrasing and schedule leaves every unrelated pasted segment (`pasted: true`)
 *     untouched and never upgrades any pasted segment to typed (`pasted: false`), preserving `R3`/`R14`.
 *
 * Scheduling rules:
 *   - Date + explicit time -> that calendar day at that exact time (in user's local timezone).
 *   - Date only (no time) -> 00:00 AM of that calendar day.
 *   - Time only (no date) -> if that time on today's local date is strictly less than current time
 *     (or already passed today), schedule for next day at that time; otherwise today at that time.
 */
import { isCleanSingleLinePaste } from './paste.ts';
import type { InputSegment } from './sanitize.ts';

export interface DateTimeSpan {
  start: number;
  end: number;
  kind: 'date' | 'time';
}

export interface AmbiguousDateOption {
  label: string;
  due_at: string;
  due_display: string;
}

export type ScheduleParseResult =
  | { status: 'NONE' }
  | {
      status: 'CLARIFY';
      reason: 'MISSING_SCHEDULE' | 'AMBIGUOUS_DATE' | 'PAST_TIME' | 'MISSING_ACTION';
      question: string;
      ambiguous_options?: AmbiguousDateOption[];
    }
  | {
      status: 'PARSED';
      due_at: string;
      due_display: string;
      timezone: string;
      has_explicit_time: boolean;
      pasted_input: boolean;
      stripped_segments: InputSegment[];
      summary_hint: string;
      schedule_phrase: string;
    };

export interface ScheduleParseOptions {
  /** Current clock, injectable for tests. */
  now?: Date;
  /** User browser/client IANA timezone (e.g. "Asia/Kolkata", "America/New_York"). */
  timezone?: string;
  /** True when documents/attachments accompany the turn (e.g. "remind me tomorrow to pay this"). */
  hasAttachments?: boolean;
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAYS: Readonly<Record<string, number>> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

const SHORT_WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const MONTH_NAMES = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DAY_NAMES = 'monday|tuesday|wednesday|thursday|friday|saturday|sunday';

const ISO_DATE_RE = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
const MONTH_FIRST_RE = new RegExp(`\\b(${MONTH_NAMES})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(\\d{4}))?\\b`, 'gi');
const DAY_FIRST_RE = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_NAMES})(?:\\s*,?\\s*(\\d{4}))?\\b`, 'gi');
const SLASH_DATE_RE = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g;
const CONTEXT_SHORT_SLASH_RE = /\b(?:on|for|by)\s+(\d{1,2})\/(\d{1,2})\b/gi;
const CLOCK_12_RE = /\b(1[0-2]|0?[0-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/gi;
const CLOCK_24_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;

const pad2 = (n: number) => String(n).padStart(2, '0');

export function resolveTimeZone(tz?: string): string {
  if (tz && tz.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
      return tz.trim();
    } catch {
      // fall through to runtime default
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

export function zonedDateParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: SHORT_WEEKDAY_MAP[map.weekday ?? ''] ?? date.getUTCDay(),
  };
}

/**
 * Converts a wall-clock local date/time `(year, month, day, hour, minute)` in `timeZone`
 * into its UTC `Date` using iterative offset convergence (safe across DST boundaries).
 */
export function zonedLocalToUtcDate(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const targetNaive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetNaive;
  for (let i = 0; i < 3; i++) {
    const p = zonedDateParts(new Date(guess), timeZone);
    const gotNaive = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetNaive - gotNaive;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

export function addCalendarDays(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function addCalendarMonths(year: number, month: number, day: number, deltaMonths: number): { year: number; month: number; day: number } {
  const targetZeroMonth = (month - 1) + deltaMonths;
  const targetYear = year + Math.floor(targetZeroMonth / 12);
  const targetMonth = ((targetZeroMonth % 12) + 12) % 12 + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return { year: targetYear, month: targetMonth, day: Math.min(day, lastDay) };
}

export function formatDueDisplay(date: Date, timeZone: string): string {
  const p = zonedDateParts(date, timeZone);
  const datePart = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
  if (p.hour === 0 && p.minute === 0) return `${datePart} · 00:00 AM`;
  const suffix = p.hour >= 12 ? 'PM' : 'AM';
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${datePart} · ${h12}:${pad2(p.minute)} ${suffix}`;
}

/**
 * Extracts explicit calendar dates and clock times from normalized text so `extractHandles`
 * does not convert them into bare `$amt_n` handles (e.g. `2026-12-05`, `Dec 5`, `9:30 pm`).
 */
export function extractDateTimeSpans(text: string): DateTimeSpan[] {
  const out: DateTimeSpan[] = [];
  const overlaps = (start: number, end: number) => out.some((s) => start < s.end && end > s.start);
  const add = (start: number, end: number, kind: 'date' | 'time') => {
    if (!overlaps(start, end)) out.push({ start, end, kind });
  };

  for (const m of text.matchAll(ISO_DATE_RE)) {
    if (isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
      add(m.index, m.index + m[0].length, 'date');
    }
  }
  for (const m of text.matchAll(SLASH_DATE_RE)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = Number(m[3]);
    if (isValidCalendarDate(y, b, a) || isValidCalendarDate(y, a, b)) {
      add(m.index, m.index + m[0].length, 'date');
    }
  }
  for (const m of text.matchAll(MONTH_FIRST_RE)) {
    const month = MONTHS[m[1]!.toLowerCase()];
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3]) : 2026;
    if (month && isValidCalendarDate(year, month, day)) {
      add(m.index, m.index + m[0].length, 'date');
    }
  }
  for (const m of text.matchAll(DAY_FIRST_RE)) {
    const day = Number(m[1]);
    const month = MONTHS[m[2]!.toLowerCase()];
    const year = m[3] ? Number(m[3]) : 2026;
    if (month && isValidCalendarDate(year, month, day)) {
      add(m.index, m.index + m[0].length, 'date');
    }
  }
  for (const m of text.matchAll(CLOCK_12_RE)) {
    const h = Number(m[1]);
    const ap = m[3]!.toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h === 0) continue; // "0:30 pm" is not valid clock time
    add(m.index, m.index + m[0].length, 'time');
  }
  for (const m of text.matchAll(CLOCK_24_RE)) {
    add(m.index, m.index + m[0].length, 'time');
  }
  for (const m of text.matchAll(CONTEXT_SHORT_SLASH_RE)) {
    const full = m[0];
    const rel = full.indexOf(m[1]!);
    const start = m.index + rel;
    const end = m.index + full.length;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if ((a >= 1 && a <= 31 && b >= 1 && b <= 31) && (a <= 12 || b <= 12)) {
      add(start, end, 'date');
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

interface Range { start: number; end: number }

const REMIND_TRIGGER_RE = /(?:^|[.!?\n,;]\s*)(?:(?:please\s+)?(?:remind\s+me(?:\s+about)?|set\s+(?:a\s+)?(?:payment\s+)?reminder(?:\s+for)?|create\s+(?:a\s+)?(?:payment\s+)?reminder(?:\s+for)?|add\s+(?:a\s+)?(?:payment\s+)?reminder(?:\s+for)?|schedule\s+(?:a\s+)?(?:payment\s+)?reminder(?:\s+for)?)|(?:and\s+)?remind\s+me\b)/gi;

const RELATIVE_TIME_OFFSET_RE = /\bin\s+(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(minute|minutes|min|mins|hour|hours|hr|hrs)\b/gi;
const RELATIVE_DAY_OFFSET_RE = /\bin\s+(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(day|days|week|weeks|month|months)\b/gi;
const DAY_KEYWORD_RE = /\b(day\s+after\s+tomorrow|tomorrow|tomm?orr?ow|tonight|today)\b/gi;
const WEEKDAY_RE = new RegExp(`\\b(?:(this|next|on)\\s+)?(${DAY_NAMES})\\b`, 'gi');

const SMALL_WORDS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function parseSmallCount(raw: string): number {
  const lower = raw.toLowerCase();
  if (SMALL_WORDS[lower] !== undefined) return SMALL_WORDS[lower]!;
  return Number(lower);
}

function segmentTriggerContext(segments: readonly InputSegment[]): { text: string; isTypedAt: (start: number, end: number) => boolean; segRanges: Array<{ start: number; end: number; pasted: boolean; text: string }> } {
  let text = '';
  const segRanges: Array<{ start: number; end: number; pasted: boolean; text: string }> = [];
  for (const s of segments) {
    const start = text.length;
    text += s.text;
    const end = text.length;
    segRanges.push({ start, end, pasted: s.pasted, text: s.text });
  }
  const isTypedAt = (start: number, end: number) =>
    segRanges.every((r) => end <= r.start || start >= r.end || !r.pasted || isCleanSingleLinePaste(r.text));
  return { text, isTypedAt, segRanges };
}

interface ParsedClockTime {
  hour: number;
  minute: number;
  range: Range;
  phrase: string;
}

interface ParsedDateTarget {
  kind: 'DAY' | 'AMBIGUOUS' | 'INVALID' | 'DURATION_MINUTES';
  year?: number;
  month?: number;
  day?: number;
  deltaMinutes?: number;
  ambiguousDates?: Array<{ year: number; month: number; day: number }>;
  range: Range;
  phrase: string;
  explicitYear?: boolean;
  isTodayKeyword?: boolean;
  defaultNight?: boolean;
}

function expandWithPrep(text: string, start: number, end: number, isTypedAt: (s: number, e: number) => boolean): Range {
  const before = text.slice(0, start);
  const m = /(?:^|\s)((?:on|at|by|for|before|around|due(?:\s+on)?|@)\s+)$/i.exec(before);
  if (m) {
    const newStart = start - m[1]!.length;
    if (isTypedAt(newStart, end)) return { start: newStart, end };
  }
  return { start, end };
}

/** A typed 12-hour time with hour 0 and pm ("0:30 pm"): no clock time. Its phrase, so the reminder asks, never guesses. */
function invalidClockTime(text: string, isTypedAt: (s: number, e: number) => boolean): string | null {
  for (const m of text.matchAll(CLOCK_12_RE)) {
    if (Number(m[1]) === 0 && m[3]!.toLowerCase().startsWith('p') && isTypedAt(m.index, m.index + m[0].length)) return m[0];
  }
  return null;
}

function extractClockTime(text: string, isTypedAt: (s: number, e: number) => boolean, claimedDateRanges: Range[]): ParsedClockTime | null {
  const overlapsDate = (s: number, e: number) => claimedDateRanges.some((r) => s < r.end && e > r.start);

  for (const m of text.matchAll(CLOCK_12_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e) || overlapsDate(s, e)) continue;
    const rawH = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    const ap = m[3]!.toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && rawH === 0) continue;
    const hour = ap === 'am' ? (rawH === 12 || rawH === 0 ? 0 : rawH) : (rawH === 12 ? 12 : rawH + 12);
    return { hour, minute: min, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  for (const m of text.matchAll(CLOCK_24_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e) || overlapsDate(s, e)) continue;
    const hour = Number(m[1]);
    const min = Number(m[2]);
    return { hour, minute: min, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  const namedRe = /\b(?:(midnight|noon))\b/gi;
  for (const m of text.matchAll(namedRe)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e) || overlapsDate(s, e)) continue;
    const word = m[1]!.toLowerCase();
    return { hour: word === 'midnight' ? 0 : 12, minute: 0, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  return null;
}

function resolveMonthDayYear(year: number | undefined, month: number, day: number, today: ZonedParts): { year: number; month: number; day: number } | null {
  if (year !== undefined) {
    return isValidCalendarDate(year, month, day) ? { year, month, day } : null;
  }
  const sameYearValid = isValidCalendarDate(today.year, month, day);
  const candidateYear =
    sameYearValid && (month > today.month || (month === today.month && day >= today.day))
      ? today.year
      : today.year + 1;
  if (!isValidCalendarDate(candidateYear, month, day)) {
    // Handles Feb 29 when rolling forward to the next leap year
    for (let y = today.year; y <= today.year + 8; y++) {
      if (isValidCalendarDate(y, month, day) && (y > today.year || month > today.month || (month === today.month && day >= today.day))) {
        return { year: y, month, day };
      }
    }
    return null;
  }
  return { year: candidateYear, month, day };
}

function extractDateTarget(text: string, isTypedAt: (s: number, e: number) => boolean, today: ZonedParts): ParsedDateTarget | null {
  for (const m of text.matchAll(ISO_DATE_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (!isValidCalendarDate(y, mo, d)) return { kind: 'INVALID', range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
    return { kind: 'DAY', year: y, month: mo, day: d, explicitYear: true, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  for (const m of text.matchAll(SLASH_DATE_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const a = Number(m[1]), b = Number(m[2]), y = Number(m[3]);
    const asDmy = isValidCalendarDate(y, b, a);
    const asMdy = isValidCalendarDate(y, a, b);
    if (!asDmy && !asMdy) return { kind: 'INVALID', range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
    if (asDmy && asMdy && a !== b) {
      return {
        kind: 'AMBIGUOUS',
        ambiguousDates: [{ year: y, month: b, day: a }, { year: y, month: a, day: b }],
        range: expandWithPrep(text, s, e, isTypedAt),
        phrase: m[0],
        explicitYear: true,
      };
    }
    const picked = asDmy ? { year: y, month: b, day: a } : { year: y, month: a, day: b };
    return { kind: 'DAY', ...picked, explicitYear: true, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  for (const m of text.matchAll(CONTEXT_SHORT_SLASH_RE)) {
    const full = m[0];
    const rel = full.indexOf(m[1]!);
    const s = m.index + rel;
    const e = m.index + full.length;
    if (!isTypedAt(s, e)) continue;
    const a = Number(m[1]), b = Number(m[2]);
    const asDmy = a >= 1 && a <= 31 && b >= 1 && b <= 12 ? resolveMonthDayYear(undefined, b, a, today) : null;
    const asMdy = b >= 1 && b <= 31 && a >= 1 && a <= 12 ? resolveMonthDayYear(undefined, a, b, today) : null;
    if (!asDmy && !asMdy) return { kind: 'INVALID', range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0].slice(rel) };
    if (asDmy && asMdy && a !== b) {
      return {
        kind: 'AMBIGUOUS',
        ambiguousDates: [asDmy, asMdy],
        range: expandWithPrep(text, s, e, isTypedAt),
        phrase: m[0].slice(rel),
      };
    }
    const picked = asDmy ?? asMdy!;
    return { kind: 'DAY', ...picked, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0].slice(rel) };
  }

  for (const m of text.matchAll(MONTH_FIRST_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const month = MONTHS[m[1]!.toLowerCase()]!;
    const day = Number(m[2]);
    const explicitYear = m[3] ? Number(m[3]) : undefined;
    const picked = resolveMonthDayYear(explicitYear, month, day, today);
    if (!picked) return { kind: 'INVALID', range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
    return { kind: 'DAY', ...picked, explicitYear: explicitYear !== undefined, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  for (const m of text.matchAll(DAY_FIRST_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const day = Number(m[1]);
    const month = MONTHS[m[2]!.toLowerCase()]!;
    const explicitYear = m[3] ? Number(m[3]) : undefined;
    const picked = resolveMonthDayYear(explicitYear, month, day, today);
    if (!picked) return { kind: 'INVALID', range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
    return { kind: 'DAY', ...picked, explicitYear: explicitYear !== undefined, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  for (const m of text.matchAll(RELATIVE_TIME_OFFSET_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const n = parseSmallCount(m[1]!);
    const unit = m[2]!.toLowerCase();
    const mult = unit.startsWith('h') ? 60 : 1;
    return { kind: 'DURATION_MINUTES', deltaMinutes: n * mult, range: { start: s, end: e }, phrase: m[0] };
  }

  for (const m of text.matchAll(RELATIVE_DAY_OFFSET_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const n = parseSmallCount(m[1]!);
    const unit = m[2]!.toLowerCase();
    if (unit.startsWith('mo')) {
      const next = addCalendarMonths(today.year, today.month, today.day, n);
      return { kind: 'DAY', ...next, range: { start: s, end: e }, phrase: m[0] };
    }
    const days = unit.startsWith('w') ? n * 7 : n;
    const next = addCalendarDays(today.year, today.month, today.day, days);
    return { kind: 'DAY', ...next, range: { start: s, end: e }, phrase: m[0] };
  }

  for (const m of text.matchAll(DAY_KEYWORD_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const w = m[1]!.toLowerCase().replace(/\s+/g, ' ');
    if (w.startsWith('day after')) {
      const next = addCalendarDays(today.year, today.month, today.day, 2);
      return { kind: 'DAY', ...next, range: { start: s, end: e }, phrase: m[0] };
    }
    if (w === 'today' || w === 'tonight') {
      return {
        kind: 'DAY',
        year: today.year,
        month: today.month,
        day: today.day,
        isTodayKeyword: w === 'today',
        defaultNight: w === 'tonight',
        range: expandWithPrep(text, s, e, isTypedAt),
        phrase: m[0],
      };
    }
    // "tomorrow" (or "tommorrow")
    const next = addCalendarDays(today.year, today.month, today.day, 1);
    return { kind: 'DAY', ...next, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  for (const m of text.matchAll(WEEKDAY_RE)) {
    const s = m.index;
    const e = s + m[0].length;
    if (!isTypedAt(s, e)) continue;
    const mod = m[1]?.toLowerCase();
    const targetDow = WEEKDAYS[m[2]!.toLowerCase()]!;
    let delta = (targetDow - today.weekday + 7) % 7;
    if (delta === 0 && mod === 'next') delta = 7;
    else if (mod === 'next' && delta < 7) delta += 7;
    const next = addCalendarDays(today.year, today.month, today.day, delta);
    return { kind: 'DAY', ...next, range: expandWithPrep(text, s, e, isTypedAt), phrase: m[0] };
  }

  return null;
}

/**
 * Removes `[start, end)` trigger/schedule ranges from matching segments while keeping pasted provenance
 * (`pasted: true`) intact and leaving non-overlapping pasted segments untouched byte-for-byte.
 */
function stripRangesFromSegments(segments: readonly InputSegment[], removeRanges: readonly Range[]): InputSegment[] {
  const sorted = [...removeRanges].sort((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const r of sorted) {
    if (r.start >= r.end) continue;
    const prev = merged.at(-1);
    if (prev && r.start <= prev.end) prev.end = Math.max(prev.end, r.end);
    else merged.push({ ...r });
  }

  let offset = 0;
  const out: Array<InputSegment & { hadCut: boolean }> = [];
  for (const seg of segments) {
    const segStart = offset;
    const segEnd = offset + seg.text.length;
    offset = segEnd;
    let pos = segStart;
    let rebuilt = '';
    let hadCut = false;
    for (const r of merged) {
      if (r.end <= segStart) continue;
      if (r.start >= segEnd) break;
      const cutStart = Math.max(segStart, r.start);
      const cutEnd = Math.min(segEnd, r.end);
      hadCut = true;
      if (cutStart > pos) rebuilt += seg.text.slice(pos - segStart, cutStart - segStart);
      pos = Math.max(pos, cutEnd);
    }
    if (!hadCut) {
      out.push({ text: seg.text, pasted: seg.pasted, hadCut: false });
      continue;
    }
    if (pos < segEnd) rebuilt += seg.text.slice(pos - segStart);
    out.push({ text: rebuilt, pasted: seg.pasted, hadCut: true });
  }

  // Tidy leading/trailing separators only on typed segments or segments where trigger/schedule words were stripped.
  const cleaned: InputSegment[] = [];
  for (let i = 0; i < out.length; i++) {
    const s = out[i]!;
    if (s.pasted && !s.hadCut) {
      cleaned.push({ text: s.text, pasted: true });
      continue;
    }
    let t = s.text.replace(/[ \t]{2,}/g, ' ');
    if (i === 0) t = t.replace(/^[\s,.:;-]*(?:to|about|for|that\s+i(?:\s+need\s+to)?|i\s+need\s+to)?\s*/i, '');
    if (i === out.length - 1) t = t.replace(/[\s,.;:-]+(?:and|please)?\s*$/i, '');
    if (t) cleaned.push({ text: t, pasted: s.pasted });
  }
  return cleaned;
}

function summarizeRemainder(segments: readonly InputSegment[], hasAttachments: boolean): string {
  const joined = segments.map((s) => s.text).join('').replace(/\s+/g, ' ').trim();
  if (!joined) return hasAttachments ? 'Pay attached document' : '';
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/**
 * Parses typed payment-reminder phrasing and resolves the schedule according to:
 *   - Date + time: exact wall-clock time on that date.
 *   - Date only: 00:00 AM of that day.
 *   - Time only: today at that time if >= now, otherwise tomorrow at that time.
 */
export function parseReminderSegments(segments: readonly InputSegment[], opts: ScheduleParseOptions = {}): ScheduleParseResult {
  const now = opts.now ?? new Date();
  const timeZone = resolveTimeZone(opts.timezone);
  const { text, isTypedAt, segRanges } = segmentTriggerContext(segments);
  const rangesTouchedPasted = (ranges: readonly Range[]) =>
    ranges.some((r) => segRanges.some((s) => s.pasted && r.start < s.end && r.end > s.start));
  if (!text.trim()) return { status: 'NONE' };

  // Find explicit reminder trigger in typed text or clean single-line pasted text (never external blobs/docs).
  let triggerMatch: Range | null = null;
  for (const m of text.matchAll(REMIND_TRIGGER_RE)) {
    // Do not include leading delimiter char if matched at sentence boundary
    const leadSep = /^([.!?\n,;]\s*)/.exec(m[0])?.[1]?.length ?? 0;
    const s = m.index + leadSep;
    const e = m.index + m[0].length;
    if (!isTypedAt(s, e)) continue;
    triggerMatch = { start: s, end: e };
    break;
  }
  if (!triggerMatch) return { status: 'NONE' };

  const today = zonedDateParts(now, timeZone);
  const dateTarget = extractDateTarget(text, isTypedAt, today);
  const clockTime = extractClockTime(text, isTypedAt, dateTarget ? [dateTarget.range] : []);
  // Before the 24-hour reader's answer is used: it reads "0:30" out of "0:30 pm" as 00:30.
  const badClock = invalidClockTime(text, isTypedAt);
  if (badClock) {
    return {
      status: 'CLARIFY',
      reason: 'MISSING_SCHEDULE',
      question: `I could not understand "${badClock}" as a time. Try a time like "12:30 pm" or "0:30" (24-hour).`,
    };
  }

  if (!dateTarget && !clockTime) {
    return {
      status: 'CLARIFY',
      reason: 'MISSING_SCHEDULE',
      question: 'When should I remind you? Give a date or time (for example: "tomorrow", "Dec 5 at 10am", or "at 8:30 pm").',
    };
  }

  if (dateTarget?.kind === 'INVALID') {
    return {
      status: 'CLARIFY',
      reason: 'PAST_TIME',
      question: `I could not understand "${dateTarget.phrase}" as a valid calendar date. Try a date like "tomorrow" or "Dec 5".`,
    };
  }

  // Case 1: Ambiguous slash date like "05/06/2026"
  if (dateTarget?.kind === 'AMBIGUOUS' && dateTarget.ambiguousDates) {
    const h = clockTime?.hour ?? 0;
    const min = clockTime?.minute ?? 0;
    const options: AmbiguousDateOption[] = [];
    for (const cand of dateTarget.ambiguousDates) {
      const utc = zonedLocalToUtcDate(cand.year, cand.month, cand.day, h, min, timeZone);
      if (utc.getTime() > now.getTime()) {
        options.push({
          label: formatDueDisplay(utc, timeZone),
          due_at: utc.toISOString(),
          due_display: formatDueDisplay(utc, timeZone),
        });
      }
    }
    if (options.length === 0) {
      return {
        status: 'CLARIFY',
        reason: 'PAST_TIME',
        question: `Both readings of "${dateTarget.phrase}" are in the past. Pick a future date.`,
      };
    }
    if (options.length === 1) {
      const ambRemove = [
        triggerMatch,
        dateTarget.range,
        ...(clockTime ? [clockTime.range] : []),
      ];
      const stripped = stripRangesFromSegments(segments, ambRemove);
      const summary = summarizeRemainder(stripped, Boolean(opts.hasAttachments));
      if (!summary) {
        return {
          status: 'CLARIFY',
          reason: 'MISSING_ACTION',
          question: 'What payment should I remind you about? Include a payee or amount (for example: "pay Alice").',
        };
      }
      return {
        status: 'PARSED',
        due_at: options[0]!.due_at,
        due_display: options[0]!.due_display,
        timezone: timeZone,
        has_explicit_time: clockTime !== null,
        pasted_input: rangesTouchedPasted(ambRemove),
        stripped_segments: stripped,
        summary_hint: summary,
        schedule_phrase: [dateTarget.phrase, clockTime?.phrase].filter(Boolean).join(' '),
      };
    }
    return {
      status: 'CLARIFY',
      reason: 'AMBIGUOUS_DATE',
      question: `"${dateTarget.phrase}" can mean two different dates. Which date did you mean?`,
      ambiguous_options: options,
    };
  }

  let dueUtc: Date;
  let hasExplicitTime = clockTime !== null;
  const removeRanges: Range[] = [triggerMatch];
  const phraseParts: string[] = [];

  if (dateTarget?.kind === 'DURATION_MINUTES') {
    dueUtc = new Date(now.getTime() + (dateTarget.deltaMinutes ?? 0) * 60_000);
    hasExplicitTime = true;
    removeRanges.push(dateTarget.range);
    phraseParts.push(dateTarget.phrase);
  } else if (dateTarget?.kind === 'DAY') {
    const h = clockTime ? clockTime.hour : (dateTarget.defaultNight ? 20 : 0);
    const min = clockTime ? clockTime.minute : 0;
    let targetDate = { year: dateTarget.year!, month: dateTarget.month!, day: dateTarget.day! };
    dueUtc = zonedLocalToUtcDate(targetDate.year, targetDate.month, targetDate.day, h, min, timeZone);

    // If a weekday keyword ("on monday") resolves to earlier today because 00:00 already passed and no clock time was given, roll to next week.
    if (
      dueUtc.getTime() <= now.getTime()
      && !clockTime
      && !dateTarget.explicitYear
      && !dateTarget.isTodayKeyword
      && !dateTarget.defaultNight
      && /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(dateTarget.phrase)
    ) {
      targetDate = addCalendarDays(targetDate.year, targetDate.month, targetDate.day, 7);
      dueUtc = zonedLocalToUtcDate(targetDate.year, targetDate.month, targetDate.day, h, min, timeZone);
    }

    if (dueUtc.getTime() <= now.getTime()) {
      return {
        status: 'CLARIFY',
        reason: 'PAST_TIME',
        question: dateTarget.isTodayKeyword && !clockTime
          ? '00:00 AM today has already passed. Give a time later today (for example: "at 10:30 pm") or another date (for example: "tomorrow").'
          : `"${[dateTarget.phrase, clockTime?.phrase].filter(Boolean).join(' ')}" is already in the past. Pick a future date or time.`,
      };
    }
    removeRanges.push(dateTarget.range);
    phraseParts.push(dateTarget.phrase);
    if (clockTime) {
      removeRanges.push(clockTime.range);
      phraseParts.push(clockTime.phrase);
    }
  } else {
    // Time ONLY, no date: today at that time if > now, else next day at that time.
    const { hour, minute } = clockTime!;
    const candidateToday = zonedLocalToUtcDate(today.year, today.month, today.day, hour, minute, timeZone);
    if (candidateToday.getTime() <= now.getTime()) {
      const next = addCalendarDays(today.year, today.month, today.day, 1);
      dueUtc = zonedLocalToUtcDate(next.year, next.month, next.day, hour, minute, timeZone);
    } else {
      dueUtc = candidateToday;
    }
    removeRanges.push(clockTime!.range);
    phraseParts.push(clockTime!.phrase);
  }

  const stripped = stripRangesFromSegments(segments, removeRanges);
  const summary = summarizeRemainder(stripped, Boolean(opts.hasAttachments));
  if (!summary) {
    return {
      status: 'CLARIFY',
      reason: 'MISSING_ACTION',
      question: 'What payment should I remind you about? Include who to pay, an amount, or attach an invoice.',
    };
  }

  return {
    status: 'PARSED',
    due_at: dueUtc.toISOString(),
    due_display: formatDueDisplay(dueUtc, timeZone),
    timezone: timeZone,
    has_explicit_time: hasExplicitTime,
    pasted_input: rangesTouchedPasted(removeRanges),
    stripped_segments: stripped,
    summary_hint: summary,
    schedule_phrase: phraseParts.join(' '),
  };
}

export function parseReminderSchedule(text: string, opts: ScheduleParseOptions = {}): ScheduleParseResult {
  return parseReminderSegments([{ text, pasted: false }], opts);
}

/**
 * Extracts just the schedule (`due_at` / `due_display`) from a deferred send message
 * such as `"send 0.05 ETH to Alice tomorrow"` so the UI can offer a "Save as reminder" option.
 */
export function parseDeferredScheduleOnly(segments: readonly InputSegment[], opts: ScheduleParseOptions = {}): { due_at: string; due_display: string; timezone: string } | null {
  const synth: InputSegment[] = [{ text: 'remind me ', pasted: false }, ...segments];
  const r = parseReminderSegments(synth, opts);
  if (r.status !== 'PARSED') return null;
  return { due_at: r.due_at, due_display: r.due_display, timezone: r.timezone };
}
