"""Gmail CRUD.

Create: send_email, reply_to_email, create_draft
Read:   search_emails, get_email
Update: update_email (mark read/unread, star, archive, important, labels)
Delete: trash_email / untrash_email
"""
import base64
import html
import re
from email.message import EmailMessage
from functools import lru_cache

from . import google_auth

MAX_BODY_CHARS = 6000


def _headers(msg: dict) -> dict:
    return {h["name"].lower(): h["value"] for h in msg.get("payload", {}).get("headers", [])}


def _decode(data: str) -> str:
    return base64.urlsafe_b64decode(data.encode()).decode("utf-8", errors="replace")


def _html_to_text(raw: str) -> str:
    raw = re.sub(r"(?is)<(script|style).*?</\1>", " ", raw)
    raw = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</tr>", "\n", raw)
    text = html.unescape(re.sub(r"<[^>]+>", " ", raw))
    return re.sub(r"[ \t]+", " ", re.sub(r"\n\s*\n+", "\n\n", text)).strip()


def extract_body(payload: dict) -> str:
    """Prefer text/plain; fall back to stripped text/html. Walks multipart trees."""
    plain, htm = [], []

    def walk(part):
        mime = part.get("mimeType", "")
        data = part.get("body", {}).get("data")
        if data and mime == "text/plain":
            plain.append(_decode(data))
        elif data and mime == "text/html":
            htm.append(_decode(data))
        for p in part.get("parts", []) or []:
            walk(p)

    walk(payload)
    if plain:
        return "\n".join(plain).strip()
    if htm:
        return _html_to_text("\n".join(htm))
    return ""


def summarize_message(msg: dict) -> dict:
    h = _headers(msg)
    labels = msg.get("labelIds", [])
    return {
        "id": msg["id"],
        "thread_id": msg.get("threadId"),
        "from": h.get("from", ""),
        "to": h.get("to", ""),
        "subject": h.get("subject", "(no subject)"),
        "date": h.get("date", ""),
        "snippet": html.unescape(msg.get("snippet", "")),
        "unread": "UNREAD" in labels,
        "important": "IMPORTANT" in labels,
        "starred": "STARRED" in labels,
        "labels": labels,
    }


@lru_cache(maxsize=1)
def get_my_email() -> str:
    return google_auth.gmail().users().getProfile(userId="me").execute()["emailAddress"]


def search_emails(query: str = "", max_results: int = 10) -> list[dict]:
    """`query` uses Gmail search syntax, e.g. 'is:unread newer_than:2d from:alice'."""
    svc = google_auth.gmail()
    max_results = max(1, min(int(max_results), 50))
    resp = svc.users().messages().list(userId="me", q=query, maxResults=max_results).execute()
    out = []
    for ref in resp.get("messages", []):
        msg = svc.users().messages().get(
            userId="me", id=ref["id"], format="metadata",
            metadataHeaders=["From", "To", "Subject", "Date"],
        ).execute()
        out.append(summarize_message(msg))
    return out


def get_email(message_id: str) -> dict:
    msg = google_auth.gmail().users().messages().get(userId="me", id=message_id, format="full").execute()
    data = summarize_message(msg)
    h = _headers(msg)
    data["cc"] = h.get("cc", "")
    body = extract_body(msg.get("payload", {}))
    data["body"] = body[:MAX_BODY_CHARS] + ("\n…[truncated]" if len(body) > MAX_BODY_CHARS else "")
    return data


def _build_mime(to, subject, body, cc=None, bcc=None, html_body=None) -> EmailMessage:
    m = EmailMessage()
    m["To"] = to
    m["From"] = get_my_email()
    m["Subject"] = subject
    if cc:
        m["Cc"] = cc
    if bcc:
        m["Bcc"] = bcc
    m.set_content(body)
    if html_body:
        m.add_alternative(html_body, subtype="html")
    return m


def _raw(m: EmailMessage) -> str:
    return base64.urlsafe_b64encode(m.as_bytes()).decode()


def send_email(to: str, subject: str, body: str, cc: str | None = None,
               bcc: str | None = None, html_body: str | None = None) -> dict:
    m = _build_mime(to, subject, body, cc, bcc, html_body)
    sent = google_auth.gmail().users().messages().send(userId="me", body={"raw": _raw(m)}).execute()
    return {"status": "sent", "id": sent["id"], "thread_id": sent.get("threadId")}


def reply_to_email(message_id: str, body: str, reply_all: bool = False) -> dict:
    svc = google_auth.gmail()
    orig = svc.users().messages().get(
        userId="me", id=message_id, format="metadata",
        metadataHeaders=["From", "Reply-To", "To", "Cc", "Subject", "Message-ID", "References"],
    ).execute()
    h = _headers(orig)
    to = h.get("reply-to") or h.get("from", "")
    cc = None
    if reply_all:
        me = get_my_email().lower()
        others = [a.strip() for a in (h.get("to", "") + "," + h.get("cc", "")).split(",")
                  if a.strip() and me not in a.lower()]
        cc = ", ".join(others) or None
    subject = h.get("subject", "")
    if not subject.lower().startswith("re:"):
        subject = "Re: " + subject
    m = _build_mime(to, subject, body, cc)
    if h.get("message-id"):
        m["In-Reply-To"] = h["message-id"]
        m["References"] = (h.get("references", "") + " " + h["message-id"]).strip()
    sent = svc.users().messages().send(
        userId="me", body={"raw": _raw(m), "threadId": orig["threadId"]}
    ).execute()
    return {"status": "sent", "id": sent["id"], "thread_id": sent.get("threadId"), "to": to}


def create_draft(to: str, subject: str, body: str, cc: str | None = None) -> dict:
    m = _build_mime(to, subject, body, cc)
    d = google_auth.gmail().users().drafts().create(userId="me", body={"message": {"raw": _raw(m)}}).execute()
    return {"status": "draft_created", "draft_id": d["id"]}


_ACTIONS = {
    "mark_read": ([], ["UNREAD"]),
    "mark_unread": (["UNREAD"], []),
    "star": (["STARRED"], []),
    "unstar": ([], ["STARRED"]),
    "archive": ([], ["INBOX"]),
    "move_to_inbox": (["INBOX"], []),
    "mark_important": (["IMPORTANT"], []),
    "mark_not_important": ([], ["IMPORTANT"]),
}


def update_email(message_id: str, action: str) -> dict:
    if action not in _ACTIONS:
        return {"error": f"Unknown action '{action}'. Valid: {sorted(_ACTIONS)}"}
    add, remove = _ACTIONS[action]
    google_auth.gmail().users().messages().modify(
        userId="me", id=message_id, body={"addLabelIds": add, "removeLabelIds": remove}
    ).execute()
    return {"status": "updated", "id": message_id, "action": action}


def trash_email(message_id: str) -> dict:
    google_auth.gmail().users().messages().trash(userId="me", id=message_id).execute()
    return {"status": "trashed", "id": message_id}


def untrash_email(message_id: str) -> dict:
    google_auth.gmail().users().messages().untrash(userId="me", id=message_id).execute()
    return {"status": "restored", "id": message_id}
