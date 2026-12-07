/**
 * Long-term memory + chat history, stored in SQLite (Node's built-in node:sqlite).
 *
 * Two layers:
 * 1. `messages` - raw conversation log (short-term context for the LLM, plus daily briefs).
 * 2. `memories` - distilled facts (people, meetings, commitments, preferences, projects…).
 *    An LLM "memory curator" maintains them: after every user interaction, on a periodic
 *    Gmail/Calendar sync, and during the daily brief, it emits add / update / delete operations.
 *    The memory list is injected into the system prompt on every turn.
 *
 * node:sqlite is synchronous and Node is single-threaded, so writes never interleave.
 */
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import * as llm from './llm.js';

export const CATEGORIES = ['person', 'meeting', 'commitment', 'project', 'preference', 'email_thread', 'other'] as const;
const MAX_PROMPT_MEMORIES = 80;

export interface Memory {
  id: number; category: string; content: string; importance: number; source: string;
  created_at: string; updated_at: string;
}
export interface StoredMessage { id: number; session_id: string; role: 'user' | 'assistant'; kind: string; content: string; created_at: string }

let db: DatabaseSync | null = null;
const now = () => new Date().toISOString().slice(0, 19) + 'Z';
const clampImportance = (n: unknown) => Math.max(1, Math.min(Number(n) || 3, 5));
const validCategory = (c: unknown) => (CATEGORIES as readonly string[]).includes(String(c)) ? String(c) : 'other';

export function initDb(): DatabaseSync {
  if (db) return db;
  db = new DatabaseSync(config.dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL DEFAULT 'other',
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 3,
      source TEXT NOT NULL DEFAULT 'chat',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat',
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  return db;
}

// ---------- memories ----------

export function addMemory(content: string, category = 'other', importance = 3, source = 'chat'): number {
  const r = initDb().prepare(
    'INSERT INTO memories (category, content, importance, source, created_at, updated_at) VALUES (?,?,?,?,?,?)',
  ).run(validCategory(category), content.trim(), clampImportance(importance), source, now(), now());
  return Number(r.lastInsertRowid);
}

export function updateMemory(id: number, fields: { content?: string; importance?: number; category?: string }): boolean {
  const sets: string[] = [];
  const vals: (string | number)[] = [];
  if (fields.content) { sets.push('content=?'); vals.push(fields.content.trim()); }
  if (fields.importance !== undefined) { sets.push('importance=?'); vals.push(clampImportance(fields.importance)); }
  if (fields.category && (CATEGORIES as readonly string[]).includes(fields.category)) { sets.push('category=?'); vals.push(fields.category); }
  if (!sets.length) return false;
  sets.push('updated_at=?'); vals.push(now());
  return Number(initDb().prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id=?`).run(...vals, Number(id)).changes) > 0;
}

export function deleteMemory(id: number): boolean {
  return Number(initDb().prepare('DELETE FROM memories WHERE id=?').run(Number(id)).changes) > 0;
}

export function listMemories(limit = 500): Memory[] {
  return initDb().prepare('SELECT * FROM memories ORDER BY importance DESC, updated_at DESC LIMIT ?').all(limit) as unknown as Memory[];
}

export function searchMemories(query: string, limit = 20): Memory[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return listMemories(limit);
  const where = terms.map(() => 'lower(content) LIKE ?').join(' OR ');
  return initDb().prepare(`SELECT * FROM memories WHERE ${where} ORDER BY importance DESC, updated_at DESC LIMIT ?`)
    .all(...terms.map((t) => `%${t}%`), limit) as unknown as Memory[];
}

export function renderForPrompt(): string {
  const mems = listMemories(MAX_PROMPT_MEMORIES);
  if (!mems.length) return '(no memories yet)';
  return mems.map((m) => `[#${m.id}|${m.category}|imp ${m.importance}] ${m.content}`).join('\n');
}

// ---------- chat history ----------

export function saveMessage(sessionId: string, role: 'user' | 'assistant', content: string, kind = 'chat'): void {
  initDb().prepare('INSERT INTO messages (session_id, role, kind, content, created_at) VALUES (?,?,?,?,?)')
    .run(sessionId, role, kind, content, now());
}

export function getHistory(sessionId: string, limit = 50): StoredMessage[] {
  return initDb().prepare(
    'SELECT * FROM (SELECT * FROM messages WHERE session_id=? ORDER BY id DESC LIMIT ?) ORDER BY id',
  ).all(sessionId, limit) as unknown as StoredMessage[];
}

// ---------- small key/value store (e.g. date of last brief) ----------

export function getKv(key: string): string | null {
  const row = initDb().prepare('SELECT value FROM kv WHERE key=?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setKv(key: string, value: string): void {
  initDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

// ---------- LLM memory curator ----------

export const CURATOR_PROMPT = `You maintain the long-term memory of an executive assistant.
Given the CURRENT MEMORIES and NEW INFORMATION, return JSON with operations that keep memory
accurate, deduplicated and useful for future conversations and daily briefs:

{"add":    [{"category": one of ${JSON.stringify(CATEGORIES)}, "content": "...", "importance": 1-5}],
 "update": [{"id": <int>, "content": "...", "importance": 1-5}],
 "delete": [<int>, ...]}

Rules:
- Store durable, useful facts: who people are (role, company, relationship, email), upcoming
  important meetings and their purpose, commitments/deadlines/action items (who owes what by when),
  ongoing projects and their status, the user's stated preferences and instructions.
- Write each memory as one self-contained sentence with absolute dates (never "tomorrow").
- Prefer UPDATING an existing memory over adding a near-duplicate.
- DELETE memories that are now wrong, cancelled, completed, or past events with no lasting value.
- Ignore newsletters, promotions, OTPs, receipts and trivia. Never store passwords or codes.
- importance: 5 = critical (key exec, hard deadline), 1 = minor.
- If nothing should change, return {"add": [], "update": [], "delete": []}.`;

export interface MemoryOps {
  add?: { category?: string; content?: string; importance?: number }[];
  update?: { id?: number; content?: string; importance?: number; category?: string }[];
  delete?: number[];
}

export function applyOperations(ops: MemoryOps, source: string) {
  const stats = { added: 0, updated: 0, deleted: 0 };
  for (const item of Array.isArray(ops.add) ? ops.add : []) {
    if (item?.content) { addMemory(item.content, item.category, item.importance, source); stats.added++; }
  }
  for (const item of Array.isArray(ops.update) ? ops.update : []) {
    if (item?.id !== undefined && updateMemory(item.id, item)) stats.updated++;
  }
  for (const id of Array.isArray(ops.delete) ? ops.delete : []) {
    if (Number.isFinite(Number(id)) && deleteMemory(Number(id))) stats.deleted++;
  }
  return stats;
}

/** Ask the LLM what to remember / change / forget, then apply it. */
export async function curate(newInformation: string, source: string, today: string) {
  const user = `Today is ${today}.\n\nCURRENT MEMORIES:\n${renderForPrompt()}\n\n` +
    `NEW INFORMATION (${source}):\n${newInformation.slice(0, 15000)}`;
  const ops = (await llm.completeJson(CURATOR_PROMPT, user)) as MemoryOps;
  return applyOperations(ops, source);
}
