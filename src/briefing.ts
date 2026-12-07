/** Daily 9 AM brief + periodic Gmail/Calendar -> memory sync. */
import { marked } from 'marked';
import * as cal from './calendar.js';
import { config } from './config.js';
import * as gm from './gmail.js';
import * as llm from './llm.js';
import * as memory from './memory.js';
import { humanDate, todayRange } from './time.js';

export const BRIEF_SUBJECT_PREFIX = '[Exec Assistant] Daily Brief';
const INBOX_QUERY = `in:inbox newer_than:1d -category:promotions -category:social -category:forums -subject:"${BRIEF_SUBJECT_PREFIX}"`;
const IMPORTANT_QUERY = `is:unread is:important newer_than:3d -subject:"${BRIEF_SUBJECT_PREFIX}"`;

const BRIEF_PROMPT = `You are an executive assistant writing the user's morning brief. Be brief and
skimmable (under ~250 words). Use markdown with these sections:

## 📅 Today's key meetings
Rank by importance (external/exec/decision meetings, those with prep needed first). For each:
time – title – who – one-line why it matters / what to prepare. Skip trivial blocks (lunch, focus time)
unless the day is empty. If nothing is scheduled, say so.

## 📬 Emails that need you
Only the ones that matter (direct asks, deadlines, VIPs, replies awaited). For each: sender – subject –
the ask / suggested next step. Ignore newsletters, notifications and receipts.

## ✅ Top priorities
2–4 bullet points combining the above with known commitments from memory.

Use the memories to judge who/what is important.`;

async function recentEmails() {
  const seen = new Set<string>();
  const out: Pick<gm.EmailSummary, 'id' | 'from' | 'subject' | 'date' | 'snippet' | 'unread' | 'important'>[] = [];
  for (const [query, max_results] of [[IMPORTANT_QUERY, 15], [INBOX_QUERY, 25]] as const) {
    for (const e of await gm.searchEmails({ query, max_results })) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      out.push({ id: e.id, from: e.from, subject: e.subject, date: e.date, snippet: e.snippet, unread: e.unread, important: e.important });
    }
  }
  return out;
}

export async function buildBrief() {
  const tz = await cal.getTimezone();
  const [start, end] = todayRange(tz);
  const events = await cal.listEvents({ time_min: start, time_max: end, max_results: 50 });
  const emails = await recentEmails();
  const today = humanDate(tz);
  const user = `Today is ${today} (${tz}).\n\nMEMORIES:\n${memory.renderForPrompt()}\n\n` +
    `TODAY'S EVENTS:\n${JSON.stringify(events)}\n\nRECENT EMAILS:\n${JSON.stringify(emails)}`;
  const text = await llm.completeText(BRIEF_PROMPT, user);
  return { brief: `# Daily brief — ${today}\n\n${text.trim()}`, data: { events, emails }, today };
}

export async function runDailyBrief({ sendEmail = true, saveToChat = true } = {}): Promise<string> {
  const { brief, data, today } = await buildBrief();
  if (saveToChat) memory.saveMessage('default', 'assistant', brief, 'brief');
  if (sendEmail) {
    const to = config.briefEmailTo || (await gm.getMyEmail());
    const html = `<div style="font-family:sans-serif;max-width:640px">${await marked.parse(brief)}</div>`;
    await gm.sendEmail({ to, subject: `${BRIEF_SUBJECT_PREFIX} — ${today}`, body: brief, html_body: html });
  }
  try { // also feed what we saw into long-term memory
    await memory.curate(`Daily brief data:\n${JSON.stringify(data)}`, 'daily_brief', today);
  } catch (err) {
    console.error('[brief] memory update failed:', err);
  }
  return brief;
}

/** Pull upcoming events (7 days) + recent important mail into long-term memory. */
export async function syncMemory() {
  const events = await cal.listEvents({ max_results: 40 });
  const emails = await recentEmails();
  const info = `UPCOMING EVENTS (next 7 days):\n${JSON.stringify(events)}\n\nRECENT EMAILS:\n${JSON.stringify(emails)}`;
  return memory.curate(info, 'sync', humanDate(await cal.getTimezone()));
}
