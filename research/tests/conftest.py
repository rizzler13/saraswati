"""Shared fixtures for the Saraswati backend test suite.

The environment is pinned *before* any research module is imported: server.py calls
load_dotenv(), which never overrides variables that are already set, so blanking them
here guarantees tests can't reach production Supabase, object storage, or LLM providers.
"""
import os
import sys
import tempfile
from pathlib import Path

_TMP = Path(tempfile.mkdtemp(prefix="saraswati-tests-"))

for _key in [
    "DATABASE_URL", "S3_BUCKET_NAME", "S3_ENDPOINT_URL", "S3_REGION",
    "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
    "GROQ_API_KEY", "GROQ_ALT_API_KEY", "OPENROUTER_API_KEY", "OPENROUTER_ALT_API_KEY",
    "CEREBRAS_API_KEY", "CEREBRAS_ALT_API_KEY", "CEREBRAS_ALT2_API_KEY", "GITHUB_TOKEN",
    "LANGCHAIN_TRACING_V2", "LANGSMITH_API_KEY",
]:
    os.environ[_key] = ""
os.environ["DATABASE_PATH"] = str(_TMP / "saraswati.db")
os.environ["ADMIN_TOKEN"] = "test-admin-token"

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import httpx  # noqa: E402
import pytest  # noqa: E402

from research.core import db  # noqa: E402


@pytest.fixture
def sqlite_db(tmp_path, monkeypatch):
    """A fresh, initialized SQLite database per test."""
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "saraswati.db")
    db.init_db()
    return db


def make_paper(paper_id: str, **overrides) -> dict:
    paper = {
        "id": paper_id,
        "title": f"Paper {paper_id}",
        "abstract": f"Abstract for {paper_id} about diffusion models.",
        "authors": ["Ada Lovelace"],
        "date": "2026-12-01",
        "source": "huggingface",
        "url": f"https://arxiv.org/abs/{paper_id}",
        "score": 10,
        "category": "Diffusion",
        "tags": ["Diffusion"],
        "hf_upvotes": 1,
        "pdf_url": f"https://arxiv.org/pdf/{paper_id}",
        "code_url": None,
        "github_stars": 0,
        "github_forks": 0,
        "github_velocity": 0.0,
    }
    paper.update(overrides)
    return paper


@pytest.fixture
def server(sqlite_db, monkeypatch):
    """The FastAPI module with in-memory caches reset (no lifespan/startup tasks run)."""
    from research import server as srv
    srv._trending_memory_cache.clear()
    return srv


@pytest.fixture
async def client(server):
    transport = httpx.ASGITransport(app=server.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
