"""
Saraswati Research Engine - FastAPI Server (Python-only backend)

Routes:
  GET  /api/papers/trending   - Trending papers (HF daily + arXiv multi-field)
  GET  /api/papers/search     - Search arXiv
  POST /api/research          - Chat with paper (agent-routed)
  POST /api/deep-dive/generate - Generate deep-dive for a paper
  GET  /api/deep-dive/{id}    - Get cached deep-dive
  GET  /api/deep-dive/available - List pre-generated deep-dives
  GET  /api/stats             - Paper stats
  GET  /api/graph             - Concept graph
  GET  /health                - Health check
"""
import asyncio
import json
import logging
import os
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, BackgroundTasks, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# Load .env from project root
load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

# Set API keys for LiteLLM (including alternate keys for rotation)
for key in [
    "GROQ_API_KEY", "GROQ_ALT_API_KEY",
    "OPENROUTER_API_KEY", "OPENROUTER_ALT_API_KEY",
    "CEREBRAS_API_KEY", "CEREBRAS_ALT_API_KEY", "CEREBRAS_ALT2_API_KEY",
]:
    val = os.getenv(key)
    if val:
        os.environ[key] = val

from .core.config import ResearchConfig
from .core.db import init_db
from .core.llm import complete
from .core.chunker import ChunkCache
from .agents.orchestrator import handle_chat_query
from .agents.specialized import AgentResult
from .agents.deep_dive import (
    generate_deep_dive,
    DeepDiveCache,
    DeepDiveResult,
)
from .sources.papers import (
    get_trending_papers,
    sync_hf_daily_papers,
    search_arxiv,
    search_huggingface,
    fetch_huggingface_daily,
    load_cached_papers,
    Paper,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(name)s %(levelname)s %(message)s",
)
logger = logging.getLogger("saraswati.server")

# --- Config ---
config = ResearchConfig.from_env()

DB_PATH_ENV = os.getenv("DATABASE_PATH")
if DB_PATH_ENV:
    PERSISTENT_DATA_DIR = Path(DB_PATH_ENV).parent
else:
    PERSISTENT_DATA_DIR = Path(__file__).parent.parent / "data"

CACHE_DIR = PERSISTENT_DATA_DIR / "cache"
CACHE_DIR.mkdir(parents=True, exist_ok=True)

# Deep dive cache
dd_cache = DeepDiveCache(
    cache_dir=str(CACHE_DIR / "deep_dives"),
    ttl=config.deep_dive_cache_ttl,
)

# Chunk cache (PDF text, chunk summaries, paper digests)
chunk_cache = ChunkCache(cache_dir=str(CACHE_DIR / "chunker"))

