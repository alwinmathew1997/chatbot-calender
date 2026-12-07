/**
 * Gmail CRUD.
 *
 * Create: sendEmail, replyToEmail, createDraft
 * Read:   searchEmails, getEmail
 * Update: updateEmail (mark read/unread, star, archive, important)
 * Delete: trashEmail / untrashEmail
 *
 * Tool functions take one snake_case args object (exactly what the LLM sends).
 */
import crypto from 'node:crypto';
import type { gmail_v1 } from 'googleapis';
import { gmailApi } from './googleAuth.js';

const MAX_BODY_CHARS = 6000;

type Message = gmail_v1.Schema$Message;
type Part = gmail_v1.Schema$MessagePart;

export interface EmailSummary {
  id: string; thread_id: string; from: string; to: string; subject: string; date: string;
  snippet: string; unread: boolean; important: boolean; starred: boolean; labels: string[];
}

export function headersOf(msg: Message): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of msg.payload?.headers ?? []) if (h.name) out[h.name.toLowerCase()] = h.value ?? '';
  return out;
}

const decode = (data: string) => Buffer.from(data, 'base64url').toString('utf8');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function unescapeHtml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(raw: string): string {
  let s = raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, '\n');
  s = unescapeHtml(s.replace(/<[^>]+>/g, ' '));
  return s.replace(/\n\s*\n+/g, '\n\n').replace(/[ \t]+/g, ' ').trim();
}

/** Prefer text/plain; fall back to stripped text/html. Walks multipart trees. */
export function extractBody(payload: Part | undefined): string {
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (part: Part) => {
    const data = part.body?.data;
    if (data && part.mimeType === 'text/plain') plain.push(decode(data));
    else if (data && part.mimeType === 'text/html') html.push(decode(data));
    for (const p of part.parts ?? []) walk(p);
  };
  if (payload) walk(payload);
  if (plain.length) return plain.join('\n').trim();
  if (html.length) return htmlToText(html.join('\n'));
  return '';
}

export function summarizeMessage(msg: Message): EmailSummary {
  const h = headersOf(msg);
  const labels = msg.labelIds ?? [];
  return {
    id: msg.id ?? '',
    thread_id: msg.threadId ?? '',
    from: h.from ?? '',
    to: h.to ?? '',
    subject: h.subject || '(no subject)',
    date: h.date ?? '',
    snippet: unescapeHtml(msg.snippet ?? ''),
    unread: labels.includes('UNREAD'),
    important: labels.includes('IMPORTANT'),
    starred: labels.includes('STARRED'),
    labels,
  };
}

let myEmail: string | null = null;
export async function getMyEmail(): Promise<string> {
  if (!myEmail) {
    const res = await (await gmailApi()).users.getProfile({ userId: 'me' });
    myEmail = res.data.emailAddress ?? '';
  }
  return myEmail;
}

/** `query` uses Gmail search syntax, e.g. 'is:unread newer_than:2d from:alice'. */
export async function searchEmails({ query = '', max_results = 10 }: { query?: string; max_results?: number } = {}): Promise<EmailSummary[]> {
  const api = await gmailApi();
  const maxResults = Math.max(1, Math.min(Number(max_results) || 10, 50));
  const list = await api.users.messages.list({ userId: 'me', q: query, maxResults });
  const refs = list.data.messages ?? [];
  const msgs = await Promise.all(refs.map((r) => api.users.messages.get({
    userId: 'me', id: r.id!, format: 'metadata', metadataHeaders: ['From', 'To', 'Subject', 'Date'],
  })));
  return msgs.map((m) => summarizeMessage(m.data));
}

export async function getEmail({ message_id }: { message_id: string }) {
  const res = await (await gmailApi()).users.messages.get({ userId: 'me', id: message_id, format: 'full' });
  const body = extractBody(res.data.payload);
  return {
    ...summarizeMessage(res.data),
    cc: headersOf(res.data).cc ?? '',
    body: body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS)}\n…[truncated]` : body,
  };
}

// ---------- MIME ----------

const encodeHeader = (v: string) => (/^[\x00-\x7F]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v).toString('base64')}?=`);
const b64Lines = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');

export interface MimeInput {
  from: string; to: string; subject: string; body: string;
  cc?: string; bcc?: string; html?: string; inReplyTo?: string; references?: string;
}

