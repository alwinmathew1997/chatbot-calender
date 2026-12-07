# Atlas: AI Executive Assistant for Gmail + Google Calendar

A locally run chatbot that manages your Google Calendar and Gmail in natural language,
sends a daily brief at 9:00 AM, and keeps a long-term memory that is updated after every interaction.

**Stack:** Python · FastAPI · OpenAI tool calling (`gpt-4o-mini` by default) · Google Gmail/Calendar APIs · SQLite · APScheduler

---

## 1. Setup (about 10 minutes)

### a) Google Cloud credentials
1. Open https://console.cloud.google.com/ and create a project.
2. **APIs & Services → Library**: enable **Gmail API** and **Google Calendar API**.
3. **OAuth consent screen**: choose *External*, fill in the app name, and add your Gmail address under **Test users**.
4. **Credentials → Create credentials → OAuth client ID → Desktop app**. Download the JSON
   and save it as `credentials.json` in the project root.

### b) Install and configure
```bash
# requires uv (https://docs.astral.sh/uv/): brew install uv
uv sync
cp .env.example .env          # then put your OPENAI_API_KEY in .env
uv run python -m app.auth     # opens the browser for Google sign-in and creates token.json
```

### c) Run
```bash
uv run uvicorn app.main:app --reload
```
Open http://localhost:8000.

Tests (no real accounts needed; OpenAI and Google are faked): `uv run pytest`

---

## 2. What it can do

| Area | Create | Read | Update | Delete |
|---|---|---|---|---|
| **Calendar** | `create_event` (attendees, Google Meet) | `list_events`, `get_event` | `update_event` (reschedule, rename, add or remove attendees) | `delete_event` |
| **Gmail** | `send_email`, `reply_to_email`, `create_draft` | `search_emails` (Gmail query syntax), `get_email` | `update_email` (read/unread, star, archive, important) | `trash_email` / `untrash_email` |
| **Memory** | `save_memory` | `search_memory` | (automatic curator) | `delete_memory` |

Example prompts:
- "What's on my calendar tomorrow?"
- "Move my 3pm with Priya to Thursday at the same time."
- "Find the latest email from the Acme team and draft a reply saying we'll send the deck Friday."
- "Archive all the unread newsletters from today."
- "Remember that I never take meetings before 10am."

For safety, the assistant **shows a preview and asks for confirmation** before it sends email, deletes or trashes anything, or invites other people to an event.

---

## 3. How it works

```
 Browser (app/static/index.html)
    │  POST /api/chat
    ▼
 FastAPI (app/main.py) ──────────────── APScheduler
    │                                    ├─ 09:00 daily  → briefing.run_daily_brief()
    ▼                                    └─ every 2h     → briefing.sync_memory()
 Agent loop (app/agent.py)
    │ system prompt = rules + date/time/timezone + user email + ALL long-term memories
    │ + last 20 chat messages + new user message
    ▼
 OpenAI chat.completions (tools=…) ◄────────┐
    │ tool_calls?                            │ tool results (JSON)
    ▼                                        │
 tools.execute() (app/tools.py) ─────────────┘
    ├─ calendar_service.py → Google Calendar API
    ├─ gmail_service.py    → Gmail API
    └─ memory.py           → SQLite
    │ final text reply → saved to chat history → returned to UI
    ▼
 Background task: memory curator (memory.curate)
```

### Agent loop (`app/agent.py`)
1. Build the system prompt: persona, rules (resolve relative dates, confirm risky actions, never invent ids),
   current time in the user's timezone, and the memory list.
2. Call the LLM with the 17 tool schemas from `tools.py`.
3. If the model asks for tools, run each one, append the JSON result as a `tool` message, and call the model again.
   This repeats up to 8 rounds, so multi-step requests work, for example *find the event → get its id → reschedule it*.
4. Tool errors (such as a Google 404) are returned to the model as `{"error": …}` instead of crashing,
   so the model can recover or ask the user.

### Memory (`app/memory.py`)
There are two layers, both in SQLite (`data/assistant.db`):
- **Short-term:** the `messages` table holds the chat log. The last 20 messages go into each request.
- **Long-term:** the `memories` table holds distilled facts, each with a *category* (person, meeting, commitment,
  project, preference, email_thread) and an *importance* from 1 to 5.

An **LLM memory curator** keeps long-term memory up to date. It receives the current memories plus new
information and returns JSON operations: `add`, `update` or `delete`. It prefers updating over duplicating,
removes facts that are stale or cancelled, and skips newsletters and OTPs. The curator runs:
- **after every chat interaction**, as a background task so the reply is not delayed. Its input is the
  exchange plus any Gmail or Calendar data the tools returned during that turn;
- **every 2 hours**, on upcoming events (7 days) and recent important email (`sync_memory`);
- **during the daily brief**, on that day's events and emails.

The memories are injected into every system prompt, which is how the bot "knows" that Priya is the CFO
or that you prefer morning meetings. The UI side panel shows the memories live, and you can delete any of them.

### Daily brief (`app/briefing.py`)
At 09:00 in your timezone, APScheduler runs `run_daily_brief()`:
1. It fetches **today's events** and **emails**: unread important mail from the last 3 days, plus inbox mail
   from the last 24 hours with promotions and social filtered out.
2. The LLM ranks them using the memories and writes a short brief with three sections:
   key meetings, emails that need you, and top priorities.
3. The brief is **emailed to you** (HTML, subject `[Exec Assistant] Daily Brief …`, which is excluded from
   future briefs) and **posted in the chat**.
4. The same data is fed to the memory curator.

Use the **"Run daily brief now"** button (or `POST /api/brief/run`) to demo it at any time.
If the laptop was asleep at 9:00, the job still runs if the server comes back within an hour (`misfire_grace_time`).

### Timezone
The timezone comes from `TIMEZONE` in `.env`, then your Google Calendar setting, then the machine's timezone.
The prompt, the date parsing and the scheduler all use it.

---

## 4. Project layout
```
app/
  main.py              FastAPI routes + scheduler wiring
  agent.py             system prompt + tool-calling loop + post-turn memory update
  tools.py             OpenAI tool schemas and dispatcher
  gmail_service.py     Gmail CRUD
  calendar_service.py  Calendar CRUD + timezone handling
  memory.py            SQLite store + LLM memory curator
  briefing.py          daily brief + periodic memory sync
  llm.py               OpenAI client wrapper
  google_auth.py       OAuth installed-app flow, token refresh
  auth.py              `python -m app.auth` one-time sign-in
  static/index.html    chat UI
tests/test_core.py     unit and integration tests with fakes
```

## 5. API
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/chat` `{message}` | Chat with the assistant |
| GET | `/api/history` | Chat log, including briefs |
| GET / DELETE | `/api/memories[/{id}]` | View or forget memories |
| POST | `/api/brief/run?send_email=true` | Generate the brief now |
| POST | `/api/memory/sync` | Sync Gmail and Calendar into memory now |
| GET | `/api/status` | Connection status and next brief time |

## 6. Limitations and next steps
- The 9 AM brief only runs while the server is running. For always-on use, deploy it or run it under `launchd`/`systemd`.
- Single user, single chat session. OAuth tokens are stored locally in `token.json`.
- Memory search is keyword-based. With many memories, switch to embeddings (vector search) and send only the relevant memories.