app = FastAPI(
    title="Saraswati Research Engine",
    version="0.2.0",
    docs_url="/docs",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

async def _periodic_hf_daily_refresh():
    """Fetch fresh HuggingFace daily papers every hour and upsert into DB.
    
    This is the lightweight, high-frequency loop that ensures the trending feed
    always has today's HF Daily Papers. Takes < 500ms and never stalls.
    """
    # Small initial delay to let server start up cleanly
    await asyncio.sleep(15)
    while True:
        try:
            client = await get_client()
            logger.info("⏰ HF Daily Refresh: Starting hourly sync...")
            from research.sources.papers import sync_hf_daily_papers
            hf_papers = await sync_hf_daily_papers(client)
            _trending_memory_cache.clear()
            logger.info(f"⏰ HF Daily Refresh: Synced {len(hf_papers)} papers from HuggingFace at {datetime.now().isoformat()}")
        except Exception as e:
            logger.error(f"⏰ HF Daily Refresh error: {e}", exc_info=True)

        # Wait 1 hour (3600 seconds)
        await asyncio.sleep(3600)


async def _daily_backfill_scheduler():
    """Once per day, crawl the past 7 days of HF papers to catch anything missed.
    
    This acts as a safety net: even if hourly refresh fails a few times
    in a row, the daily backfill will re-sync the full week of papers.
    """
    # Wait 1 hour after startup before first backfill
    await asyncio.sleep(3600)

    while True:
        try:
            client = await get_client()
            logger.info("📅 Daily Backfill: Crawling past 7 days of HF daily papers...")

            from research.sources.papers import crawl_huggingface_historical
            from research.core.db import upsert_papers

            historical = await crawl_huggingface_historical(client, days_back=7)
            if historical:
                upsert_papers([p.to_dict() for p in historical])
                logger.info(f"📅 Daily Backfill: Upserted {len(historical)} historical HF papers at {datetime.now().isoformat()}")
            else:
                logger.warning("📅 Daily Backfill: No historical papers returned")

        except Exception as e:
            logger.error(f"📅 Daily Backfill error: {e}", exc_info=True)

        # Wait 24 hours (86400 seconds)
        await asyncio.sleep(86400)


@app.middleware("http")
async def log_request_timing(request, call_next):
    start_time = time.time()
    response = await call_next(request)
    duration = time.time() - start_time
    logger.info(f"HTTP {request.method} {request.url.path} completed in {duration:.4f}s | Status: {response.status_code}")
    response.headers["X-Process-Time"] = f"{duration:.4f}s"
    return response


# --- Request / Response Models ---

class ResearchRequest(BaseModel):
    query: str
    paper_id: Optional[str] = None
    paper_title: Optional[str] = None
    paper_abstract: Optional[str] = None
    history: Optional[list[dict]] = None


class DeepDiveRequest(BaseModel):
    paper_id: str
    title: str
    abstract: str = ""
    authors: list[str] = []
    date: str = ""
    tags: list[str] = []
    force: bool = False


# --- Shared HTTP client ---

_client: Optional[httpx.AsyncClient] = None


async def get_client() -> httpx.AsyncClient:
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(timeout=30.0, follow_redirects=True)
    return _client


_background_tasks = set()

@app.on_event("startup")
async def startup():
    """Initialize database and start scheduled background tasks."""
    from .core.db import init_db
    try:
        init_db()
        logger.info("Database initialized successfully.")
        
        # These in-process loops only run while the instance is awake. On hosts that
        # sleep when idle (Render free tier), .github/workflows/cron.yml calls
        # /api/admin/cron/* on a fixed schedule as the guaranteed path.
        client = await get_client()
        # 1. Immediately sync today's Hugging Face Daily papers (<500ms)
        from .sources.papers import sync_hf_daily_papers
        for coro in (
            sync_hf_daily_papers(client),
            # 2. Recurring fast HF Daily refresh (every 1 hour)
            _periodic_hf_daily_refresh(),
            # 3. Historical backfill (every 24h)
            _daily_backfill_scheduler(),
        ):
            task = asyncio.create_task(coro)
            _background_tasks.add(task)
            task.add_done_callback(_background_tasks.discard)
        logger.info("🟢 Scheduled: Fast HF Daily Refresh (every 1h) + Daily Backfill (every 24h)")
    except Exception as e:
        logger.error(f"Failed to initialize database: {e}")

@app.on_event("shutdown")
async def shutdown():
    global _client
    if _client and not _client.is_closed:
        await _client.aclose()


# ===================================================================
#  PAPERS
# ===================================================================

_last_trending_refresh: float = 0.0
_trending_memory_cache: dict[str, tuple[float, list[dict]]] = {}

async def _async_trigger_refresh():
    global _last_trending_refresh
    now = time.time()
    # Throttle background crawler to run at most once every 10 minutes (600s)
    if now - _last_trending_refresh < 600.0:
        return
    _last_trending_refresh = now
    try:
        client = await get_client()
        await get_trending_papers(client)
        _trending_memory_cache.clear()
    except Exception as e:
        logger.warning(f"Background paper refresh failed: {e}")


@app.get("/api/papers/trending")
async def papers_trending(page: int = 1, limit: int = 50, category: Optional[str] = None):
    """Get trending papers from HuggingFace + arXiv with SQL pagination (Instant < 1ms response)."""
    cache_key = f"{page}:{limit}:{category or ''}"
    now = time.time()
    
    # Return from in-memory cache instantly (< 1ms) if fresh within 60s
    if cache_key in _trending_memory_cache:
        timestamp, cached_res = _trending_memory_cache[cache_key]
        if now - timestamp < 60.0:
            return cached_res

    from .core.db import query_trending_papers
    from .sources.papers import sync_hf_daily_papers
    try:
        results = query_trending_papers(page=page, limit=limit, category=category)
        
        # Self-healing check: if database has no papers on page 1, sync today's HF papers immediately
        if not results and page == 1:
            if not category:
                logger.info("Feed is empty in DB. Triggering instant HuggingFace daily sync...")
                client = await get_client()
                await sync_hf_daily_papers(client)
                results = query_trending_papers(page=page, limit=limit, category=category)
            else:
                # Fallback to general trending papers if specific category has no entries yet
                results = query_trending_papers(page=page, limit=limit, category=None)

        # Populate in-memory cache
        _trending_memory_cache[cache_key] = (now, results)

        return results
    except Exception as e:
        logger.error(f"Trending papers failed: {e}", exc_info=True)
        return []


@app.post("/api/papers/sync")
async def papers_sync():
    """Trigger an immediate sync of HuggingFace daily papers into the database."""
    client = await get_client()
    from .sources.papers import sync_hf_daily_papers
    papers = await sync_hf_daily_papers(client)
    _trending_memory_cache.clear()
    return {"status": "ok", "synced_count": len(papers)}


@app.get("/api/papers/search")
async def papers_search(q: str = ""):
    """Search for papers matching query (local DB first, then HF/arXiv API fallbacks/merge)."""
    if not q.strip():
        return []
    
    from .core.db import search_local_papers
    
    logger.info(f"Performing search for query: '{q}'")
    # 1. Search local SQLite DB first (instant, works offline/without blocks)
    try:
        local_results = search_local_papers(q.strip(), limit=30)
        logger.info(f"Local database returned {len(local_results)} search results for '{q}'")
    except Exception as e:
        logger.error(f"Local database search failed: {e}")
        local_results = []
    
    # 2. Query external APIs in parallel (Hugging Face papers search + arXiv search)
    client = await get_client()
    
    async def fetch_hf():
        try:
            return await search_huggingface(client, q.strip())
        except Exception as e:
            logger.warning(f"HuggingFace search failed: {e}")
            return []
            
    async def fetch_arxiv():
        try:
            arxiv_papers = await asyncio.wait_for(
                search_arxiv(client, q.strip(), max_results=20),
                timeout=3.5
            )
            return [p.to_dict() for p in arxiv_papers]
        except Exception as e:
            logger.warning(f"arXiv search fallback failed or timed out: {e}")
            return []
            
    hf_papers, arxiv_papers = await asyncio.gather(
        fetch_hf(),
        fetch_arxiv()
    )
        
    # 3. Merge and deduplicate
    seen_ids = set()
    merged = []
    
    for p in local_results:
        p_id = p.get("id")
        if p_id and p_id not in seen_ids:
            seen_ids.add(p_id)
            merged.append(p)
            
    for p in hf_papers:
        p_id = p.to_dict().get("id") if isinstance(p, Paper) else p.get("id")
        if p_id and p_id not in seen_ids:
            seen_ids.add(p_id)
            merged.append(p.to_dict() if isinstance(p, Paper) else p)
            
    for p in arxiv_papers:
        p_id = p.get("id")
        if p_id and p_id not in seen_ids:
            seen_ids.add(p_id)
            merged.append(p)
            
    # 4. Sort by popularity (score DESC)
    merged.sort(key=lambda x: x.get("score", 0), reverse=True)

    logger.info(f"Merged search results for '{q}': {len(merged)} total papers")
    return merged


@app.get("/api/papers/daily")
async def papers_daily():
    """Get HuggingFace daily papers."""
    client = await get_client()
    try:
        papers = await fetch_huggingface_daily(client)
        return [p.to_dict() for p in papers]
    except Exception as e:
        logger.error(f"Daily papers failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/papers/thumbnail/{paper_id:path}")
@app.head("/api/papers/thumbnail/{paper_id:path}")
async def papers_thumbnail(paper_id: str, background_tasks: BackgroundTasks):
    """Get first page thumbnail of a paper as PNG (accelerated via Hugging Face Cloudflare CDN)."""
    from fastapi.responses import RedirectResponse
    paper_id = paper_id.strip()
    if not paper_id:
        raise HTTPException(status_code=400, detail="Invalid paper ID")

    # Fast path: Redirect directly to Hugging Face Cloudflare CDN (< 20ms response, zero backend PDF rendering)
    cdn_url = f"https://cdn-thumbnails.huggingface.co/social-thumbnails/papers/{paper_id}.png"
    return RedirectResponse(
        url=cdn_url,
        status_code=302,
        headers={"Cache-Control": "public, max-age=86400"}
    )


# ===================================================================
#  RESEARCH (chat with paper)
# ===================================================================

@app.post("/api/research")
async def research(req: ResearchRequest):
    """Chat with a paper via agent routing."""
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="Query is required")

    paper_title = req.paper_title
    paper_abstract = req.paper_abstract

    # Auto-recover paper abstract and title from database or arXiv if missing (e.g. from saved chat sessions)
    if req.paper_id and (not paper_abstract or not paper_title):
        try:
            from research.core.db import get_paper_by_id
            db_p = get_paper_by_id(req.paper_id)
            if db_p:
                paper_abstract = paper_abstract or db_p.get("abstract", "")
                paper_title = paper_title or db_p.get("title", "")
            else:
                from research.sources.papers import fetch_arxiv_paper_by_id
                client = await get_client()
                arxiv_p = await fetch_arxiv_paper_by_id(client, req.paper_id)
                if arxiv_p:
                    paper_abstract = paper_abstract or arxiv_p.get("abstract", "")
                    paper_title = paper_title or arxiv_p.get("title", "")
        except Exception:
            pass

    # Build context from paper
    context_parts = []
    if paper_title:
        context_parts.append(f"PAPER TITLE: {paper_title}")
    if paper_abstract:
        context_parts.append(f"ABSTRACT: {paper_abstract}")
    context = "\n\n".join(context_parts) if context_parts else "No paper context provided."

    try:
        result = await handle_chat_query(
            query=req.query,
            context=context,
            config=config,
            history=req.history,
        )
        return result.to_dict()
    except Exception as e:
        logger.error(f"Research query failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/research/stream")
