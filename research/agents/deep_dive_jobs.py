"""
Single-flight deep-dive jobs.

One generation runs per paper, independent of any HTTP connection. Every stream
request for that paper (first open, EventSource reconnect, "regenerate") attaches to
the same job, replays the events published so far, then follows live events, with a
heartbeat while the LLM is working so proxies don't cut an idle connection.
"""
import asyncio
import logging
from typing import AsyncIterator, Awaitable, Callable, Optional

logger = logging.getLogger("saraswati.deepdive.jobs")

HEARTBEAT = {"type": "heartbeat"}

ProgressCallback = Callable[[str, Optional[dict]], Awaitable[None]]
JobRunner = Callable[[ProgressCallback], Awaitable[dict]]


def classify_error(message: str) -> tuple[str, str]:
    """Map a raw generation error to (code, user-facing message)."""
    text = (message or "").lower()
    if any(s in text for s in ("rate_limit", "ratelimit", "rate limit", "429", "too many requests", "tokens per minute")):
        return "rate_limited", "All AI providers are rate-limited right now. Please try again in a minute."
    if "all models" in text or "402" in text or "credit" in text or "401" in text or "invalid api key" in text:
        return "providers_unavailable", "No AI provider could generate this deep dive right now. Please try again shortly."
    if "timeout" in text or "timed out" in text:
        return "timeout", "Generation timed out. Please try again."
    return "generation_failed", "Deep dive generation failed. Please try again."


class DeepDiveJob:
    def __init__(self, paper_id: str):
        self.paper_id = paper_id
        self.events: list[dict] = []
        self.done = False
        self.task: Optional[asyncio.Task] = None
        self._subscribers: set[asyncio.Queue] = set()

    def publish(self, event: dict):
        self.events.append(event)
        for q in self._subscribers:
            q.put_nowait(event)

    def finish(self):
        self.done = True
        for q in self._subscribers:
            q.put_nowait(None)

    async def subscribe(self, heartbeat_s: float = 15.0) -> AsyncIterator[dict]:
        """Yield past events, then live ones; yields HEARTBEAT when idle for heartbeat_s."""
        # No await between snapshotting the backlog and registering the queue, so no
        # event can be published in between and get lost.
        backlog = list(self.events)
        if self.done:
            for event in backlog:
                yield event
            return
        q: asyncio.Queue = asyncio.Queue()
        self._subscribers.add(q)
        try:
            for event in backlog:
                yield event
            while True:
                try:
                    event = await asyncio.wait_for(q.get(), timeout=heartbeat_s)
                except asyncio.TimeoutError:
                    yield HEARTBEAT
                    continue
                if event is None:
                    return
                yield event
        finally:
            self._subscribers.discard(q)


class DeepDiveJobRegistry:
    def __init__(self, linger_s: float = 60.0):
        # Finished jobs stay attachable briefly so a client reconnecting right after
        # completion (or failure) gets the final event instead of starting a new run.
        self.linger_s = linger_s
        self._jobs: dict[str, DeepDiveJob] = {}

    def get(self, paper_id: str) -> Optional[DeepDiveJob]:
        return self._jobs.get(paper_id)

    def is_running(self, paper_id: str) -> bool:
        job = self._jobs.get(paper_id)
        return bool(job and not job.done)

    def forget(self, paper_id: str):
        """Drop a finished job so the next request starts fresh (e.g. forced regeneration)."""
        job = self._jobs.get(paper_id)
        if job and job.done:
            del self._jobs[paper_id]

    def get_or_start(self, paper_id: str, runner: JobRunner) -> tuple[DeepDiveJob, bool]:
        """Attach to the job for paper_id, starting it with runner if none exists."""
        existing = self._jobs.get(paper_id)
        if existing:
            return existing, False
        job = DeepDiveJob(paper_id)
        self._jobs[paper_id] = job
        job.task = asyncio.create_task(self._run(job, runner))
        return job, True

    async def _run(self, job: DeepDiveJob, runner: JobRunner):
        async def progress(status: str, metadata: Optional[dict] = None):
            event = {"type": "progress", "status": status}
            if metadata:
                event["metadata"] = metadata
            job.publish(event)

        try:
            result = await runner(progress)
            if result.get("status") == "error":
                code, message = classify_error(result.get("error_message", ""))
                job.publish({"type": "error", "code": code, "message": message})
            else:
                job.publish({"type": "result", "data": result})
        except Exception as e:
            logger.error(f"Deep dive job for {job.paper_id} failed: {e}", exc_info=True)
            code, message = classify_error(str(e))
            job.publish({"type": "error", "code": code, "message": message})
        finally:
            job.finish()
            asyncio.get_running_loop().call_later(self.linger_s, self._expire, job)

    def _expire(self, job: DeepDiveJob):
        if self._jobs.get(job.paper_id) is job:
            del self._jobs[job.paper_id]
