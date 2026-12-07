"""Tool registry: OpenAI function schemas + dispatcher to the service functions."""
import json
import traceback

from googleapiclient.errors import HttpError

from . import calendar_service as cal
from . import gmail_service as gm
from . import memory

S = {"type": "string"}
I = {"type": "integer"}
B = {"type": "boolean"}
STR_LIST = {"type": "array", "items": {"type": "string"}}
DT = {"type": "string", "description": "ISO 8601, e.g. 2026-12-08T15:00:00 (user's timezone if no offset) or 2026-12-08 for all-day"}


def _tool(name, description, props=None, required=None):
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": props or {}, "required": required or []},
    }}


def _brief(send_email: bool = False) -> dict:
    from . import briefing  # local import to avoid a cycle
    return {"brief": briefing.run_daily_brief(send_email=send_email, save_to_chat=False)}


TOOLS = [
    # ---- Calendar ----
    _tool("list_events", "List calendar events in a time range (defaults to next 7 days). Use for 'what's on my calendar', finding an event id, or checking availability.",
          {"time_min": DT, "time_max": DT, "query": {**S, "description": "free-text filter"}, "max_results": I}),
    _tool("get_event", "Get full details of one calendar event.", {"event_id": S}, ["event_id"]),
    _tool("create_event", "Create a calendar event. Invites attendees by email.",
          {"summary": S, "start": DT, "end": DT, "description": S, "location": S,
           "attendees": {**STR_LIST, "description": "attendee emails"}, "add_google_meet": B},
          ["summary", "start", "end"]),
    _tool("update_event", "Update / reschedule an event. Only pass fields that change.",
          {"event_id": S, "summary": S, "start": DT, "end": DT, "description": S, "location": S,
           "add_attendees": STR_LIST, "remove_attendees": STR_LIST}, ["event_id"]),
    _tool("delete_event", "Delete (cancel) a calendar event. Notifies attendees.", {"event_id": S}, ["event_id"]),
    # ---- Gmail ----
    _tool("search_emails", "Search Gmail with Gmail query syntax (e.g. 'is:unread newer_than:1d', 'from:bob subject:invoice'). Returns metadata + snippet.",
          {"query": S, "max_results": I}),
    _tool("get_email", "Read the full body of one email by message id.", {"message_id": S}, ["message_id"]),
    _tool("send_email", "Send a new email. Only after the user confirmed recipients and content.",
          {"to": S, "subject": S, "body": S, "cc": S, "bcc": S}, ["to", "subject", "body"]),
    _tool("reply_to_email", "Reply in-thread to an email. Only after the user confirmed the content.",
          {"message_id": S, "body": S, "reply_all": B}, ["message_id", "body"]),
    _tool("create_draft", "Save an email as a Gmail draft (not sent).",
          {"to": S, "subject": S, "body": S, "cc": S}, ["to", "subject", "body"]),
    _tool("update_email", "Change an email's state.",
          {"message_id": S, "action": {"type": "string", "enum": list(gm._ACTIONS)}}, ["message_id", "action"]),
    _tool("trash_email", "Move an email to Trash.", {"message_id": S}, ["message_id"]),
    _tool("untrash_email", "Restore an email from Trash.", {"message_id": S}, ["message_id"]),
    # ---- Memory ----
    _tool("save_memory", "Explicitly remember a durable fact or user preference.",
          {"content": S, "category": {"type": "string", "enum": memory.CATEGORIES},
           "importance": {**I, "description": "1-5"}}, ["content"]),
    _tool("search_memory", "Search long-term memory (beyond what is in the prompt).", {"query": S}, ["query"]),
    _tool("delete_memory", "Forget a memory by id (when the user says it's wrong or to forget it).",
          {"memory_id": I}, ["memory_id"]),
    # ---- Brief ----
    _tool("generate_daily_brief", "Generate today's brief of the most important meetings and emails now.",
          {"send_email": {**B, "description": "also email it to the user"}}),
]

DISPATCH = {
    "list_events": cal.list_events,
    "get_event": cal.get_event,
    "create_event": cal.create_event,
    "update_event": cal.update_event,
    "delete_event": cal.delete_event,
    "search_emails": gm.search_emails,
    "get_email": gm.get_email,
    "send_email": gm.send_email,
    "reply_to_email": gm.reply_to_email,
    "create_draft": gm.create_draft,
    "update_email": gm.update_email,
    "trash_email": gm.trash_email,
    "untrash_email": gm.untrash_email,
    "save_memory": lambda content, category="other", importance=3: {
        "saved_id": memory.add_memory(content, category, importance, source="chat")},
    "search_memory": lambda query: memory.search_memories(query),
    "delete_memory": lambda memory_id: {"deleted": memory.delete_memory(memory_id)},
    "generate_daily_brief": _brief,
}

MAX_RESULT_CHARS = 12000


def execute(name: str, arguments: str | dict) -> str:
    """Run a tool and return a JSON string for the LLM. Errors are returned, not raised,
    so the model can recover (e.g. ask the user, retry with other args)."""
    fn = DISPATCH.get(name)
    if fn is None:
        return json.dumps({"error": f"unknown tool {name}"})
    try:
        args = json.loads(arguments) if isinstance(arguments, str) else (arguments or {})
        args = {k: v for k, v in args.items() if v is not None}
        result = fn(**args)
    except HttpError as e:
        result = {"error": f"Google API error {e.status_code}: {e.reason}"}
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        result = {"error": f"{type(e).__name__}: {e}"}
    text = memory.to_json(result)
    return text if len(text) <= MAX_RESULT_CHARS else text[:MAX_RESULT_CHARS] + "…[truncated]"