async def research_stream(req: ResearchRequest):
    """Stream token-by-token chat response using Server-Sent Events (SSE)."""
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="Query is required")

    from fastapi.responses import StreamingResponse
    from research.agents.specialized import classify_query, chat_agent_stream

    paper_title = req.paper_title
    paper_abstract = req.paper_abstract

    # Auto-recover paper abstract and title from database or arXiv if missing (e.g. from saved chat sessions)
    if req.paper_id and (not paper_abstract or not paper_title):
        try:
            from research.core.db import get_paper_by_id
            db_p = get_paper_by_id(req.paper_id)
            if db_p:
                paper_abstract = paper_abstract or db_p.get("abstract", "")
                paper_title = paper_title or db_p.get("title", "")
            else:
                from research.sources.papers import fetch_arxiv_paper_by_id
                client = await get_client()
                arxiv_p = await fetch_arxiv_paper_by_id(client, req.paper_id)
                if arxiv_p:
                    paper_abstract = paper_abstract or arxiv_p.get("abstract", "")
                    paper_title = paper_title or arxiv_p.get("title", "")
        except Exception:
            pass

    context_parts = []
    if paper_title:
        context_parts.append(f"PAPER TITLE: {paper_title}")
    if paper_abstract:
        context_parts.append(f"ABSTRACT: {paper_abstract}")

    # Enrich with Hugging Face live metadata (code repo, models, datasets, spaces)
    if req.paper_id:
        try:
            client = await get_client()
            from research.sources.papers import fetch_paper_details
            hf_details = await fetch_paper_details(client, req.paper_id)
            if hf_details:
                if hf_details.get("githubRepo"):
                    stars_str = f" ({hf_details.get('githubStars')} stars)" if hf_details.get('githubStars') else ""
                    context_parts.append(f"OFFICIAL CODE REPOSITORY: {hf_details['githubRepo']}{stars_str}")
                if hf_details.get("projectPage"):
                    context_parts.append(f"PROJECT PAGE: {hf_details['projectPage']}")
                if hf_details.get("linkedModels"):
                    models = [m.get("id") for m in hf_details["linkedModels"] if m.get("id")][:5]
                    if models:
                        context_parts.append(f"LINKED HUGGING FACE MODELS: {', '.join(models)}")
                if hf_details.get("linkedDatasets"):
                    datasets = [d.get("id") for d in hf_details["linkedDatasets"] if d.get("id")][:5]
                    if datasets:
                        context_parts.append(f"LINKED DATASETS: {', '.join(datasets)}")
                if hf_details.get("linkedSpaces"):
                    spaces = [s.get("id") for s in hf_details["linkedSpaces"] if s.get("id")][:5]
                    if spaces:
                        context_parts.append(f"INTERACTIVE DEMOS / SPACES: {', '.join(spaces)}")
                if hf_details.get("upvotes"):
                    context_parts.append(f"COMMUNITY UPVOTES: {hf_details['upvotes']}")
        except Exception as e:
            logger.debug(f"HF details enrichment skipped: {e}")

    context = "\n\n".join(context_parts) if context_parts else "No paper context provided."

    agent_type = classify_query(req.query)
    agent_configs = {
        "summary": config.summary_agent,
        "math": config.math_agent,
        "visualization": config.viz_agent,
        "critique": config.critique_agent,
    }
    agent_config = agent_configs.get(agent_type, config.summary_agent)

    async def token_generator():
        yield f"data: {json.dumps({'type': 'start', 'agent': agent_type})}\n\n"
        try:
            async for token in chat_agent_stream(
                query=req.query,
                context=context,
                config=agent_config,
                history=req.history,
                agent_type=agent_type,
            ):
                yield f"data: {json.dumps({'type': 'token', 'token': token})}\n\n"
            yield f"data: {json.dumps({'type': 'done'})}\n\n"
        except Exception as e:
            logger.error(f"Chat streaming failed: {e}")
            yield f"data: {json.dumps({'type': 'error', 'message': str(e)})}\n\n"

    return StreamingResponse(token_generator(), media_type="text/event-stream")


