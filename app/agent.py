"""The assistant's reasoning loop (OpenAI tool calling).

Per user message:
  1. Build the system prompt: role + rules + current date/time + user's email + long-term memories.
  2. Add recent chat history + the new message.
  3. Loop: call the LLM; if it requests tool calls, execute them against Gmail/Calendar/memory
     and feed the results back; stop when it answers in plain text.
  4. Persist the exchange, then (in the background) let the memory curator update long-term
     memory from the exchange and any Gmail/Calendar data the tools returned.
"""
from . import calendar_service as cal
from . import config, gmail_service, llm, memory, tools

SYSTEM_PROMPT = """You are {name}, a sharp, proactive executive assistant with access to the user's
Gmail and Google Calendar through tools. You can create, read, update and delete calendar events and
emails, and you have a long-term memory.

Current date/time: {now} ({tz}). User's email: {email}.

Rules:
- Use tools to get real data; never invent events, emails, ids or addresses.
- Resolve relative dates ("tomorrow 3pm", "next Monday") into absolute ISO datetimes in the user's
  timezone. Default meeting length is 30 minutes unless stated.
- To act on an existing item, first find it (list_events / search_emails) to get its id.
- CONFIRM before irreversible or outward-facing actions: sending/replying to email, deleting or
  trashing, and creating/updating events that invite other people. Show a short preview
  (recipients, subject, body or time) and ask "Shall I go ahead?". If the user already explicitly
  confirmed, proceed.
- If a person's email is unknown, check memory and recent emails before asking.
- Use the memories below to personalise answers (people, preferences, commitments). Save new durable
  facts with save_memory when the user states preferences or important information.
- Be concise; use short markdown lists. Show times in the user's timezone, e.g. "Tue 8 Dec, 3:00 PM".

Long-term memories:
{memories}
"""

ASSISTANT_NAME = "Atlas"


def _user_email() -> str:
    try:
        return gmail_service.get_my_email()
    except Exception:
        return "unknown (Google not connected)"


def build_system_prompt() -> str:
    now = cal.now()
    return SYSTEM_PROMPT.format(
        name=ASSISTANT_NAME,
        now=now.strftime("%A %d %B %Y, %H:%M"),
        tz=cal.get_timezone(),
        email=_user_email(),
        memories=memory.render_for_prompt(),
    )


def _history_messages(session_id: str) -> list[dict]:
    out = []
    for m in memory.get_history(session_id, config.HISTORY_TURNS):
        content = m["content"] if m["kind"] == "chat" else f"[Daily brief sent {m['created_at']}]\n{m['content']}"
        out.append({"role": m["role"], "content": content})
    return out


def run_turn(session_id: str, user_message: str) -> dict:
    messages = [{"role": "system", "content": build_system_prompt()},
                *_history_messages(session_id),
                {"role": "user", "content": user_message}]
    trace: list[dict] = []
    reply = None

    for _ in range(config.MAX_TOOL_ROUNDS):
        msg = llm.chat(messages, tools.TOOLS)
        if not msg.tool_calls:
            reply = msg.content or ""
            break
        messages.append({
            "role": "assistant", "content": msg.content,
            "tool_calls": [{"id": tc.id, "type": "function",
                            "function": {"name": tc.function.name, "arguments": tc.function.arguments}}
                           for tc in msg.tool_calls],
        })
        for tc in msg.tool_calls:
            result = tools.execute(tc.function.name, tc.function.arguments)
            trace.append({"tool": tc.function.name, "args": tc.function.arguments, "result": result})
            messages.append({"role": "tool", "tool_call_id": tc.id, "content": result})
    if reply is None:
        reply = "I hit my step limit while working on that. Could you narrow the request?"

    memory.save_message(session_id, "user", user_message)
    memory.save_message(session_id, "assistant", reply)
    return {"reply": reply, "tool_calls": trace}


def update_memory_from_turn(user_message: str, reply: str, trace: list[dict]) -> dict:
    """Runs after every interaction (background task)."""
    tool_data = "\n".join(f"- {t['tool']}({t['args']}) -> {t['result'][:2500]}" for t in trace
                          if not t["tool"].endswith("memory"))
    info = f"USER: {user_message}\nASSISTANT: {reply}\n\nGMAIL/CALENDAR DATA SEEN THIS TURN:\n{tool_data or '(none)'}"
    return memory.curate(info, source="chat", today=cal.now().strftime("%A %d %B %Y"))
