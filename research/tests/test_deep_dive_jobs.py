import asyncio
import json

import pytest

from research.agents.deep_dive import DeepDiveResult
from research.agents.deep_dive_jobs import HEARTBEAT, DeepDiveJobRegistry, classify_error


async def _collect(job, heartbeat_s=5.0):
    return [e async for e in job.subscribe(heartbeat_s=heartbeat_s)]


async def test_concurrent_requests_share_one_generation():
    registry = DeepDiveJobRegistry()
    runs = []
    release = asyncio.Event()

    async def runner(progress):
        runs.append(1)
        await progress("downloading_pdf")
        await release.wait()
        return {"status": "complete", "paper_id": "p1"}

    job_a, started_a = registry.get_or_start("p1", runner)
    job_b, started_b = registry.get_or_start("p1", runner)
    collectors = [asyncio.create_task(_collect(job_a)) for _ in range(3)]
    await asyncio.sleep(0)
    release.set()
    results = await asyncio.gather(*collectors)

    assert (started_a, started_b) == (True, False)
    assert job_a is job_b
    assert runs == [1]
    for events in results:
        assert [e["type"] for e in events] == ["progress", "result"]


async def test_late_subscriber_replays_progress_and_result():
    registry = DeepDiveJobRegistry()

    async def runner(progress):
        await progress("downloading_pdf")
        await progress("generating", {"digest_length_chars": 10})
        return {"status": "complete"}

    job, _ = registry.get_or_start("p2", runner)
    await job.task

    events = await _collect(registry.get("p2"))

    assert [e.get("status") or e["type"] for e in events] == ["downloading_pdf", "generating", "result"]


async def test_finished_job_lingers_then_expires():
    registry = DeepDiveJobRegistry(linger_s=0.05)

    async def runner(progress):
        return {"status": "complete"}

    job, _ = registry.get_or_start("p3", runner)
    await job.task
    assert registry.get("p3") is job
    assert not registry.is_running("p3")

    await asyncio.sleep(0.1)

    assert registry.get("p3") is None


async def test_heartbeats_while_generation_is_silent():
    registry = DeepDiveJobRegistry()
    release = asyncio.Event()

    async def runner(progress):
        await release.wait()
        return {"status": "complete"}

    job, _ = registry.get_or_start("p4", runner)
    seen = []

    async def consume():
        async for event in job.subscribe(heartbeat_s=0.02):
            seen.append(event)
            if seen.count(HEARTBEAT) >= 2:
                release.set()

    await asyncio.wait_for(consume(), timeout=2)

    assert seen.count(HEARTBEAT) >= 2
    assert seen[-1]["type"] == "result"


async def test_error_result_becomes_classified_error_event():
    registry = DeepDiveJobRegistry()

    async def runner(progress):
        return {"status": "error", "error_message": "RateLimitError: 429 tokens per minute exceeded"}

    job, _ = registry.get_or_start("p5", runner)
    await job.task

    events = await _collect(job)

    assert events == [{
        "type": "error",
        "code": "rate_limited",
        "message": "All AI providers are rate-limited right now. Please try again in a minute.",
    }]


async def test_runner_exception_becomes_error_event():
    registry = DeepDiveJobRegistry()

    async def runner(progress):
        raise RuntimeError("All models and retries failed. Last error: boom")

    job, _ = registry.get_or_start("p6", runner)
    await job.task

    events = await _collect(job)

    assert events[-1]["type"] == "error"
    assert events[-1]["code"] == "providers_unavailable"


@pytest.mark.parametrize("raw, code", [
    ("litellm.RateLimitError: Rate limit reached", "rate_limited"),
    ("Error code: 429", "rate_limited"),
    ("All models and retries failed", "providers_unavailable"),
    ("Request timed out", "timeout"),
    ("KeyError: 'chapters'", "generation_failed"),
])
def test_classify_error(raw, code):
    assert classify_error(raw)[0] == code


def _parse_sse(body: str) -> list[dict]:
    return [json.loads(line[len("data: "):]) for line in body.splitlines() if line.startswith("data: ")]


async def test_stream_reconnects_never_start_a_second_generation(client, server, monkeypatch):
    server.deep_dive_jobs = DeepDiveJobRegistry()
    calls = []
    release = asyncio.Event()

    async def fake_generate(**kwargs):
        calls.append(kwargs["paper_id"])
        await kwargs["progress_callback"]("generating", None)
        await release.wait()
        return DeepDiveResult(paper_id=kwargs["paper_id"], title=kwargs["paper_title"], chapters=[{"title": "c"}] * 3)

    async def fake_lookup(paper_id):
        return {"id": paper_id, "title": "T", "abstract": "", "authors": [], "date": "", "tags": []}

    monkeypatch.setattr(server, "generate_deep_dive", fake_generate)
    monkeypatch.setattr(server, "_lookup_paper", fake_lookup)

    async def open_stream():
        resp = await client.get("/api/deep-dive/stream", params={"paper_id": "2601.11111"})
        return _parse_sse(resp.text)

    streams = [asyncio.create_task(open_stream()) for _ in range(3)]
    await asyncio.sleep(0.05)
    release.set()
    results = await asyncio.gather(*streams)

    assert calls == ["2601.11111"]
    for events in results:
        assert events[-1]["type"] == "result"
        assert events[-1]["data"]["paper_id"] == "2601.11111"


async def test_generate_then_stream_attach_to_the_same_job(client, server, monkeypatch):
    """Regenerate used to POST /generate and then open the stream: two generations."""
    server.deep_dive_jobs = DeepDiveJobRegistry()
    calls = []
    release = asyncio.Event()

    async def fake_generate(**kwargs):
        calls.append(kwargs["paper_id"])
        await release.wait()
        return DeepDiveResult(paper_id=kwargs["paper_id"], title=kwargs["paper_title"])

    monkeypatch.setattr(server, "generate_deep_dive", fake_generate)
    monkeypatch.setattr(server.dd_cache, "delete", lambda paper_id: None)

    started = await client.post("/api/deep-dive/generate", json={
        "paper_id": "2601.22222", "title": "T", "force": True,
    })
    stream = asyncio.create_task(client.get("/api/deep-dive/stream", params={"paper_id": "2601.22222"}))
    await asyncio.sleep(0.05)
    release.set()
    events = _parse_sse((await stream).text)

    assert started.json()["status"] == "generating"
    assert calls == ["2601.22222"]
    assert events[-1]["type"] == "result"