# ===================================================================
#  DEEP DIVE
# ===================================================================

# Track in-progress deep dives to avoid duplicate generation
_generating: dict[str, bool] = {}


async def run_deep_dive_generation_sync(
    paper_id: str,
    title: str,
    abstract: str,
    authors: list[str],
    date: str,
    tags: list[str],
):
    """Worker task that runs the actual LLM generation of a deep-dive and caches it."""
    client = await get_client()
    try:
        _generating[paper_id] = True
        logger.info(f"Generating deep dive for {paper_id} in background task...")
        result = await generate_deep_dive(
            paper_id=paper_id,
            paper_title=title,
            paper_abstract=abstract,
            paper_authors=authors,
            paper_date=date,
            paper_tags=tags,
            config=config,
            client=client,
            cache=dd_cache,
            chunk_cache=chunk_cache,
        )
        logger.info(f"Successfully generated deep dive for {paper_id} in background task.")
        return result
    except Exception as e:
        logger.error(f"Failed to generate deep dive for {paper_id} in background task: {e}")
        # Remove placeholder from cache so the user doesn't get stuck with a stale placeholder
        try:
            dd_cache.delete(paper_id)
            logger.info(f"Cleared placeholder for {paper_id} due to generation failure.")
        except Exception as err:
            logger.error(f"Failed to clear placeholder for {paper_id}: {err}")
    finally:
        _generating.pop(paper_id, None)


