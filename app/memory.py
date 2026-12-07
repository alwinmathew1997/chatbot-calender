"""Long-term memory + chat history, stored in SQLite.

Two layers:
1. `messages`  - raw conversation log (short-term context for the LLM, plus daily briefs).
2. `memories`  - distilled facts (people, meetings, commitments, preferences, projects…).
   These are maintained by an LLM "memory curator" that, after every user interaction
   and on a periodic Gmail/Calendar sync, emits add / update / delete operations.
   The full memory list is injected into the system prompt on every turn.
"""
import json
import sqlite3
import threading
from datetime import datetime, timezone

from . import config, llm

CATEGORIES = ["person", "meeting", "commitment", "project", "preference", "email_thread", "other"]
MAX_PROMPT_MEMORIES = 80

_lock = threading.Lock()


def _conn() -> sqlite3.Connection:
    c = sqlite3.connect(config.DB_PATH, check_same_thread=False)
    c.row_factory = sqlite3.Row
    return c


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def init_db() -> None:
    with _lock, _conn() as c:
        c.executescript(
            """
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
            """
        )


# ---------- memories ----------

def add_memory(content: str, category: str = "other", importance: int = 3, source: str = "chat") -> int:
    category = category if category in CATEGORIES else "other"
    importance = max(1, min(int(importance), 5))
    with _lock, _conn() as c:
        cur = c.execute(
            "INSERT INTO memories (category, content, importance, source, created_at, updated_at)"
            " VALUES (?,?,?,?,?,?)",
            (category, content.strip(), importance, source, _now(), _now()),
        )
        return cur.lastrowid


def update_memory(memory_id: int, content: str | None = None, importance: int | None = None,
                  category: str | None = None) -> bool:
    sets, vals = [], []
    if content:
        sets.append("content=?"); vals.append(content.strip())
    if importance is not None:
        sets.append("importance=?"); vals.append(max(1, min(int(importance), 5)))
    if category in CATEGORIES:
        sets.append("category=?"); vals.append(category)
    if not sets:
        return False
    sets.append("updated_at=?"); vals.append(_now())
    with _lock, _conn() as c:
        return c.execute(f"UPDATE memories SET {', '.join(sets)} WHERE id=?", (*vals, int(memory_id))).rowcount > 0


def delete_memory(memory_id: int) -> bool:
    with _lock, _conn() as c:
        return c.execute("DELETE FROM memories WHERE id=?", (int(memory_id),)).rowcount > 0


def list_memories(limit: int = 500) -> list[dict]:
    with _conn() as c:
        rows = c.execute(
            "SELECT * FROM memories ORDER BY importance DESC, updated_at DESC LIMIT ?", (limit,)
        ).fetchall()
    return [dict(r) for r in rows]


def search_memories(query: str, limit: int = 20) -> list[dict]:
    terms = [t for t in query.lower().split() if t]
    if not terms:
        return list_memories(limit)
    where = " OR ".join("lower(content) LIKE ?" for _ in terms)
    with _conn() as c:
        rows = c.execute(
            f"SELECT * FROM memories WHERE {where} ORDER BY importance DESC, updated_at DESC LIMIT ?",
            (*[f"%{t}%" for t in terms], limit),
        ).fetchall()
    return [dict(r) for r in rows]


def render_for_prompt() -> str:
    mems = list_memories(MAX_PROMPT_MEMORIES)
    if not mems:
        return "(no memories yet)"
    return "\n".join(f"[#{m['id']}|{m['category']}|imp {m['importance']}] {m['content']}" for m in mems)


# ---------- chat history ----------

def save_message(session_id: str, role: str, content: str, kind: str = "chat") -> None:
    with _lock, _conn() as c:
        c.execute(
            "INSERT INTO messages (session_id, role, kind, content, created_at) VALUES (?,?,?,?,?)",
            (session_id, role, kind, content, _now()),
        )


def get_history(session_id: str, limit: int = 50) -> list[dict]:
    with _conn() as c:
        rows = c.execute(
            "SELECT * FROM (SELECT * FROM messages WHERE session_id=? ORDER BY id DESC LIMIT ?) ORDER BY id",
            (session_id, limit),
        ).fetchall()
    return [dict(r) for r in rows]


# ---------- LLM memory curator ----------

CURATOR_PROMPT = f"""You maintain the long-term memory of an executive assistant.
Given the CURRENT MEMORIES and NEW INFORMATION, return JSON with operations that keep memory
accurate, deduplicated and useful for future conversations and daily briefs:

{{"add":    [{{"category": one of {CATEGORIES}, "content": "...", "importance": 1-5}}],
  "update": [{{"id": <int>, "content": "...", "importance": 1-5}}],
  "delete": [<int>, ...]}}

Rules:
- Store durable, useful facts: who people are (role, company, relationship, email), upcoming
  important meetings and their purpose, commitments/deadlines/action items (who owes what by when),
  ongoing projects and their status, the user's stated preferences and instructions.
- Write each memory as one self-contained sentence with absolute dates (never "tomorrow").
- Prefer UPDATING an existing memory over adding a near-duplicate.
- DELETE memories that are now wrong, cancelled, completed, or past events with no lasting value.
- Ignore newsletters, promotions, OTPs, receipts and trivia. Never store passwords or codes.
- importance: 5 = critical (key exec, hard deadline), 1 = minor.
- If nothing should change, return {{"add": [], "update": [], "delete": []}}."""


def apply_operations(ops: dict, source: str) -> dict:
    stats = {"added": 0, "updated": 0, "deleted": 0}
    for item in ops.get("add", []) or []:
        if isinstance(item, dict) and item.get("content"):
            add_memory(item["content"], item.get("category", "other"), item.get("importance", 3), source)
            stats["added"] += 1
    for item in ops.get("update", []) or []:
        if isinstance(item, dict) and "id" in item:
            if update_memory(item["id"], item.get("content"), item.get("importance"), item.get("category")):
                stats["updated"] += 1
    for mid in ops.get("delete", []) or []:
        try:
            if delete_memory(int(mid)):
                stats["deleted"] += 1
        except (TypeError, ValueError):
            pass
    return stats


def curate(new_information: str, source: str, today: str) -> dict:
    """Ask the LLM what to remember / change / forget, then apply it."""
    user = (f"Today is {today}.\n\nCURRENT MEMORIES:\n{render_for_prompt()}\n\n"
            f"NEW INFORMATION ({source}):\n{new_information[:15000]}")
    ops = llm.complete_json(CURATOR_PROMPT, user)
    return apply_operations(ops, source)


def to_json(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, default=str)
