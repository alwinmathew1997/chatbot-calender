/** Tool registry: OpenAI function schemas + dispatcher to the service functions. */
import * as briefing from './briefing.js';
import * as cal from './calendar.js';
import * as gm from './gmail.js';
import type { Tool } from './llm.js';
import * as memory from './memory.js';

const S = { type: 'string' };
const I = { type: 'integer' };
const B = { type: 'boolean' };
const STR_LIST = { type: 'array', items: { type: 'string' } };
const DT = { type: 'string', description: "ISO 8601, e.g. 2026-12-08T15:00:00 (user's timezone if no offset) or 2026-12-08 for all-day" };

function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): Tool {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

export const TOOLS: Tool[] = [
  // ---- Calendar ----
  tool('list_events', "List calendar events in a time range (defaults to next 7 days). Use for 'what's on my calendar', finding an event id, or checking availability.",
    { time_min: DT, time_max: DT, query: { ...S, description: 'free-text filter' }, max_results: I }),
  tool('get_event', 'Get full details of one calendar event.', { event_id: S }, ['event_id']),
  tool('create_event', 'Create a calendar event. Invites attendees by email.',
    { summary: S, start: DT, end: DT, description: S, location: S,
      attendees: { ...STR_LIST, description: 'attendee emails' }, add_google_meet: B },
    ['summary', 'start', 'end']),
  tool('update_event', 'Update / reschedule an event. Only pass fields that change.',
    { event_id: S, summary: S, start: DT, end: DT, description: S, location: S,
      add_attendees: STR_LIST, remove_attendees: STR_LIST }, ['event_id']),
  tool('delete_event', 'Delete (cancel) a calendar event. Notifies attendees.', { event_id: S }, ['event_id']),
  // ---- Gmail ----
  tool('search_emails', "Search Gmail with Gmail query syntax (e.g. 'is:unread newer_than:1d', 'from:bob subject:invoice'). Returns metadata + snippet.",
    { query: S, max_results: I }),
  tool('get_email', 'Read the full body of one email by message id.', { message_id: S }, ['message_id']),
  tool('send_email', 'Send a new email. Only after the user confirmed recipients and content.',
    { to: S, subject: S, body: S, cc: S, bcc: S }, ['to', 'subject', 'body']),
  tool('reply_to_email', 'Reply in-thread to an email. Only after the user confirmed the content.',
    { message_id: S, body: S, reply_all: B }, ['message_id', 'body']),
  tool('create_draft', 'Save an email as a Gmail draft (not sent).', { to: S, subject: S, body: S, cc: S }, ['to', 'subject', 'body']),
  tool('update_email', "Change an email's state.",
    { message_id: S, action: { type: 'string', enum: Object.keys(gm.EMAIL_ACTIONS) } }, ['message_id', 'action']),
  tool('trash_email', 'Move an email to Trash.', { message_id: S }, ['message_id']),
  tool('untrash_email', 'Restore an email from Trash.', { message_id: S }, ['message_id']),
  // ---- Memory ----
  tool('save_memory', 'Explicitly remember a durable fact or user preference.',
    { content: S, category: { type: 'string', enum: memory.CATEGORIES }, importance: { ...I, description: '1-5' } }, ['content']),
  tool('search_memory', 'Search long-term memory (beyond what is in the prompt).', { query: S }, ['query']),
  tool('delete_memory', "Forget a memory by id (when the user says it's wrong or to forget it).", { memory_id: I }, ['memory_id']),
  // ---- Brief ----
  tool('generate_daily_brief', "Generate today's brief of the most important meetings and emails now.",
    { send_email: { ...B, description: 'also email it to the user' } }),
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (args: any) => unknown;

export const DISPATCH: Record<string, Handler> = {
  list_events: cal.listEvents,
  get_event: cal.getEvent,
  create_event: cal.createEvent,
  update_event: cal.updateEvent,
  delete_event: cal.deleteEvent,
  search_emails: gm.searchEmails,
  get_email: gm.getEmail,
  send_email: gm.sendEmail,
  reply_to_email: gm.replyToEmail,
  create_draft: gm.createDraft,
  update_email: gm.updateEmail,
  trash_email: gm.trashEmail,
  untrash_email: gm.untrashEmail,
  save_memory: (a) => ({ saved_id: memory.addMemory(a.content, a.category, a.importance, 'chat') }),
  search_memory: (a) => memory.searchMemories(a.query),
  delete_memory: (a) => ({ deleted: memory.deleteMemory(a.memory_id) }),
  generate_daily_brief: async (a) => ({ brief: await briefing.runDailyBrief({ sendEmail: Boolean(a.send_email), saveToChat: false }) }),
};

const MAX_RESULT_CHARS = 12000;

function describeError(err: unknown): string {
  const e = err as { name?: string; message?: string; status?: number; response?: { status?: number } };
  const status = e.status ?? e.response?.status;
  return status ? `Google API error ${status}: ${e.message}` : `${e.name ?? 'Error'}: ${e.message ?? String(err)}`;
}

/** Run a tool and return a JSON string for the LLM. Errors are returned, not thrown,
 *  so the model can recover (e.g. ask the user, retry with other args). */
export async function execute(name: string, argsJson: string): Promise<string> {
  const fn = DISPATCH[name];
  if (!fn) return JSON.stringify({ error: `unknown tool ${name}` });
  let result: unknown;
  try {
    const raw = argsJson ? JSON.parse(argsJson) : {};
    const args = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null));
    result = await fn(args);
  } catch (err) {
    console.error(`[tool ${name}]`, err);
    result = { error: describeError(err) };
  }
  const text = JSON.stringify(result ?? null);
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}…[truncated]`;
}
