/**
 * Google Calendar CRUD.
 *
 * Create: createEvent   Read: listEvents, getEvent
 * Update: updateEvent   Delete: deleteEvent
 */
import type { calendar_v3 } from 'googleapis';
import { config } from './config.js';
import { calendarApi } from './googleAuth.js';
import { nowRfc3339, systemTimezone, timeField, toRfc3339 } from './time.js';

let tzCache: string | null = null;

/** TIMEZONE from .env, else the Google Calendar setting (cached on success), else the machine's timezone. */
export async function getTimezone(): Promise<string> {
  if (config.timezone) return config.timezone;
  if (tzCache) return tzCache;
  try {
    const res = await (await calendarApi()).settings.get({ setting: 'timezone' });
    tzCache = res.data.value || null;
  } catch {
    /* not connected yet */
  }
  return tzCache ?? systemTimezone();
}

export function simplifyEvent(ev: calendar_v3.Schema$Event) {
  return {
    id: ev.id ?? '',
    summary: ev.summary || '(no title)',
    start: ev.start?.dateTime ?? ev.start?.date ?? '',
    end: ev.end?.dateTime ?? ev.end?.date ?? '',
    all_day: Boolean(ev.start?.date),
    location: ev.location ?? '',
    description: (ev.description ?? '').slice(0, 1000),
    organizer: ev.organizer?.email ?? '',
    attendees: (ev.attendees ?? []).map((a) => ({ email: a.email, response: a.responseStatus })),
    meet_link: ev.hangoutLink ?? '',
    status: ev.status,
    link: ev.htmlLink ?? '',
  };
}

export type SimpleEvent = ReturnType<typeof simplifyEvent>;

/** Defaults to the next 7 days. */
export async function listEvents(a: { time_min?: string; time_max?: string; query?: string; max_results?: number } = {}): Promise<SimpleEvent[]> {
  const tz = await getTimezone();
  const res = await (await calendarApi()).events.list({
    calendarId: 'primary',
    timeMin: a.time_min ? toRfc3339(a.time_min, tz) : nowRfc3339(tz),
    timeMax: a.time_max ? toRfc3339(a.time_max, tz) : nowRfc3339(tz, 7),
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: Math.max(1, Math.min(Number(a.max_results) || 25, 100)),
    q: a.query || undefined,
  });
  return (res.data.items ?? []).map(simplifyEvent);
}

export async function getEvent({ event_id }: { event_id: string }) {
  const res = await (await calendarApi()).events.get({ calendarId: 'primary', eventId: event_id });
  return simplifyEvent(res.data);
}

export async function createEvent(a: {
  summary: string; start: string; end: string; description?: string; location?: string;
  attendees?: string[]; add_google_meet?: boolean;
}) {
  const tz = await getTimezone();
  const body: calendar_v3.Schema$Event = { summary: a.summary, start: timeField(a.start, tz), end: timeField(a.end, tz) };
  if (a.description) body.description = a.description;
  if (a.location) body.location = a.location;
  if (a.attendees?.length) body.attendees = a.attendees.map((email) => ({ email }));
  if (a.add_google_meet) {
    body.conferenceData = { createRequest: { requestId: `ea-${Date.now()}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } };
  }
  const res = await (await calendarApi()).events.insert({
    calendarId: 'primary', requestBody: body,
    sendUpdates: a.attendees?.length ? 'all' : 'none',
    conferenceDataVersion: a.add_google_meet ? 1 : undefined,
  });
  return { action: 'created', ...simplifyEvent(res.data) };
}

export async function updateEvent(a: {
  event_id: string; summary?: string; start?: string; end?: string; description?: string;
  location?: string; add_attendees?: string[]; remove_attendees?: string[];
}) {
  const tz = await getTimezone();
  const api = await calendarApi();
  const patch: calendar_v3.Schema$Event = {};
  if (a.summary !== undefined) patch.summary = a.summary;
  if (a.start) patch.start = timeField(a.start, tz);
  if (a.end) patch.end = timeField(a.end, tz);
  if (a.description !== undefined) patch.description = a.description;
  if (a.location !== undefined) patch.location = a.location;
  if (a.add_attendees?.length || a.remove_attendees?.length) {
    const current = (await api.events.get({ calendarId: 'primary', eventId: a.event_id })).data.attendees ?? [];
    const drop = new Set((a.remove_attendees ?? []).map((e) => e.toLowerCase()));
    const merged = current.filter((x) => !drop.has((x.email ?? '').toLowerCase()));
    const known = new Set(merged.map((x) => (x.email ?? '').toLowerCase()));
    for (const e of a.add_attendees ?? []) if (!known.has(e.toLowerCase())) merged.push({ email: e });
    patch.attendees = merged;
  }
  if (Object.keys(patch).length === 0) return { error: 'Nothing to update.' };
  const res = await api.events.patch({ calendarId: 'primary', eventId: a.event_id, requestBody: patch, sendUpdates: 'all' });
  return { action: 'updated', ...simplifyEvent(res.data) };
}

export async function deleteEvent({ event_id }: { event_id: string }) {
  await (await calendarApi()).events.delete({ calendarId: 'primary', eventId: event_id, sendUpdates: 'all' });
  return { status: 'deleted', id: event_id };
}
