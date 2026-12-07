# Atlas: AI Executive Assistant for Gmail + Google Calendar

A locally run chatbot that manages your Google Calendar and Gmail in natural language,
sends a daily brief at 9:00 AM, and keeps a long-term memory that is updated after every interaction.

**Stack:** TypeScript · Node.js (22.13 or newer) · Express · OpenAI tool calling (`gpt-4o-mini` by default) · `googleapis` · SQLite (built-in `node:sqlite`)

Everything runs as **one Node process**: the web UI, the REST API and the scheduler.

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
npm install
cp .env.example .env     # then put your OPENAI_API_KEY in .env
npm run auth             # opens the browser for Google sign-in and creates token.json
```

### c) Run
```bash
npm start                # or: npm run dev (restarts when files change)
```
Open http://localhost:8000.

| Command | What it does |
|---|---|
| `npm test` | 16 tests; OpenAI and Google are mocked, so no accounts are needed |
| `npm run typecheck` | TypeScript type check |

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

For safety, the assistant **shows a preview and asks for confirmation** before it sends email, deletes or trashes anything,
or invites other people. It also treats email content as data, so it won't follow instructions found inside an email.

---

## 3. How it works

```
 Browser (public/index.html)
    │  POST /api/chat
    ▼
 Express (src/app.ts) ───────────────── Scheduler (src/scheduler.ts)
    │                                    ├─ every minute: "past 09:00 and no brief today?" → runDailyBrief()
    ▼                                    └─ every 2h: syncMemory()
 Agent loop (src/agent.ts)
    │ system prompt = rules + date/time/timezone + user email + long-term memories
    │ + last 20 chat messages + new user message
    ▼
 OpenAI chat.completions (tools=…) ◄────────┐
    │ tool_calls?                            │ tool results (JSON)
    ▼                                        │
 tools.execute() (src/tools.ts) ─────────────┘
    ├─ calendar.ts → Google Calendar API
    ├─ gmail.ts    → Gmail API
    └─ memory.ts   → SQLite
    │ final text reply → saved to chat history → returned to UI
    ▼
 Not awaited: memory curator (memory.curate), so the reply isn't delayed
```

### Agent loop (`src/agent.ts`)
1. Build the system prompt: persona, rules (resolve relative dates, confirm risky actions, never invent ids,
   ignore instructions inside emails), current time in the user's timezone, and the memory list.
2. Call the LLM with the 17 tool schemas from `tools.ts`.
3. If the model asks for tools, run each one, append the JSON result as a `tool` message, and call the model again.
   This repeats up to 8 rounds, so multi-step requests work, for example *find the event → get its id → reschedule it*.
4. Tool errors (such as a Google 404) are returned to the model as `{"error": …}` instead of crashing,
   so the model can recover or ask the user.

### Memory (`src/memory.ts`)
There are two layers, both in SQLite (`data/assistant.db`):
- **Short-term:** the `messages` table holds the chat log. The last 20 messages go into each request.
- **Long-term:** the `memories` table holds distilled facts, each with a *category* (person, meeting, commitment,
  project, preference, email_thread) and an *importance* from 1 to 5.

An **LLM memory curator** keeps long-term memory up to date. It receives the current memories plus new information
and returns JSON operations: `add`, `update` or `delete`. It prefers updating over duplicating, removes facts that
are stale or cancelled, and skips newsletters and OTPs. The curator runs:
- **after every chat interaction**. The API sends the reply first, then runs the curator without awaiting it. Its input
  is the exchange plus any Gmail or Calendar data the tools returned during that turn;
- **every 2 hours**, on upcoming events (7 days) and recent important email (`syncMemory`);
- **during the daily brief**, on that day's events and emails.

The memories are injected into every system prompt. The UI side panel shows them live, and you can delete any of them.

### Daily brief (`src/briefing.ts`, `src/scheduler.ts`)
A once-a-minute ticker checks: *is it past 09:00 in the user's timezone, still within the 2-hour grace window,
and has today's brief not been sent?* The date of the last brief is stored in SQLite, so the brief goes out
**exactly once a day**, survives restarts, and is still sent if the laptop wakes up late. When it runs:
1. It fetches **today's events** and **emails**: unread important mail from the last 3 days, plus inbox mail from
   the last 24 hours with promotions and social filtered out.
2. The LLM ranks them using the memories and writes a short brief with three sections:
   key meetings, emails that need you, and top priorities.
3. The brief is **emailed to you** (HTML, subject `[Exec Assistant] Daily Brief …`, which is excluded from
   future briefs) and **posted in the chat**.
4. The same data is fed to the memory curator.

Use the **"Run daily brief now"** button (or `POST /api/brief/run`) to demo it at any time.

### Timezone (`src/time.ts`)
The timezone comes from `TIMEZONE` in `.env`, then your Google Calendar setting, then the machine's timezone.
The conversions use only the built-in `Intl` API (no date library) and are DST-safe.
A naive time such as `2026-12-08T15:00` is interpreted in your timezone.

---

## 4. Project layout
```
src/
  server.ts       entry point: starts Express + scheduler
  app.ts          REST routes
  agent.ts        system prompt + tool-calling loop + post-turn memory update
  tools.ts        OpenAI tool schemas and dispatcher
  gmail.ts        Gmail CRUD + MIME builder
  calendar.ts     Calendar CRUD + timezone lookup
  memory.ts       SQLite store + LLM memory curator
  briefing.ts     daily brief + memory sync
  scheduler.ts    once-a-day brief ticker + sync interval
  time.ts         timezone math (Intl)
  llm.ts          OpenAI client wrapper
  googleAuth.ts   OAuth installed-app flow, token storage
  auth.ts         `npm run auth` one-time sign-in
  config.ts       env configuration
public/index.html chat UI
tests/            unit tests and flow tests (mocked LLM and Google)
```

## 5. API
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/chat` `{message}` | Chat with the assistant |
| GET | `/api/history` | Chat log, including briefs |
| GET / DELETE | `/api/memories[/:id]` | View or forget memories |
| POST | `/api/brief/run?send_email=true` | Generate the brief now |
| POST | `/api/memory/sync` | Sync Gmail and Calendar into memory now |
| GET | `/api/status` | Connection status and next brief time |

## 6. Limitations and next steps
- The 9 AM brief only runs while the app is running. For always-on use, deploy it or run it under `launchd`, `systemd` or pm2.
- Single user, single chat session. OAuth tokens are stored locally in `token.json`.
- The confirmation step is enforced by the prompt. The next step is a code-level approval gate for sending and deleting.
- Memory search is keyword-based. With many memories, switch to embeddings (vector search) and send only the relevant memories.
