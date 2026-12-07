"""FastAPI app: web chat UI + REST API + background scheduler (9 AM brief, memory sync).

Run:  uv run uvicorn app.main:app --reload
"""
from contextlib import asynccontextmanager
from pathlib import Path

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import agent, briefing, config, google_auth, memory
from . import calendar_service as cal

scheduler = BackgroundScheduler()
STATIC = Path(__file__).parent / "static"


def _safe(job, name):
    def run():
        try:
            print(f"[scheduler] {name}: {job()!r:.200}")
        except Exception as e:  # noqa: BLE001
            print(f"[scheduler] {name} failed: {e}")
    return run


@asynccontextmanager
async def lifespan(_app: FastAPI):
    memory.init_db()
    if not google_auth.is_authorized():
        print("⚠️  Google not connected — run `uv run python -m app.auth`, then restart.")
    tz = cal.get_timezone()
    scheduler.configure(timezone=tz)
    scheduler.add_job(_safe(briefing.run_daily_brief, "daily_brief"),
                      CronTrigger(hour=config.BRIEF_HOUR, minute=config.BRIEF_MINUTE, timezone=tz),
                      id="daily_brief", misfire_grace_time=3600, coalesce=True, replace_existing=True)
    scheduler.add_job(_safe(briefing.sync_memory, "memory_sync"), "interval",
                      minutes=config.MEMORY_SYNC_MINUTES, id="memory_sync", replace_existing=True)
    scheduler.start()
    print(f"[scheduler] daily brief at {config.BRIEF_HOUR:02d}:{config.BRIEF_MINUTE:02d} {tz}")
    yield
    scheduler.shutdown(wait=False)


app = FastAPI(title="Executive Assistant", lifespan=lifespan)


class ChatIn(BaseModel):
    message: str
    session_id: str = "default"


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.post("/api/chat")
def chat(body: ChatIn, background: BackgroundTasks):
    if not body.message.strip():
        raise HTTPException(400, "Empty message")
    try:
        result = agent.run_turn(body.session_id, body.message.strip())
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"{type(e).__name__}: {e}") from e
    # Memory is updated after every interaction, without delaying the reply.
    background.add_task(_safe(lambda: agent.update_memory_from_turn(
        body.message, result["reply"], result["tool_calls"]), "memory_from_chat"))
    return {"reply": result["reply"],
            "tools_used": [t["tool"] for t in result["tool_calls"]]}


@app.get("/api/history")
def history(session_id: str = "default", limit: int = 100):
    return memory.get_history(session_id, limit)


@app.get("/api/memories")
def memories():
    return memory.list_memories()


@app.delete("/api/memories/{memory_id}")
def forget(memory_id: int):
    if not memory.delete_memory(memory_id):
        raise HTTPException(404, "Not found")
    return {"deleted": memory_id}


@app.post("/api/brief/run")
def run_brief(send_email: bool = True):
    try:
        return {"brief": briefing.run_daily_brief(send_email=send_email)}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"{type(e).__name__}: {e}") from e


@app.post("/api/memory/sync")
def sync():
    try:
        return briefing.sync_memory()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, f"{type(e).__name__}: {e}") from e


@app.get("/api/status")
def status():
    job = scheduler.get_job("daily_brief")
    authorized = google_auth.is_authorized()
    email = None
    if authorized:
        try:
            from .gmail_service import get_my_email
            email = get_my_email()
        except Exception:  # noqa: BLE001
            pass
    return {
        "google_connected": authorized,
        "email": email,
        "openai_configured": bool(config.OPENAI_API_KEY),
        "model": config.OPENAI_MODEL,
        "timezone": cal.get_timezone(),
        "next_brief": job.next_run_time.isoformat() if job and job.next_run_time else None,
    }
