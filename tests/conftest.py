import os
import tempfile

os.environ["DB_PATH"] = os.path.join(tempfile.mkdtemp(), "test.db")
os.environ["TIMEZONE"] = "Asia/Kolkata"
os.environ.setdefault("OPENAI_API_KEY", "test-key")

import pytest  # noqa: E402

from app import memory  # noqa: E402


@pytest.fixture(autouse=True)
def fresh_db():
    memory.init_db()
    with memory._conn() as c:
        c.execute("DELETE FROM memories"); c.execute("DELETE FROM messages")
    yield
