"""Google Calendar CRUD.

Create: create_event   Read: list_events, get_event
Update: update_event   Delete: delete_event
"""
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from . import config, google_auth


_tz_cache: str | None = None


def get_timezone() -> str:
    """Configured TIMEZONE, else the Google Calendar setting (cached only on success), else UTC."""
    global _tz_cache
    if config.TIMEZONE:
        return config.TIMEZONE
    if _tz_cache:
        return _tz_cache
    try:
        _tz_cache = google_auth.calendar().settings().get(setting="timezone").execute()["value"]
        return _tz_cache
    except Exception:
        return _system_timezone()


def _system_timezone() -> str:
    """IANA name of the machine's timezone (macOS/Linux), else UTC."""
    import os
    path = os.path.realpath("/etc/localtime")
    return path.split("zoneinfo/", 1)[1] if "zoneinfo/" in path else "UTC"


def tz() -> ZoneInfo:
    return ZoneInfo(get_timezone())


def now() -> datetime:
    return datetime.now(tz())


def to_rfc3339(value: str) -> str:
    """Accept 'YYYY-MM-DD' or ISO datetime (naive => user's timezone) and return RFC3339."""
    if len(value) == 10:
        dt = datetime.combine(date.fromisoformat(value), time.min)
    else:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz())
    return dt.isoformat()


def _time_field(value: str) -> dict:
    """Calendar start/end object. Date-only => all-day event."""
    if len(value) == 10:
        return {"date": value}
    return {"dateTime": to_rfc3339(value), "timeZone": get_timezone()}


def simplify_event(ev: dict) -> dict:
    start, end = ev.get("start", {}), ev.get("end", {})
    return {
        "id": ev["id"],
        "summary": ev.get("summary", "(no title)"),
        "start": start.get("dateTime") or start.get("date"),
        "end": end.get("dateTime") or end.get("date"),
        "all_day": "date" in start,
        "location": ev.get("location", ""),
        "description": (ev.get("description") or "")[:1000],
        "organizer": ev.get("organizer", {}).get("email", ""),
        "attendees": [
            {"email": a.get("email"), "response": a.get("responseStatus")}
            for a in ev.get("attendees", [])
        ],
        "meet_link": ev.get("hangoutLink", ""),
        "status": ev.get("status"),
        "link": ev.get("htmlLink", ""),
    }


def list_events(time_min: str | None = None, time_max: str | None = None,
                query: str | None = None, max_results: int = 25) -> list[dict]:
    """Defaults to the next 7 days."""
    t_min = to_rfc3339(time_min) if time_min else now().isoformat()
    t_max = to_rfc3339(time_max) if time_max else (now() + timedelta(days=7)).isoformat()
    params = dict(calendarId="primary", timeMin=t_min, timeMax=t_max, singleEvents=True,
                  orderBy="startTime", maxResults=max(1, min(int(max_results), 100)))
    if query:
        params["q"] = query
    items = google_auth.calendar().events().list(**params).execute().get("items", [])
    return [simplify_event(e) for e in items]


def get_event(event_id: str) -> dict:
    return simplify_event(google_auth.calendar().events().get(calendarId="primary", eventId=event_id).execute())


def create_event(summary: str, start: str, end: str, description: str | None = None,
                 location: str | None = None, attendees: list[str] | None = None,
                 add_google_meet: bool = False) -> dict:
    body = {"summary": summary, "start": _time_field(start), "end": _time_field(end)}
    if description:
        body["description"] = description
    if location:
        body["location"] = location
    if attendees:
        body["attendees"] = [{"email": a} for a in attendees]
    kwargs = {}
    if add_google_meet:
        body["conferenceData"] = {"createRequest": {"requestId": f"ea-{now().timestamp():.0f}",
                                                    "conferenceSolutionKey": {"type": "hangoutsMeet"}}}
        kwargs["conferenceDataVersion"] = 1
    ev = google_auth.calendar().events().insert(
        calendarId="primary", body=body, sendUpdates="all" if attendees else "none", **kwargs
    ).execute()
    return {"status": "created", **simplify_event(ev)}


def update_event(event_id: str, summary: str | None = None, start: str | None = None,
                 end: str | None = None, description: str | None = None,
                 location: str | None = None, add_attendees: list[str] | None = None,
                 remove_attendees: list[str] | None = None) -> dict:
    svc = google_auth.calendar()
    patch: dict = {}
    if summary is not None:
        patch["summary"] = summary
    if start:
        patch["start"] = _time_field(start)
    if end:
        patch["end"] = _time_field(end)
    if description is not None:
        patch["description"] = description
    if location is not None:
        patch["location"] = location
    if add_attendees or remove_attendees:
        current = svc.events().get(calendarId="primary", eventId=event_id).execute().get("attendees", [])
        drop = {e.lower() for e in (remove_attendees or [])}
        merged = [a for a in current if a.get("email", "").lower() not in drop]
        known = {a.get("email", "").lower() for a in merged}
        merged += [{"email": e} for e in (add_attendees or []) if e.lower() not in known]
        patch["attendees"] = merged
    if not patch:
        return {"error": "Nothing to update."}
    ev = svc.events().patch(calendarId="primary", eventId=event_id, body=patch, sendUpdates="all").execute()
    return {"status": "updated", **simplify_event(ev)}


def delete_event(event_id: str) -> dict:
    google_auth.calendar().events().delete(calendarId="primary", eventId=event_id, sendUpdates="all").execute()
    return {"status": "deleted", "id": event_id}