/** Build an RFC 2822 message (UTF-8, base64 parts; multipart/alternative when HTML is given). */
export function buildMime(o: MimeInput): string {
  const headers = [`From: ${o.from}`, `To: ${o.to}`];
  if (o.cc) headers.push(`Cc: ${o.cc}`);
  if (o.bcc) headers.push(`Bcc: ${o.bcc}`);
  headers.push(`Subject: ${encodeHeader(o.subject)}`);
  if (o.inReplyTo) headers.push(`In-Reply-To: ${o.inReplyTo}`);
  if (o.references) headers.push(`References: ${o.references}`);
  headers.push('MIME-Version: 1.0');

  const textPart = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Lines(o.body)];
  let body: string;
  if (o.html) {
    const b = `b_${crypto.randomBytes(8).toString('hex')}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${b}"`);
    body = [`--${b}`, ...textPart, `--${b}`, 'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64', '', b64Lines(o.html), `--${b}--`, ''].join('\r\n');
  } else {
    headers.push(textPart[0], textPart[1]);
    body = textPart[3];
  }
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

const toRaw = (mime: string) => Buffer.from(mime, 'utf8').toString('base64url');

// ---------- Create ----------

export async function sendEmail(a: { to: string; subject: string; body: string; cc?: string; bcc?: string; html_body?: string }) {
  const raw = toRaw(buildMime({ from: await getMyEmail(), to: a.to, subject: a.subject, body: a.body, cc: a.cc, bcc: a.bcc, html: a.html_body }));
  const res = await (await gmailApi()).users.messages.send({ userId: 'me', requestBody: { raw } });
  return { status: 'sent', id: res.data.id, thread_id: res.data.threadId };
}

export async function replyToEmail({ message_id, body, reply_all = false }: { message_id: string; body: string; reply_all?: boolean }) {
  const api = await gmailApi();
  const orig = await api.users.messages.get({
    userId: 'me', id: message_id, format: 'metadata',
    metadataHeaders: ['From', 'Reply-To', 'To', 'Cc', 'Subject', 'Message-ID', 'References'],
  });
  const h = headersOf(orig.data);
  const me = await getMyEmail();
  const to = h['reply-to'] || h.from || '';
  let cc: string | undefined;
  if (reply_all) {
    const others = `${h.to ?? ''},${h.cc ?? ''}`.split(',').map((s) => s.trim())
      .filter((s) => s && !s.toLowerCase().includes(me.toLowerCase()));
    cc = others.join(', ') || undefined;
  }
  let subject = h.subject ?? '';
  if (!subject.toLowerCase().startsWith('re:')) subject = `Re: ${subject}`;
  const msgId = h['message-id'];
  const raw = toRaw(buildMime({
    from: me, to, cc, subject, body,
    inReplyTo: msgId, references: msgId ? `${h.references ?? ''} ${msgId}`.trim() : undefined,
  }));
  const res = await api.users.messages.send({ userId: 'me', requestBody: { raw, threadId: orig.data.threadId } });
  return { status: 'sent', id: res.data.id, thread_id: res.data.threadId, to };
}

export async function createDraft(a: { to: string; subject: string; body: string; cc?: string }) {
  const raw = toRaw(buildMime({ from: await getMyEmail(), to: a.to, subject: a.subject, body: a.body, cc: a.cc }));
  const res = await (await gmailApi()).users.drafts.create({ userId: 'me', requestBody: { message: { raw } } });
  return { status: 'draft_created', draft_id: res.data.id };
}

// ---------- Update / Delete ----------

export const EMAIL_ACTIONS: Record<string, { add: string[]; remove: string[] }> = {
  mark_read: { add: [], remove: ['UNREAD'] },
  mark_unread: { add: ['UNREAD'], remove: [] },
  star: { add: ['STARRED'], remove: [] },
  unstar: { add: [], remove: ['STARRED'] },
  archive: { add: [], remove: ['INBOX'] },
  move_to_inbox: { add: ['INBOX'], remove: [] },
  mark_important: { add: ['IMPORTANT'], remove: [] },
  mark_not_important: { add: [], remove: ['IMPORTANT'] },
};

export async function updateEmail({ message_id, action }: { message_id: string; action: string }) {
  const a = EMAIL_ACTIONS[action];
  if (!a) return { error: `Unknown action '${action}'. Valid: ${Object.keys(EMAIL_ACTIONS).join(', ')}` };
  await (await gmailApi()).users.messages.modify({
    userId: 'me', id: message_id, requestBody: { addLabelIds: a.add, removeLabelIds: a.remove },
  });
  return { status: 'updated', id: message_id, action };
}

export async function trashEmail({ message_id }: { message_id: string }) {
  await (await gmailApi()).users.messages.trash({ userId: 'me', id: message_id });
  return { status: 'trashed', id: message_id };
}

export async function untrashEmail({ message_id }: { message_id: string }) {
  await (await gmailApi()).users.messages.untrash({ userId: 'me', id: message_id });
  return { status: 'restored', id: message_id };
}
