"""Google OAuth (installed-app flow) and API client factories.

First run `python -m app.auth` once: it opens a browser, you grant access,
and a refreshable token is stored in token.json. After that, the server
refreshes the token silently.
"""
import threading

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build

from . import config

_lock = threading.Lock()


class NotAuthorizedError(RuntimeError):
    pass


def _save(creds: Credentials) -> None:
    config.GOOGLE_TOKEN_FILE.write_text(creds.to_json())


def get_credentials(interactive: bool = False) -> Credentials:
    with _lock:
        creds = None
        if config.GOOGLE_TOKEN_FILE.exists():
            creds = Credentials.from_authorized_user_file(
                str(config.GOOGLE_TOKEN_FILE), config.GOOGLE_SCOPES
            )
        if creds and creds.valid:
            return creds
        if creds and creds.expired and creds.refresh_token:
            creds.refresh(Request())
            _save(creds)
            return creds
        if not interactive:
            raise NotAuthorizedError(
                "Google account not connected. Run `uv run python -m app.auth` first."
            )
        if not config.GOOGLE_CREDENTIALS_FILE.exists():
            raise FileNotFoundError(
                f"OAuth client file not found at {config.GOOGLE_CREDENTIALS_FILE}. "
                "Download it from Google Cloud Console (OAuth client ID, Desktop app)."
            )
        flow = InstalledAppFlow.from_client_secrets_file(
            str(config.GOOGLE_CREDENTIALS_FILE), config.GOOGLE_SCOPES
        )
        creds = flow.run_local_server(port=0, prompt="consent")
        _save(creds)
        return creds


def is_authorized() -> bool:
    try:
        get_credentials()
        return True
    except Exception:
        return False


# googleapiclient service objects are not thread-safe, so build one per call.
def gmail():
    return build("gmail", "v1", credentials=get_credentials(), cache_discovery=False)


def calendar():
    return build("calendar", "v3", credentials=get_credentials(), cache_discovery=False)
