"""One-time Google sign-in: `uv run python -m app.auth`."""
from .google_auth import get_credentials, gmail

if __name__ == "__main__":
    get_credentials(interactive=True)
    profile = gmail().users().getProfile(userId="me").execute()
    print(f"Connected Google account: {profile['emailAddress']}")
