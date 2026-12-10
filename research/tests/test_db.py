import pytest

from research.core import db
from research.tests.conftest import make_paper


def test_search_local_papers_returns_matches(sqlite_db):
    db.upsert_papers([
        make_paper("2601.00001", title="Flow matching for video"),
        make_paper("2601.00002", title="Graph neural networks", abstract="GNN stuff"),
    ])

    results = db.search_local_papers("flow matching")

    assert isinstance(results, list)
    assert [r["id"] for r in results] == ["2601.00001"]
    assert results[0]["authors"] == ["Ada Lovelace"]


def test_search_local_papers_empty_query(sqlite_db):
    assert db.search_local_papers("   ") == []


def test_query_trending_orders_by_freshness_then_upvotes(sqlite_db):
    db.upsert_papers([
        make_paper("old-popular", date="2026-11-30", hf_upvotes=500),
        make_paper("new-quiet", date="2026-12-01", hf_upvotes=0, score=1),
        make_paper("new-popular", date="2026-12-01", hf_upvotes=40),
    ])

    ids = [p["id"] for p in db.query_trending_papers(page=1, limit=10)]

    assert ids == ["new-popular", "new-quiet", "old-popular"]


def test_query_trending_paginates_and_filters_category(sqlite_db):
    db.upsert_papers([make_paper(f"p{i}", hf_upvotes=i) for i in range(5)]
                     + [make_paper("robot", category="Robotics")])

    page1 = db.query_trending_papers(page=1, limit=2)
    page2 = db.query_trending_papers(page=2, limit=2)
    robots = db.query_trending_papers(category="robotics")

    assert len(page1) == 2 and len(page2) == 2
    assert not {p["id"] for p in page1} & {p["id"] for p in page2}
    assert [p["id"] for p in robots] == ["robot"]


def test_upsert_keeps_best_github_stats_and_code_url(sqlite_db):
    db.upsert_papers([make_paper("x", github_stars=100, code_url="https://github.com/a/b")])
    db.upsert_papers([make_paper("x", github_stars=5, code_url=None, title="Renamed")])

    paper = db.get_paper_by_id("x")

    assert paper["title"] == "Renamed"
    assert paper["github_stars"] == 100
    assert paper["code_url"] == "https://github.com/a/b"


def test_db_conn_releases_connection_when_body_raises(monkeypatch):
    closed = []

    class FakeConn:
        def close(self):
            closed.append(True)

    monkeypatch.setattr(db, "get_connection", lambda: FakeConn())

    with pytest.raises(RuntimeError):
        with db.db_conn():
            raise RuntimeError("query failed")

    assert closed == [True]


class _FakePgConn:
    def __init__(self, status, closed=0, rollback_fails=False):
        self.status = status
        self.closed = closed
        self.rolled_back = False
        self.rollback_fails = rollback_fails

    def get_transaction_status(self):
        return self.status

    def rollback(self):
        if self.rollback_fails:
            raise RuntimeError("server closed the connection")
        self.rolled_back = True


class _FakePool:
    def __init__(self):
        self.returned = []

    def putconn(self, conn, close=False):
        self.returned.append((conn, close))


def test_pooled_connection_rolls_back_aborted_transaction_before_reuse():
    import psycopg2.extensions as ext
    conn, pool = _FakePgConn(ext.TRANSACTION_STATUS_INERROR), _FakePool()

    db.PooledConnectionWrapper(conn, pool).close()

    assert conn.rolled_back
    assert pool.returned == [(conn, False)]


def test_pooled_connection_discards_broken_connections():
    import psycopg2.extensions as ext
    pool = _FakePool()
    closed_conn = _FakePgConn(ext.TRANSACTION_STATUS_IDLE, closed=2)
    unrecoverable = _FakePgConn(ext.TRANSACTION_STATUS_INTRANS, rollback_fails=True)

    db.PooledConnectionWrapper(closed_conn, pool).close()
    db.PooledConnectionWrapper(unrecoverable, pool).close()

    assert pool.returned == [(closed_conn, True), (unrecoverable, True)]


def test_pooled_connection_close_is_idempotent():
    import psycopg2.extensions as ext
    conn, pool = _FakePgConn(ext.TRANSACTION_STATUS_IDLE), _FakePool()
    wrapper = db.PooledConnectionWrapper(conn, pool)

    wrapper.close()
    wrapper.close()

    assert len(pool.returned) == 1


def test_postgres_connect_failure_fails_fast_without_hammering(monkeypatch):
    """A bad password must not turn into one auth attempt per request (Supabase locks us out)."""
    import psycopg2
    from psycopg2 import pool

    attempts = []

    def failing_pool(*args, **kwargs):
        attempts.append(1)
        raise psycopg2.OperationalError('FATAL:  password authentication failed for user "postgres"')

    monkeypatch.setattr(db, "IS_POSTGRES", True)
    monkeypatch.setattr(db, "DATABASE_URL", "postgresql://postgres:bad@localhost:5432/postgres")
    monkeypatch.setattr(db, "_pg_pool", None)
    monkeypatch.setattr(db, "_db_unavailable_until", 0.0)
    monkeypatch.setattr(pool, "ThreadedConnectionPool", failing_pool)

    for _ in range(5):
        with pytest.raises(db.DatabaseUnavailable) as exc:
            db.get_connection()

    assert len(attempts) == 1
    assert "password authentication failed" in str(exc.value)
