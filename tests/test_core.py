import base64
import json
from types import SimpleNamespace

from fastapi.testclient import TestClient

from app import agent, briefing, calendar_service as cal, gmail_service as gm, llm, memory, tools


# ---------- memory ----------

def test_memory_crud_and_operations():
    mid = memory.add_memory("Priya is CFO at Acme", "person", 5)
    stats = memory.apply_operations(
        {"add": [{"category": "commitment", "content": "Send Q4 deck to Priya by 2026-12-10", "importance": 4}],
         "update": [{"id": mid, "content": "Priya Shah is CFO at Acme (priya@acme.com)"}],
         "delete": [9999]}, source="test")
    assert stats == {"added": 1, "updated": 1, "deleted": 0}
    assert "priya@acme.com" in memory.render_for_prompt()
    assert len(memory.search_memories("deck")) == 1
    assert memory.delete_memory(mid) and len(memory.list_memories()) == 1


def test_curate_uses_llm_ops(monkeypatch):
    monkeypatch.setattr(llm, "complete_json", lambda s, u: {"add": [{"content": "User prefers mornings", "category": "preference"}]})
    assert memory.curate("I like morning meetings", "chat", "Mon")["added"] == 1


# ---------- gmail / calendar helpers ----------

def _b64(s):
    return base64.urlsafe_b64encode(s.encode()).decode()


def test_extract_body_prefers_plain_and_falls_back_to_html():
    multipart = {"mimeType": "multipart/alternative", "parts": [
        {"mimeType": "text/html", "body": {"data": _b64("<p>Hi <b>there</b></p>")}},
        {"mimeType": "text/plain", "body": {"data": _b64("Hi there")}}]}
    assert gm.extract_body(multipart) == "Hi there"
    assert gm.extract_body({"mimeType": "text/html", "body": {"data": _b64("<p>Hello&amp;bye</p><script>x</script>")}}) == "Hello&bye"


def test_time_fields_use_user_timezone():
    assert cal._time_field("2026-12-08") == {"date": "2026-12-08"}
    f = cal._time_field("2026-12-08T15:00:00")
    assert f["dateTime"] == "2026-12-08T15:00:00+05:30" and f["timeZone"] == "Asia/Kolkata"
    assert cal.to_rfc3339("2026-12-08T09:30:00Z") == "2026-12-08T09:30:00+00:00"


# ---------- tools ----------

def test_tool_schemas_match_dispatch():
    names = {t["function"]["name"] for t in tools.TOOLS}
    assert names == set(tools.DISPATCH)


def test_execute_returns_errors_instead_of_raising(monkeypatch):
    def boom(**_):
        raise ValueError("bad")
    monkeypatch.setitem(tools.DISPATCH, "get_event", boom)
    assert "ValueError: bad" in tools.execute("get_event", '{"event_id": "x"}')
    assert "unknown tool" in tools.execute("nope", "{}")


# ---------- agent loop ----------

def _tool_call(id_, name, args):
    return SimpleNamespace(id=id_, function=SimpleNamespace(name=name, arguments=json.dumps(args)))


def test_agent_runs_tools_then_answers(monkeypatch):
    monkeypatch.setattr(gm, "get_my_email", lambda: "me@example.com")
    monkeypatch.setitem(tools.DISPATCH, "list_events",
                        lambda **kw: [{"id": "e1", "summary": "Board review", "start": "2026-12-07T10:00:00+05:30"}])
    seen = []
    responses = iter([
        SimpleNamespace(content=None, tool_calls=[_tool_call("c1", "list_events", {"time_min": "2026-12-07"})]),
        SimpleNamespace(content="You have **Board review** at 10:00.", tool_calls=None),
    ])

    def fake_chat(messages, tools_):
        seen.append(messages)
        return next(responses)
    monkeypatch.setattr(llm, "chat", fake_chat)

    out = agent.run_turn("s1", "What's on today?")
    assert out["reply"].startswith("You have")
    assert out["tool_calls"][0]["tool"] == "list_events"
    assert seen[1][-1]["role"] == "tool" and "Board review" in seen[1][-1]["content"]
    assert "me@example.com" in seen[0][0]["content"]          # system prompt has user context
    assert [m["role"] for m in memory.get_history("s1")] == ["user", "assistant"]


def test_memory_injected_into_system_prompt(monkeypatch):
    monkeypatch.setattr(gm, "get_my_email", lambda: "me@example.com")
    memory.add_memory("User's manager is Dana (dana@x.com)", "person", 5)
    assert "Dana" in agent.build_system_prompt()


# ---------- brief ----------

def test_daily_brief_saves_to_chat_and_emails(monkeypatch):
    sent = {}
    monkeypatch.setattr(cal, "list_events", lambda *a, **k: [{"id": "e1", "summary": "Investor call"}])
    monkeypatch.setattr(gm, "search_emails", lambda q, n: [{"id": "m1", "from": "a@b.com", "subject": "Contract",
                                                             "date": "", "snippet": "please sign", "unread": True, "important": True}])
    monkeypatch.setattr(gm, "get_my_email", lambda: "me@example.com")
    monkeypatch.setattr(gm, "send_email", lambda to, subject, body, html_body=None: sent.update(to=to, subject=subject, html=html_body))
    monkeypatch.setattr(llm, "complete_text", lambda s, u: "## 📅 Today's key meetings\n- Investor call")
    monkeypatch.setattr(llm, "complete_json", lambda s, u: {"add": [{"content": "Contract from a@b.com awaits signature"}]})

    brief = briefing.run_daily_brief()
    assert "Investor call" in brief
    assert sent["to"] == "me@example.com" and sent["subject"].startswith(briefing.BRIEF_SUBJECT_PREFIX)
    assert "<h2>" in sent["html"]
    assert memory.get_history("default")[-1]["kind"] == "brief"
    assert memory.list_memories()[0]["source"] == "daily_brief"


# ---------- API ----------

def test_api_chat_and_status(monkeypatch):
    from app import main
    monkeypatch.setattr(agent, "run_turn", lambda sid, msg: {"reply": "hi", "tool_calls": []})
    monkeypatch.setattr(agent, "update_memory_from_turn", lambda *a: {"added": 0})
    with TestClient(main.app) as client:
        assert client.post("/api/chat", json={"message": "hello"}).json() == {"reply": "hi", "tools_used": []}
        s = client.get("/api/status").json()
        assert s["timezone"] == "Asia/Kolkata" and "T09:00:00+05:30" in s["next_brief"]
        assert client.get("/").status_code == 200