@app.post("/api/deep-dive/generate")
async def deep_dive_generate(req: DeepDiveRequest, background_tasks: BackgroundTasks):
    """Generate a deep-dive article for a paper."""
    paper_id = req.paper_id.strip()
    if not paper_id:
        raise HTTPException(status_code=400, detail="paper_id is required")

    # If force, clear cache first
    if req.force:
        logger.info(f"Force regeneration requested for {paper_id}. Clearing cache...")
        try:
            dd_cache.delete(paper_id)
            logger.info(f"Cleared cache for {paper_id}")
        except Exception as e:
            logger.error(f"Failed to clear cache for {paper_id}: {e}")

    # Check cache first
    cached = dd_cache.get(paper_id)
    if cached:
        if cached.status == "generating":
            age = time.time() - cached.generated_at
            if age < 300:  # 5 minutes threshold for stale placeholders
                return {
                    "paper_id": paper_id,
                    "title": req.title,
                    "status": "generating",
                    "message": "Deep dive is being generated. Please check back shortly.",
                }
            else:
                logger.warning(f"Found stale generating placeholder for {paper_id} (age={age:.1f}s). Re-generating...")
        else:
            return cached.to_dict()

    # Check if already generating locally
    if paper_id in _generating:
        return {
            "paper_id": paper_id,
            "title": req.title,
            "status": "generating",
            "message": "Deep dive is being generated. Please check back shortly.",
        }

    # Put a placeholder in cache to mark as generating (shared across instances via object storage/disk)
    placeholder = DeepDiveResult(
        paper_id=paper_id,
        title=req.title,
        status="generating",
        generated_at=time.time(),
        abstract=req.abstract,
        authors=req.authors,
        date=req.date,
        tags=req.tags,
    )
    dd_cache.put(placeholder)

    # Launch generation as a background task on the event loop
    logger.info(f"Scheduling generation for {paper_id} as a local background task on the asyncio event loop.")
    task = asyncio.create_task(
        run_deep_dive_generation_sync(
            paper_id=paper_id,
            title=req.title,
            abstract=req.abstract,
            authors=req.authors,
            date=req.date,
            tags=req.tags,
        )
    )
    # Keep a strong reference so the task isn't garbage-collected mid-generation
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)
    return {
        "paper_id": paper_id,
        "title": req.title,
        "status": "generating",
        "message": "Deep dive is being generated.",
    }


