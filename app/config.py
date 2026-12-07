"""Central configuration, loaded from environment / .env."""
import os
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
OPENAI_MODEL = os.getenv("OPENAI_MODEL", "gpt-4o-mini")

GOOGLE_CREDENTIALS_FILE = BASE_DIR / os.getenv("GOOGLE_CREDENTIALS_FILE", "credentials.json")
GOOGLE_TOKEN_FILE = BASE_DIR / "token.json"
GOOGLE_SCOPES = [
    "https://www.googleapis.com/auth/gmail.modify",   # read, label, trash
    "https://www.googleapis.com/auth/gmail.send",     # send / reply
    "https://www.googleapis.com/auth/gmail.compose",  # drafts
    "https://www.googleapis.com/auth/calendar",       # full calendar CRUD
]

DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(exist_ok=True)
DB_PATH = Path(os.getenv("DB_PATH", str(DATA_DIR / "assistant.db")))

TIMEZONE = os.getenv("TIMEZONE") or None
BRIEF_HOUR = int(os.getenv("BRIEF_HOUR", "9"))
BRIEF_MINUTE = int(os.getenv("BRIEF_MINUTE", "0"))
BRIEF_EMAIL_TO = os.getenv("BRIEF_EMAIL_TO") or None
MEMORY_SYNC_MINUTES = int(os.getenv("MEMORY_SYNC_MINUTES", "120"))

HISTORY_TURNS = 20          # past messages sent to the LLM each turn
MAX_TOOL_ROUNDS = 8         # safety cap on the agent loop
