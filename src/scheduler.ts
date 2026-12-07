/**
 * Background jobs, inside the same Node process.
 *
 * Daily brief: a 1-minute ticker checks "is it past 09:00 in the user's timezone, and has today's
 * brief not been sent yet?". The last-sent date is stored in SQLite, so it is sent exactly once a day,
 * survives restarts, and still goes out if the laptop wakes up later (within the grace window).
 * Memory sync: plain interval.
 */
import * as briefing from './briefing.js';
import { config } from './config.js';
import { getKv, setKv } from './memory.js';
import { localDate, nextOccurrence, zonedParts } from './time.js';

const RETRY_AFTER_MS = 10 * 60 * 1000;
let running = false;
let lastFailure = 0;
const timers: NodeJS.Timeout[] = [];

/** Should the brief run now? Pure function, easy to test. */
export function isBriefDue(tz: string, now: Date, lastSentDate: string | null): boolean {
  const p = zonedParts(now, tz);
  const minutes = p.hour * 60 + p.minute;
  const target = config.briefHour * 60 + config.briefMinute;
  return minutes >= target && minutes < target + config.briefGraceMinutes && lastSentDate !== localDate(tz, now);
}

export async function briefTick(tz: string, now = new Date()): Promise<boolean> {
  if (running || Date.now() - lastFailure < RETRY_AFTER_MS) return false;
  if (!isBriefDue(tz, now, getKv('last_brief_date'))) return false;
  running = true;
  try {
    await briefing.runDailyBrief();
    setKv('last_brief_date', localDate(tz, now));
    console.log('[scheduler] daily brief sent');
    return true;
  } catch (err) {
    lastFailure = Date.now();
    console.error('[scheduler] daily brief failed (will retry in 10 min):', (err as Error).message);
    return false;
  } finally {
    running = false;
  }
}

export function nextBriefTime(tz: string): Date {
  return nextOccurrence(config.briefHour, config.briefMinute, tz);
}

export function startScheduler(tz: string): void {
  timers.push(setInterval(() => void briefTick(tz), 60_000));
  void briefTick(tz);
  timers.push(setInterval(() => {
    briefing.syncMemory()
      .then((s) => console.log('[scheduler] memory sync', s))
      .catch((err) => console.error('[scheduler] memory sync failed:', (err as Error).message));
  }, config.memorySyncMinutes * 60_000));
  const hh = String(config.briefHour).padStart(2, '0');
  const mm = String(config.briefMinute).padStart(2, '0');
  console.log(`[scheduler] daily brief at ${hh}:${mm} ${tz}`);
}

export function stopScheduler(): void {
  timers.splice(0).forEach(clearInterval);
}