@app.get("/api/deep-dive/stream")
async def deep_dive_stream(paper_id: str):
    """Generate and stream deep-dive article progress via Server-Sent Events."""
    from fastapi.responses import StreamingResponse
    paper_id = paper_id.strip()
    if not paper_id:
        raise HTTPException(status_code=400, detail="paper_id is required")

    # Fetch paper details from DB or arXiv API
    paper = None
    try:
        from research.core.db import get_connection, get_cursor, get_placeholder
        conn = get_connection()
        cursor = get_cursor(conn)
        query = "SELECT * FROM papers WHERE id = ?"
        cursor.execute(get_placeholder(query), (paper_id,))
        row = cursor.fetchone()
        conn.close()
        if row:
            paper = dict(row)
            try:
                paper["authors"] = json.loads(paper["authors"])
            except Exception:
                paper["authors"] = []
            try:
                paper["tags"] = json.loads(paper["tags"])
            except Exception:
                paper["tags"] = []
    except Exception as e:
        logger.warning(f"Error querying DB for paper {paper_id}: {e}")

    if not paper:
        try:
            client = await get_client()
            from research.sources.papers import search_arxiv
            arxiv_results = await search_arxiv(client, paper_id)
            if arxiv_results:
                paper = arxiv_results[0].to_dict()
        except Exception as e:
            logger.warning(f"Error fetching from arXiv for {paper_id}: {e}")

    if not paper:
        # Construct fallback paper dict with just the ID
        paper = {
            "id": paper_id,
            "title": f"Paper {paper_id}",
            "abstract": "",
            "authors": [],
            "date": "",
            "tags": [],
        }

    async def event_generator():
        queue = asyncio.Queue()

        async def progress_cb(status: str, metadata: Optional[dict] = None):
            payload = {"type": "progress", "status": status}
            if metadata:
                payload["metadata"] = metadata
            await queue.put(payload)

        async def run_gen():
            client = await get_client()
            try:
                result = await generate_deep_dive(
                    paper_id=paper_id,
                    paper_title=paper.get("title", ""),
                    paper_abstract=paper.get("abstract", ""),
                    paper_authors=paper.get("authors", []),
                    paper_date=paper.get("date", ""),
                    paper_tags=paper.get("tags", []),
                    config=config,
                    client=client,
                    cache=dd_cache,
                    chunk_cache=chunk_cache,
                    progress_callback=progress_cb,
                )
                await queue.put({"type": "result", "data": result.to_dict()})
            except Exception as e:
                logger.error(f"SSE Deep dive generation task failed for {paper_id}: {e}")
                await queue.put({"type": "error", "message": str(e)})
            finally:
                await queue.put(None)

        task = asyncio.create_task(run_gen())

        try:
            while True:
                event = await queue.get()
                if event is None:
                    break
                yield f"data: {json.dumps(event)}\n\n"
        except asyncio.CancelledError:
            logger.info(f"SSE connection for {paper_id} cancelled by client.")
            raise
        except Exception as e:
            logger.error(f"Error in SSE generator for {paper_id}: {e}")
            raise

    return StreamingResponse(event_generator(), media_type="text/event-stream")


