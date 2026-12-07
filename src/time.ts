/**
 * Timezone helpers built on Intl (no date library).
 * Everything the user says ("3pm tomorrow") is interpreted in the user's IANA timezone.
 */

export interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

const pad = (n: number) => String(n).padStart(2, '0');

export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Wall-clock components of `date` as seen in `tz`. */
export function zonedParts(date: Date, tz: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second };
}

/** Offset of `tz` from UTC at `date`, in minutes (e.g. +330 for Asia/Kolkata). */
export function tzOffsetMinutes(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/** The instant at which the wall clock in `tz` shows the given time. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const off1 = tzOffsetMinutes(new Date(guess), tz);
  let t = guess - off1 * 60000;
  const off2 = tzOffsetMinutes(new Date(t), tz); // handles DST boundaries
  if (off2 !== off1) t = guess - off2 * 60000;
  return new Date(t);
}

/** RFC 3339 string with the tz offset, e.g. 2026-12-08T15:00:00+05:30 */
export function formatWithOffset(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  const off = tzOffsetMinutes(date, tz);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const NAIVE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** Accept 'YYYY-MM-DD' or an ISO datetime (no offset => user's timezone); return RFC 3339 in `tz`. */
export function toRfc3339(value: string, tz: string): string {
  const m = NAIVE.exec(value.trim());
  let date: Date;
  if (m) {
    const [, y, mo, d, h = '0', mi = '0', s = '0'] = m;
    date = zonedToUtc(+y, +mo, +d, +h, +mi, +s, tz);
  } else {
    date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid date/time: ${value}`);
  }
  return formatWithOffset(date, tz);
}

/** Calendar API start/end object. Date-only => all-day event. */
export function timeField(value: string, tz: string): { date: string } | { dateTime: string; timeZone: string } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return { date: value.trim() };
  return { dateTime: toRfc3339(value, tz), timeZone: tz };
}

function addDays(p: ZonedParts, days: number) {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** [start of today, start of tomorrow] in `tz`, as RFC 3339 strings. */
export function todayRange(tz: string, now = new Date()): [string, string] {
  const p = zonedParts(now, tz);
  const n = addDays(p, 1);
  return [
    formatWithOffset(zonedToUtc(p.year, p.month, p.day, 0, 0, 0, tz), tz),
    formatWithOffset(zonedToUtc(n.year, n.month, n.day, 0, 0, 0, tz), tz),
  ];
}

export function nowRfc3339(tz: string, plusDays = 0): string {
  return formatWithOffset(new Date(Date.now() + plusDays * 86400000), tz);
}

/** Today's date in `tz` as YYYY-MM-DD. */
export function localDate(tz: string, now = new Date()): string {
  const p = zonedParts(now, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Next time the clock in `tz` shows hour:minute. */
export function nextOccurrence(hour: number, minute: number, tz: string, now = new Date()): Date {
  const p = zonedParts(now, tz);
  const today = zonedToUtc(p.year, p.month, p.day, hour, minute, 0, tz);
  if (today > now) return today;
  const n = addDays(p, 1);
  return zonedToUtc(n.year, n.month, n.day, hour, minute, 0, tz);
}

export function humanDateTime(tz: string, date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
}

export function humanDate(tz: string, date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(date);
}
