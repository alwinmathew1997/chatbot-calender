"""Daily 9 AM brief + periodic Gmail/Calendar -> memory sync."""
from datetime import datetime, time, timedelta

import markdown as md

from . import calendar_service as cal
from . import gmail_service as gm
from . import config, llm, memory

BRIEF_SUBJECT_PREFIX = "[Exec Assistant] Daily Brief"
INBOX_QUERY = ('in:inbox newer_than:1d -category:promotions -category:social -category:forums '
               f'-subject:"{BRIEF_SUBJECT_PREFIX}"')
IMPORTANT_QUERY = f'is:unread is:important newer_than:3d -subject:"{BRIEF_SUBJECT_PREFIX}"'

BRIEF_PROMPT = """You are an executive assistant writing the user's morning brief. Be brief and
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

Use the memories to judge who/what is important."""


def _today_range() -> tuple[str, str]:
    today = cal.now().date()
    start = datetime.combine(today, time.min, tzinfo=cal.tz())
    return start.isoformat(), (start + timedelta(days=1)).isoformat()


def _recent_emails() -> list[dict]:
    seen, out = set(), []
    for q, n in ((IMPORTANT_QUERY, 15), (INBOX_QUERY, 25)):
        for e in gm.search_emails(q, n):
            if e["id"] not in seen:
                seen.add(e["id"]); out.append(e)
    return out


def _compact_emails(emails: list[dict]) -> list[dict]:
    keys = ("id", "from", "subject", "date", "snippet", "unread", "important")
    return [{k: e[k] for k in keys} for e in emails]


def build_brief() -> tuple[str, dict]:
    start, end = _today_range()
    events = cal.list_events(start, end, max_results=50)
    emails = _compact_emails(_recent_emails())
    today = cal.now().strftime("%A %d %B %Y")
    user = (f"Today is {today} ({cal.get_timezone()}).\n\nMEMORIES:\n{memory.render_for_prompt()}\n\n"
            f"TODAY'S EVENTS:\n{memory.to_json(events)}\n\nRECENT EMAILS:\n{memory.to_json(emails)}")
    text = llm.complete_text(BRIEF_PROMPT, user)
    return f"# Daily brief — {today}\n\n{text.strip()}", {"events": events, "emails": emails}


def run_daily_brief(send_email: bool = True, save_to_chat: bool = True) -> str:
    brief, data = build_brief()
    if save_to_chat:
        memory.save_message("default", "assistant", brief, kind="brief")
    if send_email:
        to = config.BRIEF_EMAIL_TO or gm.get_my_email()
        html = md.markdown(brief, extensions=["sane_lists"])
        gm.send_email(to, f"{BRIEF_SUBJECT_PREFIX} — {cal.now():%a %d %b}", brief,
                      html_body=f"<div style='font-family:sans-serif;max-width:640px'>{html}</div>")
    try:  # also feed what we saw into long-term memory
        memory.curate(f"Daily brief data:\n{memory.to_json(data)}", source="daily_brief",
                      today=cal.now().strftime("%A %d %B %Y"))
    except Exception as e:  # noqa: BLE001
        print(f"[brief] memory update failed: {e}")
    return brief


def sync_memory() -> dict:
    """Pull upcoming events (7 days) + recent important mail into long-term memory."""
    events = cal.list_events(max_results=40)
    emails = _compact_emails(_recent_emails())
    info = f"UPCOMING EVENTS (next 7 days):\n{memory.to_json(events)}\n\nRECENT EMAILS:\n{memory.to_json(emails)}"
    return memory.curate(info, source="sync", today=cal.now().strftime("%A %d %B %Y"))
