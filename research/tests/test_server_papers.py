import pytest

from research.core import db
from research.tests.conftest import make_paper


async def test_trending_returns_papers(client, sqlite_db):
    db.upsert_papers([make_paper("2601.00001"), make_paper("2601.00002", hf_upvotes=9)])

    resp = await client.get("/api/papers/trending", params={"page": 1, "limit": 20})

    assert resp.status_code == 200
    assert [p["id"] for p in resp.json()] == ["2601.00002", "2601.00001"]


async def test_trending_reports_database_outage_instead_of_empty_feed(client, server, monkeypatch):
    def unavailable(**kwargs):
        raise db.DatabaseUnavailable("password authentication failed")

    monkeypatch.setattr(db, "query_trending_papers", unavailable)

    resp = await client.get("/api/papers/trending")

    assert resp.status_code == 503
    assert server._trending_memory_cache == {}


async def test_trending_does_not_cache_an_empty_feed(client, server, monkeypatch):
    async def no_sync(_client):
        return []

    monkeypatch.setattr("research.sources.papers.sync_hf_daily_papers", no_sync)

    first = await client.get("/api/papers/trending")
    db.upsert_papers([make_paper("2601.00003")])
    second = await client.get("/api/papers/trending")

    assert first.json() == []
    assert [p["id"] for p in second.json()] == ["2601.00003"]


async def test_stats_and_graph_never_start_a_crawl(client, sqlite_db, monkeypatch):
    from research.sources import papers

    papers._cache.clear()
    db.upsert_papers([make_paper("2601.00004", tags=["Diffusion", "Video"])])

    async def crawl_forbidden(_client):
        raise AssertionError("read endpoints must not crawl arXiv/GitHub")

    monkeypatch.setattr(papers, "_refresh_papers_now", crawl_forbidden)

    stats = await client.get("/api/stats")
    graph = await client.get("/api/graph")

    assert stats.status_code == 200 and stats.json()["total_papers"] == 1
    assert graph.status_code == 200 and graph.json()["nodes"]


async def test_search_merges_local_results(client, sqlite_db, monkeypatch):
    from research import server

    db.upsert_papers([make_paper("2601.00005", title="Mixture of experts routing")])

    async def no_remote(*args, **kwargs):
        return []

    monkeypatch.setattr(server, "search_huggingface", no_remote)
    monkeypatch.setattr(server, "search_arxiv", no_remote)

    resp = await client.get("/api/papers/search", params={"q": "mixture of experts"})

    assert resp.status_code == 200
    assert [p["id"] for p in resp.json()] == ["2601.00005"]


@pytest.mark.parametrize("token", [None, "wrong"])
async def test_admin_endpoints_require_token(client, token):
    headers = {"X-Admin-Token": token} if token else {}

    resp = await client.post("/api/admin/cron/refresh", headers=headers)

    assert resp.status_code == 403
