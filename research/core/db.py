import json
import logging
import sqlite3
import os
import re
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Optional, Any

logger = logging.getLogger(__name__)

DB_PATH_ENV = os.getenv("DATABASE_PATH")
DATABASE_URL = os.getenv("DATABASE_URL")

# Check if we should use PostgreSQL
IS_POSTGRES = DATABASE_URL is not None and (DATABASE_URL.startswith("postgres://") or DATABASE_URL.startswith("postgresql://"))

if DB_PATH_ENV:
    DB_PATH = Path(DB_PATH_ENV)
else:
    DB_PATH = Path(__file__).parent.parent.parent / "data" / "saraswati.db"

def init_db():
    """Initialize the database (PostgreSQL or SQLite) and create tables/indexes if not exist."""
    with db_conn() as conn:
        seed_data = _init_schema(conn)
    if seed_data:
        upsert_papers(seed_data)


def _init_schema(conn) -> Optional[list]:
    """Create tables/indexes; returns seed rows from the local papers.json if the table is empty."""
    cursor = conn.cursor()

    if IS_POSTGRES:
        # Create papers table (PostgreSQL syntax)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS papers (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            abstract TEXT,
            authors TEXT,        -- JSON array of strings
            date TEXT,           -- YYYY-MM-DD
            source TEXT,         -- 'arxiv' | 'huggingface'
            url TEXT,
            score INTEGER DEFAULT 0,
            category TEXT,
            tags TEXT,           -- JSON array of strings
            hf_upvotes INTEGER DEFAULT 0,
            pdf_url TEXT,
            code_url TEXT,       -- GitHub repo link
            github_stars INTEGER DEFAULT 0,
            github_forks INTEGER DEFAULT 0,
            github_velocity REAL DEFAULT 0.0,
            thumbnail_url TEXT,
            fetched_at INTEGER
        )
        """)
        # Create indexes
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_score ON papers(score DESC)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_category ON papers(category)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_date ON papers(date DESC)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_trending ON papers(date DESC, hf_upvotes DESC, score DESC)")

        # Deep dive index table for sub-20ms listings without S3 scanning
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS deep_dives_index (
            paper_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            category TEXT,
            tags TEXT,
            generated_at DOUBLE PRECISION DEFAULT 0.0,
            status TEXT DEFAULT 'complete',
            reading_time_min INTEGER DEFAULT 6,
            summary_snippet TEXT,
            updated_at INTEGER
        )
        """)
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_dd_index_gen ON deep_dives_index(generated_at DESC)")

        # Supabase exposes the public schema over its REST API. Enabling RLS with no
        # policies blocks that path; the backend connects as the table owner and is unaffected.
        cursor.execute("ALTER TABLE papers ENABLE ROW LEVEL SECURITY")
        cursor.execute("ALTER TABLE deep_dives_index ENABLE ROW LEVEL SECURITY")
    else:
        # SQLite initialization
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS papers (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            abstract TEXT,
            authors TEXT,
            date TEXT,
            source TEXT,
            url TEXT,
            score INTEGER DEFAULT 0,
            category TEXT,
            tags TEXT,
            hf_upvotes INTEGER DEFAULT 0,
            pdf_url TEXT,
            code_url TEXT,
            github_stars INTEGER DEFAULT 0,
            github_forks INTEGER DEFAULT 0,
            github_velocity REAL DEFAULT 0.0,
            thumbnail_url TEXT,
            fetched_at INTEGER
        )
        """)
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_score ON papers(score DESC)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_category ON papers(category)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_date ON papers(date DESC)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_papers_trending ON papers(date DESC, hf_upvotes DESC, score DESC)")

        cursor.execute("""
        CREATE TABLE IF NOT EXISTS deep_dives_index (
            paper_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            category TEXT,
            tags TEXT,
            generated_at REAL DEFAULT 0.0,
            status TEXT DEFAULT 'complete',
            reading_time_min INTEGER DEFAULT 6,
            summary_snippet TEXT,
            updated_at INTEGER
        )
        """)
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_dd_index_gen ON deep_dives_index(generated_at DESC)")

    # Migration check: ensure thumbnail_url column exists in existing tables.
    # On Postgres a failed statement aborts the transaction (and the commit below
    # would silently roll back the CREATE TABLEs), so use IF NOT EXISTS there.
    if IS_POSTGRES:
        cursor.execute("ALTER TABLE papers ADD COLUMN IF NOT EXISTS thumbnail_url TEXT")
    else:
        try:
            cursor.execute("ALTER TABLE papers ADD COLUMN thumbnail_url TEXT")
        except Exception:
            pass

    conn.commit()

    # Check if database is empty; if so, populate from local disk cache instantly
    try:
        cursor.execute("SELECT COUNT(*) FROM papers")
        row = cursor.fetchone()
        count = row[0] if row else 0
        if count == 0:
            cache_file = DB_PATH.parent / "cache" / "papers.json"
            if cache_file.exists():
                seed_data = json.loads(cache_file.read_text())
                if isinstance(seed_data, list) and seed_data:
                    return seed_data
    except Exception as e:
        logger.warning(f"Seeding papers from local cache failed: {e}")
    return None

_pg_pool = None

class PooledConnectionWrapper:
    """Wraps a psycopg2 connection from pool so that calling .close() returns it to pool.

    A connection is only handed back in a clean state: an open or aborted transaction
    is rolled back first (otherwise the next borrower gets "current transaction is
    aborted"), and broken connections are discarded instead of being reused.
    """
    def __init__(self, conn, pool_ref):
        self._conn = conn
        self._pool_ref = pool_ref
        self._released = False

    def close(self):
        if self._released:
            return
        self._released = True
        conn = self._conn
        broken = bool(conn.closed)
        if not broken:
            try:
                import psycopg2.extensions as ext
                if conn.get_transaction_status() != ext.TRANSACTION_STATUS_IDLE:
                    conn.rollback()
            except Exception:
                broken = True
        if self._pool_ref:
            try:
                self._pool_ref.putconn(conn, close=broken)
                return
            except Exception:
                pass
        try:
            conn.close()
        except Exception:
            pass

    def __getattr__(self, name):
        return getattr(self._conn, name)

class DatabaseUnavailable(RuntimeError):
    """Raised without touching the network while the database is known to be unreachable."""


# After a failed connect, fail fast for this long instead of reconnecting on every request.
# Hammering a pooler with bad credentials trips Supabase's auth circuit breaker, which then
# blocks even valid connections for a while.
_DB_RETRY_AFTER_S = 15.0
_db_unavailable_until = 0.0
_db_last_error: Optional[str] = None


def _connect_postgres():
    global _pg_pool, _db_unavailable_until, _db_last_error
    import psycopg2
    from psycopg2 import pool

    if time.monotonic() < _db_unavailable_until:
        raise DatabaseUnavailable(f"Database unavailable (retrying shortly): {_db_last_error}")

    conn_str = DATABASE_URL
    if conn_str.startswith("postgres://"):
        conn_str = conn_str.replace("postgres://", "postgresql://", 1)
    try:
        if _pg_pool is None:
            _pg_pool = pool.ThreadedConnectionPool(minconn=1, maxconn=10, dsn=conn_str)
        # Skip connections the server (or the Supabase pooler) has already closed
        for _ in range(3):
            try:
                conn = _pg_pool.getconn()
            except pool.PoolError as e:
                logger.warning(f"Postgres pool exhausted, using a direct connection: {e}")
                break
            if conn.closed:
                _pg_pool.putconn(conn, close=True)
                continue
            return PooledConnectionWrapper(conn, _pg_pool)
        return psycopg2.connect(conn_str)
    except psycopg2.OperationalError as e:
        _db_last_error = str(e).strip().splitlines()[0] if str(e).strip() else repr(e)
        _db_unavailable_until = time.monotonic() + _DB_RETRY_AFTER_S
        logger.error(f"Postgres connect failed; failing fast for {_DB_RETRY_AFTER_S:.0f}s: {_db_last_error}")
        raise DatabaseUnavailable(_db_last_error) from e


def get_connection():
    """Return a database connection configured to work with dict row factory.

    Callers must close() it; prefer the db_conn() context manager, which always does.
    """
    if IS_POSTGRES:
        return _connect_postgres()
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    return conn


@contextmanager
def db_conn():
    """Borrow a connection and always release it, even if the body raises."""
    conn = get_connection()
    try:
        yield conn
    finally:
        try:
            conn.close()
        except Exception:
            pass

def get_cursor(conn):
    """Return a cursor configured to return row results as dictionary/dict-like objects."""
    if IS_POSTGRES:
        import psycopg2.extras
        return conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
    else:
        return conn.cursor()

def get_placeholder(query: str) -> str:
    """Helper to swap placeholders and functions between SQLite and PostgreSQL."""
    if IS_POSTGRES:
        # Swap :param for %(param)s
        q = re.sub(r':([a-zA-Z0-9_]+)', r'%(\1)s', query)
        # Swap ? for %s
        q = q.replace('?', '%s')
        # Swap scalar MAX function to PostgreSQL GREATEST function and add table prefix to resolve ambiguity
        q = q.replace('MAX(excluded.github_stars, github_stars)', 'GREATEST(excluded.github_stars, papers.github_stars)')
        q = q.replace('MAX(excluded.github_forks, github_forks)', 'GREATEST(excluded.github_forks, papers.github_forks)')
        # Add table prefix to resolve code_url and thumbnail_url ambiguity
        q = q.replace('COALESCE(excluded.code_url, code_url)', 'COALESCE(excluded.code_url, papers.code_url)')
        q = q.replace('COALESCE(excluded.thumbnail_url, thumbnail_url)', 'COALESCE(excluded.thumbnail_url, papers.thumbnail_url)')
        return q
    return query

def upsert_papers(papers: list[dict]):
    """Insert or update a list of papers in the database in bulk."""
    if not papers:
        return

    # Chunk operations in batches of 100 to prevent server connection drops on serverless databases
    chunk_size = 100
    for idx in range(0, len(papers), chunk_size):
        chunk = papers[idx:idx + chunk_size]
        with db_conn() as conn:
            _upsert_paper_chunk(conn, chunk)


def _upsert_paper_chunk(conn, chunk: list[dict]):
    cursor = get_cursor(conn)

    now = int(time.time())

    query = """
    INSERT INTO papers (
        id, title, abstract, authors, date, source, url, score, category, tags,
        hf_upvotes, pdf_url, code_url, github_stars, github_forks, github_velocity, thumbnail_url, fetched_at
    ) VALUES (
        :id, :title, :abstract, :authors, :date, :source, :url, :score, :category, :tags,
        :hf_upvotes, :pdf_url, :code_url, :github_stars, :github_forks, :github_velocity, :thumbnail_url, :fetched_at
    )
    ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        abstract = excluded.abstract,
        authors = excluded.authors,
        date = excluded.date,
        source = excluded.source,
        url = excluded.url,
        score = excluded.score,
        category = excluded.category,
        tags = excluded.tags,
        hf_upvotes = excluded.hf_upvotes,
        pdf_url = excluded.pdf_url,
        code_url = COALESCE(excluded.code_url, code_url),
        github_stars = MAX(excluded.github_stars, github_stars),
        github_forks = MAX(excluded.github_forks, github_forks),
        github_velocity = excluded.github_velocity,
        thumbnail_url = COALESCE(excluded.thumbnail_url, thumbnail_url)
    """

    cursor.executemany(get_placeholder(query), [
        {
            "id": p.get("id"),
            "title": p.get("title"),
            "abstract": p.get("abstract"),
            "authors": json.dumps(p.get("authors", [])) if isinstance(p.get("authors"), list) else p.get("authors"),
            "date": p.get("date"),
            "source": p.get("source"),
            "url": p.get("url"),
            "score": p.get("score", 0),
            "category": p.get("category"),
            "tags": json.dumps(p.get("tags", [])) if isinstance(p.get("tags"), list) else p.get("tags"),
            "hf_upvotes": p.get("hf_upvotes", 0),
            "pdf_url": p.get("pdf_url"),
            "code_url": p.get("code_url"),
            "github_stars": p.get("github_stars", 0),
            "github_forks": p.get("github_forks", 0),
            "github_velocity": p.get("github_velocity", 0.0),
            "thumbnail_url": p.get("thumbnail_url") or (f"https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/{p.get('id')}.png" if p.get("id") else None),
            "fetched_at": now
        }
        for p in chunk
    ])

    conn.commit()

def get_latest_paper_date(category: str) -> Optional[str]:
    """Get the latest published date for a category in the database."""
    with db_conn() as conn:
        cursor = get_cursor(conn)
        query = "SELECT MAX(date) FROM papers WHERE category = ?"
        cursor.execute(get_placeholder(query), (category,))
        row = cursor.fetchone()
    if row:
        if IS_POSTGRES:
            val = row.get("max") or row.get("MAX(date)")
        else:
            val = row[0]
        return val
    return None

def get_latest_hf_paper_date() -> Optional[str]:
    """Get the latest paper date from HuggingFace daily source in database."""
    with db_conn() as conn:
        cursor = get_cursor(conn)
        query = "SELECT MAX(date) FROM papers WHERE source = 'huggingface'"
        cursor.execute(get_placeholder(query))
        row = cursor.fetchone()
    if row:
        if IS_POSTGRES:
            return row.get("max") or row.get("MAX(date)")
        else:
            return row[0]
    return None

def query_trending_papers(page: int = 1, limit: int = 50, category: Optional[str] = None) -> list[dict]:
    """Retrieve trending papers matching category, with pagination and daily freshness ranking."""
    with db_conn() as conn:
        cursor = get_cursor(conn)

        offset = max(0, (page - 1) * limit)
        params: list[Any] = []
        sql = "SELECT * FROM papers"
        if category and category.strip():
            sql += " WHERE LOWER(category) = LOWER(?)"
            params.append(category.strip())

        # Prioritize fresh papers (date DESC) with community signal (HF upvotes) and overall score.
        sql += " ORDER BY date DESC, (CASE WHEN hf_upvotes > 0 THEN 1 ELSE 0 END) DESC, hf_upvotes DESC, score DESC LIMIT ? OFFSET ?"
        params.extend([limit, offset])
        cursor.execute(get_placeholder(sql), params)
        rows = cursor.fetchall()

    results = []
    for r in rows:
        d = dict(r)
        try:
            d["authors"] = json.loads(d["authors"]) if isinstance(d.get("authors"), str) else (d.get("authors") or [])
        except Exception:
            d["authors"] = []
        try:
            d["tags"] = json.loads(d["tags"]) if isinstance(d.get("tags"), str) else (d.get("tags") or [])
        except Exception:
            d["tags"] = []

        # Ensure thumbnail_url is populated with CDN URL
        if not d.get("thumbnail_url") and d.get("id"):
            d["thumbnail_url"] = f"https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/{d['id']}.png"

        results.append(d)

    return results

def search_local_papers(query: str, limit: int = 50) -> list[dict]:
    """Search local database for papers matching query in title or abstract."""
    if not query.strip():
        return []
    
    with db_conn() as conn:
        cursor = get_cursor(conn)
    
        sql = """
        SELECT * FROM papers 
        WHERE LOWER(title) LIKE LOWER(?) OR LOWER(abstract) LIKE LOWER(?) 
        ORDER BY score DESC, date DESC 
        LIMIT ?
        """
        like_query = f"%{query.strip()}%"
        cursor.execute(get_placeholder(sql), (like_query, like_query, limit))
        rows = cursor.fetchall()
    
    results = []
    for r in rows:
        d = dict(r)
        try:
            d["authors"] = json.loads(d["authors"])
        except Exception:
            d["authors"] = []
        try:
            d["tags"] = json.loads(d["tags"])
        except Exception:
            d["tags"] = []
        results.append(d)
    return results


def get_paper_by_id(paper_id: str) -> Optional[dict]:
    """Retrieve a single paper by ID from the database."""
    if not paper_id or not str(paper_id).strip():
        return None
    
    clean_id = str(paper_id).strip()
    alt_id = clean_id.replace("_", ".")
    slash_id = clean_id.replace("_", "/")
    
    with db_conn() as conn:
        cursor = get_cursor(conn)
        sql = "SELECT * FROM papers WHERE id = ? OR id = ? OR id = ? OR id LIKE ? LIMIT 1"
        like_id = f"%{clean_id}%"
        cursor.execute(get_placeholder(sql), (clean_id, alt_id, slash_id, like_id))
        row = cursor.fetchone()
    
    if row:
        d = dict(row)
        try:
            d["authors"] = json.loads(d["authors"]) if isinstance(d.get("authors"), str) else (d.get("authors") or [])
        except Exception:
            d["authors"] = []
        try:
            d["tags"] = json.loads(d["tags"]) if isinstance(d.get("tags"), str) else (d.get("tags") or [])
        except Exception:
            d["tags"] = []
        return d
    return None

def upsert_deep_dive_index(dive: dict):
    """Insert or update a deep dive metadata entry in the index."""
    with db_conn() as conn:
        cursor = get_cursor(conn)
        now = int(time.time())

        query = """
        INSERT INTO deep_dives_index (
            paper_id, title, category, tags, generated_at, status, reading_time_min, summary_snippet, updated_at
        ) VALUES (
            :paper_id, :title, :category, :tags, :generated_at, :status, :reading_time_min, :summary_snippet, :updated_at
        )
        ON CONFLICT(paper_id) DO UPDATE SET
            title = excluded.title,
            category = COALESCE(excluded.category, deep_dives_index.category),
            tags = COALESCE(excluded.tags, deep_dives_index.tags),
            generated_at = excluded.generated_at,
            status = excluded.status,
            reading_time_min = excluded.reading_time_min,
            summary_snippet = excluded.summary_snippet,
            updated_at = excluded.updated_at
        """
        tags_val = json.dumps(dive.get("tags", [])) if isinstance(dive.get("tags"), list) else dive.get("tags")
        cursor.execute(get_placeholder(query), {
            "paper_id": str(dive.get("paper_id", "")),
            "title": str(dive.get("title", "")),
            "category": dive.get("category"),
            "tags": tags_val,
            "generated_at": float(dive.get("generated_at", now)),
            "status": str(dive.get("status", "complete")),
            "reading_time_min": int(dive.get("reading_time_min", 6)),
            "summary_snippet": str(dive.get("summary_snippet", ""))[:500],
            "updated_at": now
        })
        conn.commit()

def get_deep_dives_index(limit: int = 150, category: Optional[str] = None, query_str: Optional[str] = None) -> list[dict]:
    """Fetch deep dives index from database (sub-20ms)."""
    with db_conn() as conn:
        cursor = get_cursor(conn)

        sql = "SELECT * FROM deep_dives_index"
        params = []
        conditions = []

        if category and category.strip() and category.lower() != "all":
            conditions.append("LOWER(category) = LOWER(?)")
            params.append(category.strip())

        if query_str and query_str.strip():
            conditions.append("(LOWER(title) LIKE LOWER(?) OR LOWER(paper_id) LIKE LOWER(?))")
            like_term = f"%{query_str.strip()}%"
            params.extend([like_term, like_term])

        if conditions:
            sql += " WHERE " + " AND ".join(conditions)

        sql += " ORDER BY generated_at DESC LIMIT ?"
        params.append(limit)

        cursor.execute(get_placeholder(sql), params)
        rows = cursor.fetchall()

    results = []
    for r in rows:
        d = dict(r)
        if isinstance(d.get("tags"), str):
            try:
                d["tags"] = json.loads(d["tags"])
            except Exception:
                d["tags"] = []
        elif d.get("tags") is None:
            d["tags"] = []
        results.append(d)
    return results