@app.get("/api/deep-dive/available")
async def deep_dive_available():
    """List all available pre-generated deep dives."""
    return dd_cache.list_available()


@app.get("/api/deep-dive/{paper_id:path}")
async def deep_dive_get(paper_id: str):
    """Get a cached deep-dive by paper ID."""
    cached = dd_cache.get(paper_id)
    if cached:
        return cached.to_dict()
    raise HTTPException(status_code=404, detail="Deep dive not found. Generate it first.")


# ===================================================================
#  STATS & GRAPH
# ===================================================================

@app.get("/api/stats")
async def stats():
    """Compute stats from current papers."""
    client = await get_client()
    try:
        papers = await get_trending_papers(client)
    except Exception:
        papers = load_cached_papers()

    if not papers:
        return {
            "total_papers": 0,
            "sources": {},
            "top_domains": [],
            "trending_topics": [],
        }

    # Count categories
    cat_counts: Counter = Counter()
    tag_counts: Counter = Counter()
    source_counts: Counter = Counter()

    for p in papers:
        if p.category:
            cat_counts[p.category] += 1
        for t in p.tags:
            tag_counts[t] += 1
        source_counts[p.source] += 1

    top_domains = [
        {"name": name, "count": count}
        for name, count in cat_counts.most_common(12)
    ]

    # Trending topics: use tag frequency, compute a "multiplier" 
    # based on how many papers have this tag relative to average
    avg_count = max(1, sum(tag_counts.values()) / max(1, len(tag_counts)))
    trending_topics = []
    for name, count in tag_counts.most_common(10):
        multiplier = round(count / avg_count, 1)
        if multiplier < 1.0:
            multiplier = 1.0 + (count / max(1, len(papers)))
        trending_topics.append({
            "name": name,
            "count": count,
            "multiplier": round(max(1.1, multiplier), 1),
        })

    return {
        "total_papers": len(papers),
        "sources": dict(source_counts),
        "top_domains": top_domains,
        "trending_topics": trending_topics,
    }


@app.get("/api/graph")
async def graph():
    """Build a concept graph from papers."""
    client = await get_client()
    try:
        papers = await get_trending_papers(client)
    except Exception:
        papers = load_cached_papers()

    if not papers:
        return {"nodes": [], "links": []}

    # Build nodes from categories and tags
    node_map: dict[str, dict] = {}
    links: list[dict] = []
    link_set: set[tuple[str, str]] = set()

    for p in papers:
        cat = p.category or "Machine Learning"
        if cat not in node_map:
            node_map[cat] = {"id": cat, "group": "category", "val": 0}
        node_map[cat]["val"] += 1

        for tag in p.tags[:3]:
            if tag not in node_map:
                node_map[tag] = {"id": tag, "group": "tag", "val": 0}
            node_map[tag]["val"] += 1

            # Link tag to category
            pair = tuple(sorted([cat, tag]))
            if pair not in link_set and cat != tag:
                links.append({"source": cat, "target": tag})
                link_set.add(pair)

        # Link between co-occurring tags
        for i, t1 in enumerate(p.tags[:3]):
            for t2 in p.tags[i + 1:3]:
                pair = tuple(sorted([t1, t2]))
                if pair not in link_set and t1 != t2:
                    links.append({"source": t1, "target": t2})
                    link_set.add(pair)

    nodes = list(node_map.values())
    return {"nodes": nodes, "links": links}


# ===================================================================
#  DIAGNOSTICS & HEALTH
# ===================================================================

