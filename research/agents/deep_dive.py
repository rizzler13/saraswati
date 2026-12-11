"""
Deep-dive article generation for Saraswati.

Pipeline:
  1. Download PDF from arXiv
  2. Parse with PyMuPDF
  3. Generate structured deep-dive with LLM
  4. Cache result
"""
import asyncio
import json
import logging
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Optional

import httpx

from .specialized import (
    ContentBlock,
    Chapter,
    generate_deep_dive_content,
)
from ..core.config import ResearchConfig

logger = logging.getLogger("saraswati.deepdive")


@dataclass
class DeepDiveResult:
    """Complete deep-dive article."""
    paper_id: str
    title: str
    subtitle: str = ""
    authors: list[str] = field(default_factory=list)
    date: str = ""
    tags: list[str] = field(default_factory=list)
    abstract: str = ""
    chapters: list[dict] = field(default_factory=list)
    citations: list[str] = field(default_factory=list)
    figures: list[dict] = field(default_factory=list)
    artifacts: dict = field(default_factory=dict)
    generated_at: float = 0.0
    generation_time_s: float = 0.0
    source_url: str = ""
    status: str = "complete"
    error_message: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


from ..core.storage import get_s3_client, get_bucket_name

class DeepDiveCache:
    """Object storage (S3-compatible) and file-based cache for deep-dive articles."""

    def __init__(self, cache_dir: str = "data/cache/deep_dives", ttl: int = 86400 * 7):
        self.cache_dir = Path(cache_dir)
        self.ttl = ttl
        self.bucket_name = get_bucket_name()
        self.s3 = get_s3_client()
        self.cache_dir.mkdir(parents=True, exist_ok=True)

    def delete(self, paper_id: str):
        """Remove a cached deep dive (or placeholder) from object storage and local disk."""
        key_name = self._key(paper_id)
        if self.s3:
            self.s3.delete_object(Bucket=self.bucket_name, Key=f"deep_dives/{key_name}")
        path = self.cache_dir / key_name
        if path.exists():
            path.unlink()

    def _candidate_keys(self, paper_id: str) -> list[str]:
        raw = str(paper_id).strip()
        candidates = [
            raw.replace("/", "_").replace(".", "_") + ".json",
            raw.replace("/", "_") + ".json",
            raw + ".json",
        ]
        import re
        no_v = re.sub(r'v\d+$', '', raw)
        if no_v != raw:
            candidates.append(no_v.replace("/", "_").replace(".", "_") + ".json")
            candidates.append(no_v.replace("/", "_") + ".json")
        seen = set()
        return [k for k in candidates if not (k in seen or seen.add(k))]

    def _key(self, paper_id: str) -> str:
        return paper_id.replace("/", "_").replace(".", "_") + ".json"

    def get(self, paper_id: str) -> Optional[DeepDiveResult]:
        from dataclasses import fields
        valid_keys = {f.name for f in fields(DeepDiveResult)}
        candidate_keys = self._candidate_keys(paper_id)

        # 1. Try S3 candidate keys
        if self.s3:
            for key_name in candidate_keys:
                try:
                    s3_key = f"deep_dives/{key_name}"
                    resp = self.s3.get_object(Bucket=self.bucket_name, Key=s3_key)
                    data = json.loads(resp["Body"].read().decode("utf-8"))
                    filtered_data = {k: v for k, v in data.items() if k in valid_keys}
                    return DeepDiveResult(**filtered_data)
                except Exception as e:
                    if "NoSuchKey" not in str(type(e)) and "404" not in str(e):
                        logger.warning(f"S3 cache read failed for {paper_id} ({key_name}): {e}")
                    continue

        # 2. Always check local disk cache as fallback
        for key_name in candidate_keys:
            path = self.cache_dir / key_name
            if path.exists():
                try:
                    data = json.loads(path.read_text())
                    filtered_data = {k: v for k, v in data.items() if k in valid_keys}
                    return DeepDiveResult(**filtered_data)
                except Exception as e:
                    logger.warning(f"Disk cache read failed for {paper_id} ({key_name}): {e}")
                    continue

        return None

    def _evict_old_cache(self, max_bytes: int = 50 * 1024 * 1024):
        """Cap local disk cache directory at max_bytes (default 50 MB) using LRU eviction."""
        try:
            if not self.cache_dir.exists():
                return
            files = [p for p in self.cache_dir.glob("*.json") if p.is_file()]
            total_size = sum(p.stat().st_size for p in files)
            if total_size <= max_bytes:
                return

            files.sort(key=lambda p: p.stat().st_mtime)
            for p in files:
                if total_size <= max_bytes * 0.7:
                    break
                try:
                    sz = p.stat().st_size
                    p.unlink()
                    total_size -= sz
                    logger.info(f"Evicted old deep dive cache file {p.name} ({sz} bytes)")
                except Exception:
                    pass
        except Exception as e:
            logger.warning(f"Cache eviction failed: {e}")

    def put(self, result: DeepDiveResult):
        key_name = self._key(result.paper_id)
        data_str = json.dumps(result.to_dict(), indent=2)
        
        # Always save to local disk cache first
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            self._evict_old_cache()
            path = self.cache_dir / key_name
            path.write_text(data_str)
            logger.info(f"Successfully cached {result.paper_id} to local disk.")
        except Exception as e:
            logger.warning(f"Disk cache write failed for {result.paper_id}: {e}")

        # Also save to S3 if configured
        if self.s3:
            try:
                s3_key = f"deep_dives/{key_name}"
                self.s3.put_object(
                    Bucket=self.bucket_name,
                    Key=s3_key,
                    Body=data_str,
                    ContentType="application/json"
                )
                logger.info(f"Successfully cached {result.paper_id} to S3.")
            except Exception as e:
                logger.warning(f"S3 cache write failed for {result.paper_id}: {e}")

        # Also index in database for sub-20ms instant listings
        try:
            from ..core.db import upsert_deep_dive_index
            snippet = (result.abstract or "")[:300]
            if not snippet and result.chapters:
                first_ch = result.chapters[0]
                snippet = (first_ch.get("lede") or "")[:300]
            word_count = sum(len(str(c.get("content", ""))) for c in result.chapters) // 5
            read_time = max(3, min(25, word_count // 200))
            upsert_deep_dive_index({
                "paper_id": result.paper_id,
                "title": result.title,
                "category": result.tags[0] if result.tags else "General",
                "tags": result.tags,
                "generated_at": result.generated_at or time.time(),
                "status": result.status or "complete",
                "reading_time_min": read_time,
                "summary_snippet": snippet
            })
        except Exception as e:
            logger.warning(f"Failed to upsert deep dive index in db: {e}")

    def list_available(self) -> list[dict]:
        # 1. Fast path: query database index (instant < 20ms)
        try:
            from ..core.db import get_deep_dives_index, upsert_deep_dive_index
            db_results = get_deep_dives_index(limit=150)
            if db_results and len(db_results) > 0:
                return db_results
        except Exception as e:
            logger.warning(f"Database deep dive index query failed: {e}")

        seen_ids = set()
        results = []

        # 2. Backfill path: gather from S3 once and seed database index
        if self.s3:
            try:
                resp = self.s3.list_objects_v2(Bucket=self.bucket_name, Prefix="deep_dives/")
                for obj in resp.get("Contents", []):
                    key = obj["Key"]
                    if not key.endswith(".json"):
                        continue
                    try:
                        get_resp = self.s3.get_object(Bucket=self.bucket_name, Key=key)
                        data = json.loads(get_resp["Body"].read().decode("utf-8"))
                        pid = data.get("paper_id", "")
                        if pid and pid not in seen_ids:
                            seen_ids.add(pid)
                            item = {
                                "paper_id": pid,
                                "title": data.get("title", ""),
                                "category": data.get("tags", ["General"])[0] if data.get("tags") else "General",
                                "tags": data.get("tags", []),
                                "generated_at": data.get("generated_at", 0),
                                "status": data.get("status", "complete"),
                                "reading_time_min": 6,
                                "summary_snippet": (data.get("abstract") or "")[:300],
                            }
                            results.append(item)
                            # Seed DB index for future fast queries
                            try:
                                upsert_deep_dive_index(item)
                            except Exception:
                                pass
                    except Exception:
                        continue
            except Exception as e:
                logger.warning(f"S3 list objects failed: {e}")

        # 3. Gather from local disk cache
        if self.cache_dir.exists():
            for path in self.cache_dir.glob("*.json"):
                try:
                    data = json.loads(path.read_text())
                    pid = data.get("paper_id", "")
                    if pid and pid not in seen_ids:
                        seen_ids.add(pid)
                        item = {
                            "paper_id": pid,
                            "title": data.get("title", ""),
                            "category": data.get("tags", ["General"])[0] if data.get("tags") else "General",
                            "tags": data.get("tags", []),
                            "generated_at": data.get("generated_at", 0),
                            "status": data.get("status", "complete"),
                            "reading_time_min": 6,
                            "summary_snippet": (data.get("abstract") or "")[:300],
                        }
                        results.append(item)
                        try:
                            upsert_deep_dive_index(item)
                        except Exception:
                            pass
                except Exception:
                    continue

        results.sort(key=lambda x: x.get("generated_at", 0), reverse=True)
        return results


async def _download_and_parse_pdf(
    paper_id: str,
    client: httpx.AsyncClient,
) -> tuple[str, list[dict]]:
    """Download PDF and extract both text and figures.
    Returns (full_text, figures_list)."""
    pdf_url = f"https://arxiv.org/pdf/{paper_id}.pdf"
    headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    }

    try:
        resp = await client.get(pdf_url, headers=headers, timeout=15.0, follow_redirects=True)
        if resp.status_code != 200:
            logger.warning(f"PDF download failed: {resp.status_code}")
            return "", []

        pdf_bytes = resp.content

        # PyMuPDF is CPU-bound; run it off the event loop so other requests keep flowing
        from ..parsing.pdf_parser import extract_text_from_pdf, extract_figures_from_pdf
        full_text = await asyncio.to_thread(extract_text_from_pdf, pdf_bytes, 25)
        figures = await asyncio.to_thread(extract_figures_from_pdf, pdf_bytes, 6, 8000)

        return full_text, figures

    except Exception as e:
        logger.warning(f"PDF download/parse failed: {e}")
        return "", []


async def _notify_progress(cb, status: str, metadata: Optional[dict] = None):
    if not cb:
        return
    try:
        import inspect
        if inspect.iscoroutinefunction(cb):
            await cb(status, metadata)
        else:
            cb(status, metadata)
    except Exception as exc:
        logger.warning(f"Error calling progress callback with status '{status}': {exc}")


async def generate_deep_dive(
    paper_id: str,
    paper_title: str,
    paper_abstract: str,
    paper_authors: list[str],
    paper_date: str,
    paper_tags: list[str],
    config: ResearchConfig,
    client: httpx.AsyncClient,
    cache: DeepDiveCache,
    chunk_cache=None,
    progress_callback=None,
) -> DeepDiveResult:
    """Generate a full deep-dive article for a paper.

    Pipeline:
      1. Check deep dive cache → return if complete
      2. Download PDF → cache raw text + figures
      3. Chunk → summarize → build digest (all cached)
      4. Generate structured deep dive with compact digest
      5. Cache final result
    """
    from ..core.chunker import ChunkCache, prepare_paper_digest

    start_time = time.time()

    # Check deep dive cache
    cached = cache.get(paper_id)
    if cached and cached.status != "generating" and cached.status != "error":
        await _notify_progress(progress_callback, "complete", {"cache_hit": True})
        return cached

    # --- Step 1: Get PDF text & HuggingFace metadata ---
    logger.info(f"Generating deep-dive for: {paper_title}")

    # Fetch HuggingFace paper details (code repo, stars, models, datasets, spaces)
    from ..sources.papers import fetch_paper_details
    hf_details = await fetch_paper_details(client, paper_id)
    artifacts = {}
    if hf_details:
        artifacts = {
            "github_repo": hf_details.get("githubRepo"),
            "github_stars": hf_details.get("githubStars"),
            "project_page": hf_details.get("projectPage"),
            "linked_models": [m.get("id") for m in hf_details.get("linkedModels", []) if m.get("id")],
            "linked_datasets": [d.get("id") for d in hf_details.get("linkedDatasets", []) if d.get("id")],
            "linked_spaces": [s.get("id") for s in hf_details.get("linkedSpaces", []) if s.get("id")],
            "hf_upvotes": hf_details.get("upvotes", 0),
        }

    full_text = ""
    figures = []
    fig_pages = []

    # Check PDF text cache first
    if chunk_cache:
        pdf_cached = chunk_cache.get_pdf_text(paper_id)
        if pdf_cached:
            full_text = pdf_cached["text"]
            fig_pages = pdf_cached.get("fig_pages", [])
            logger.info(f"PDF text cache hit for {paper_id} ({len(full_text)} chars)")

    if not full_text:
        # Download and parse PDF
        await _notify_progress(progress_callback, "downloading_pdf")
        download_start = time.time()
        full_text, figures = await _download_and_parse_pdf(paper_id, client)
        fig_pages = [fig["page"] for fig in figures]
        download_duration = round(time.time() - download_start, 2)
        logger.info(f"PDF download & parse took {download_duration}s")

        # Cache the extracted PDF text for future reuse
        if full_text and chunk_cache:
            chunk_cache.put_pdf_text(paper_id, full_text, fig_pages)
            logger.info(f"Cached PDF text for {paper_id} ({len(full_text)} chars)")
    else:
        download_duration = 0.0

    if not full_text:
        fallback_parts = [paper_abstract]
        if artifacts.get("github_repo"):
            fallback_parts.append(f"Official Repository: {artifacts['github_repo']}")
        if artifacts.get("linked_models"):
            fallback_parts.append(f"Open Weights / Models: {', '.join(artifacts['linked_models'])}")
        if artifacts.get("linked_datasets"):
            fallback_parts.append(f"Associated Datasets: {', '.join(artifacts['linked_datasets'])}")
        full_text = "\n\n".join(fallback_parts)

    # --- Step 2: Build paper digest via chunking pipeline ---
    paper_digest = None
    reduction_pct = 0
    chunk_duration = 0.0
    if chunk_cache:
        # Check digest cache first (if pre-computed)
        cached_digest = chunk_cache.get_paper_digest(paper_id)
        if cached_digest:
            paper_digest = cached_digest
            logger.info(f"Paper digest cache hit for {paper_id}")
        else:
            logger.info(f"Using direct single-pass generation for {paper_id} ({len(full_text)} chars)")
            paper_digest = None

    # --- Step 3: Generate structured deep dive content ---
    try:
        await _notify_progress(progress_callback, "generating", {
            "digest_length_chars": len(paper_digest) if paper_digest else len(full_text),
            "digest_reduction_pct": reduction_pct,
            "chunk_time_s": chunk_duration
        })
        structured = await generate_deep_dive_content(
            paper_title=paper_title,
            paper_abstract=paper_abstract,
            paper_authors=paper_authors,
            paper_tags=paper_tags,
            full_text=full_text,
            config=config.deep_dive_agent,  # Use dedicated deep_dive_agent config
            fig_pages=fig_pages,
            paper_digest=paper_digest,
        )

        # Sanitize chapters: eliminate stray strings, rescue leaked figure explanations, and prune empty benchmarks
        raw_chapters = structured.get("chapters", [])
        clean_chapters = []
        leaked_explanations = []

        if isinstance(raw_chapters, list):
            for item in raw_chapters:
                if isinstance(item, dict):
                    if item.get("title") or item.get("number"):
                        clean_blocks = []
                        for b in item.get("content", []):
                            if isinstance(b, dict):
                                if b.get("type") == "benchmark":
                                    if b.get("rows") and len(b["rows"]) > 0:
                                        clean_blocks.append(b)
                                else:
                                    clean_blocks.append(b)
                        item["content"] = clean_blocks
                        clean_chapters.append(item)
                    elif "explanation" in item:
                        leaked_explanations.append(item)
                elif isinstance(item, list):
                    for sub in item:
                        if isinstance(sub, dict) and "explanation" in sub:
                            leaked_explanations.append(sub)

        # Merge figure explanations from LLM JSON or rescued array
        explanations = structured.get("figure_explanations") or leaked_explanations or []
        for i, fig in enumerate(figures):
            if i < len(explanations) and isinstance(explanations[i], dict):
                fig["title"] = explanations[i].get("title", f"Figure {i+1}")
                fig["explanation"] = explanations[i].get("explanation", "Visual representation from the paper.")
            else:
                fig["title"] = f"Figure {i+1}"
                fig["explanation"] = "Visual asset from the paper."

        generation_time = time.time() - start_time

        # Anti-downgrade protection: NEVER overwrite a richer, superior existing cache
        existing = cache.get(paper_id)
        if existing and existing.status == "complete" and len(existing.chapters) > len(clean_chapters):
            logger.warning(
                f"Existing cache for {paper_id} has {len(existing.chapters)} chapters "
                f"vs newly generated {len(clean_chapters)}. Preserving superior existing cache!"
            )
            return existing

        status = "complete"
        if len(clean_chapters) < 3:
            logger.warning(f"Generation for {paper_id} produced only {len(clean_chapters)} chapters.")
            if existing and existing.status == "complete":
                return existing
            status = "incomplete"

        result = DeepDiveResult(
            paper_id=paper_id,
            title=paper_title,
            subtitle=structured.get("subtitle", ""),
            authors=paper_authors,
            date=paper_date,
            tags=paper_tags,
            abstract=paper_abstract,
            chapters=clean_chapters,
            citations=structured.get("citations", []),
            figures=figures,
            artifacts=artifacts,
            generated_at=time.time(),
            generation_time_s=round(generation_time, 1),
            source_url=f"https://arxiv.org/abs/{paper_id}",
            status=status,
        )
        await _notify_progress(progress_callback, "complete", {
            "total_chapters": len(result.chapters),
            "generation_time_s": result.generation_time_s,
            "model_used": config.deep_dive_agent.model
        })

    except Exception as e:
        logger.error(f"Deep dive generation failed: {e}")
        generation_time = time.time() - start_time
        result = DeepDiveResult(
            paper_id=paper_id,
            title=paper_title,
            subtitle="Generation Failed",
            authors=paper_authors,
            date=paper_date,
            tags=paper_tags,
            abstract=paper_abstract,
            chapters=[{
                "title": "Error Generating Deep Dive",
                "subtitle": "An unexpected error occurred during generation",
                "sections": [{
                    "heading": "Error Details",
                    "content": f"Failed to generate deep dive: {str(e)}. Please check your API keys or try again later.",
                    "block_type": "text"
                }]
            }],
            figures=[],
            artifacts=artifacts,
            generated_at=time.time(),
            generation_time_s=round(generation_time, 1),
            source_url=f"https://arxiv.org/abs/{paper_id}",
            status="error",
            error_message=str(e),
        )
        await _notify_progress(progress_callback, "error", {"error_message": str(e)})

    # Cache result only if complete
    if result.status == "complete":
        cache.put(result)
    return result