def _require_admin(x_admin_token: Optional[str]):
    """Admin endpoints are disabled unless ADMIN_TOKEN is set, and require it in X-Admin-Token."""
    import hmac
    admin_token = os.getenv("ADMIN_TOKEN")
    if not admin_token:
        raise HTTPException(status_code=403, detail="Forbidden: ADMIN_TOKEN is not configured on the server")
    if not x_admin_token or not hmac.compare_digest(x_admin_token, admin_token):
        raise HTTPException(status_code=403, detail="Forbidden: Invalid or missing admin token")


@app.post("/api/admin/cron/{job}")
async def run_cron_job(job: str, x_admin_token: Optional[str] = Header(None)):
    """Scheduled jobs, called by .github/workflows/cron.yml.

    refresh  - sync HF daily papers + full arXiv/GitHub trending refresh (was EventBridge 6h)
    backfill - re-crawl the past 7 days of HF daily papers (was EventBridge daily)
    """
    _require_admin(x_admin_token)
    client = await get_client()
    from .sources.papers import _refresh_papers_now, crawl_huggingface_historical
    from .core.db import upsert_papers

    started = time.time()
    if job == "refresh":
        hf_papers = await sync_hf_daily_papers(client)
        papers = await _refresh_papers_now(client)
        result = {"hf_daily_synced": len(hf_papers), "papers_refreshed": len(papers)}
    elif job == "backfill":
        historical = await crawl_huggingface_historical(client, days_back=7)
        if historical:
            upsert_papers([p.to_dict() for p in historical])
        result = {"historical_upserted": len(historical)}
    else:
        raise HTTPException(status_code=404, detail=f"Unknown cron job '{job}'")

    _trending_memory_cache.clear()
    duration = round(time.time() - started, 1)
    logger.info(f"⏰ Cron job '{job}' finished in {duration}s: {result}")
    return {"status": "success", "job": job, "duration_s": duration, **result}


@app.get("/api/admin/trigger_crawl")
async def trigger_crawl(x_admin_token: Optional[str] = Header(None)):
    """Manually trigger the papers crawl and return the result synchronously for debugging."""
    _require_admin(x_admin_token)

    client = await get_client()
    try:
        logger.info("Manually triggering papers crawl via admin endpoint...")
        from .sources.papers import _refresh_papers_now
        papers = await _refresh_papers_now(client)
        return {"status": "success", "papers_crawled": len(papers)}
    except Exception as e:
        logger.error(f"Manual papers crawl failed: {e}")
        return {"status": "failed", "error": str(e)}


@app.post("/api/admin/clear_cache")
async def clear_local_cache(x_admin_token: Optional[str] = Header(None)):
    """Clear all local disk caches (deep dives, PDF text, thumbnails, and chunk summaries)."""
    _require_admin(x_admin_token)
    try:
        import shutil
        if CACHE_DIR.exists():
            for item in CACHE_DIR.iterdir():
                if item.is_dir():
                    shutil.rmtree(item)
                    item.mkdir(parents=True, exist_ok=True)
                elif item.is_file():
                    item.unlink()
        logger.info("Successfully cleared all local cache directories.")
        return {"status": "success", "message": "Local disk cache cleared successfully"}
    except Exception as e:
        logger.error(f"Failed to clear local cache: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/health")
async def health():
    """Health check."""
    groq_ok = bool(os.getenv("GROQ_API_KEY"))
    or_ok = bool(os.getenv("OPENROUTER_API_KEY"))
    
    db_count = 0
    try:
        from .core.db import get_connection
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT count(*) FROM papers")
        row = cursor.fetchone()
        db_count = row[0] if row else 0
        conn.close()
    except Exception as e:
        logger.warning(f"Health check failed to query database: {e}")
        db_count = -1

    return {
        "status": "healthy",
        "version": "0.2.0",
        "groq_configured": groq_ok,
        "openrouter_configured": or_ok,
        "deep_dive_cache_count": len(dd_cache.list_available()),
        "database_paper_count": db_count,
    }

@app.get("/")
async def root():
    """Welcome root endpoint."""
    return {
        "message": "Welcome to Saraswati Research Engine API. Visit /health for status or /docs for documentation.",
        "version": "0.2.0",
        "status": "online"
    }