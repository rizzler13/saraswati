"""
LiteLLM wrapper with fallback routing, key rotation, and caching.

Core philosophy: never let a single provider failure kill the request.
Try primary -> alt key -> fallback -> emergency, cache aggressively.
"""
import asyncio
import hashlib
import json
import logging
import os
import time
from typing import Optional

import litellm

logger = logging.getLogger(__name__)

# Suppress litellm noise and disable problematic callbacks
litellm.suppress_debug_info = True
litellm.set_verbose = False
litellm.success_callback = []
litellm.failure_callback = []

# In-memory semantic cache (replace with Redis later)
_cache: dict[str, str] = {}
_MAX_CACHE = 2000


def _cache_key(model: str, messages: list[dict]) -> str:
    raw = json.dumps({"model": model, "messages": messages}, sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


# ===========================================================================
#  API KEY ROTATION
# ===========================================================================

def _get_api_keys(provider: str) -> list[str]:
    """Get all available API keys for a provider (primary + alternates).

    Checks for:
      CEREBRAS_API_KEY, CEREBRAS_ALT_API_KEY, CEREBRAS_ALT2_API_KEY, ...
      GROQ_API_KEY, GROQ_ALT_API_KEY, ...
      OPENROUTER_API_KEY, OPENROUTER_ALT_API_KEY, ...
    """
    prefix = provider.upper()
    keys = []

    # Primary key
    primary = os.getenv(f"{prefix}_API_KEY")
    if primary:
        keys.append(primary.strip())

    # Alt keys: _ALT_API_KEY, _ALT2_API_KEY, _ALT3_API_KEY, ...
    alt = os.getenv(f"{prefix}_ALT_API_KEY")
    if alt:
        keys.append(alt.strip())
    for i in range(2, 6):
        alt_n = os.getenv(f"{prefix}_ALT{i}_API_KEY")
        if alt_n:
            keys.append(alt_n.strip())

    return keys


def _provider_from_model(model: str) -> str:
    """Extract provider name from model string."""
    if model.startswith("groq/"):
        return "groq"
    elif model.startswith("openrouter/"):
        return "openrouter"
    elif model.startswith("cerebras/"):
        return "cerebras"
    return ""


class ProviderRateLimiter:
    """Intelligent sliding-window rate limiter tracking RPM (Requests Per Minute)
    and TPM (Tokens Per Minute) per provider key."""
    def __init__(self):
        self._usage: dict[str, dict[str, dict]] = {}
        self._lock = asyncio.Lock()
        self.LIMITS = {
            "groq": {"tpm": 12000, "rpm": 25},      # Groq free tier limit (14k TPM max)
            "cerebras": {"tpm": 50000, "rpm": 50},  # Cerebras limits
            "openrouter": {"tpm": 15000, "rpm": 15},# OpenRouter free tier
            "default": {"tpm": 12000, "rpm": 25},
        }

    async def acquire(self, provider: str, key_str: Optional[str], estimated_tokens: int = 1500):
        if not provider:
            return
        key_id = (key_str or "default")[:12]
        async with self._lock:
            now = time.time()
            cutoff = now - 60.0

            if provider not in self._usage:
                self._usage[provider] = {}
            if key_id not in self._usage[provider]:
                self._usage[provider][key_id] = {"requests": [], "tokens": []}

            data = self._usage[provider][key_id]

            # Prune entries older than 60s
            data["requests"] = [t for t in data["requests"] if t > cutoff]
            data["tokens"] = [(t, c) for t, c in data["tokens"] if t > cutoff]

            limits = self.LIMITS.get(provider, self.LIMITS["default"])
            max_tpm = limits["tpm"]
            max_rpm = limits["rpm"]

            current_tpm = sum(c for _, c in data["tokens"])
            current_rpm = len(data["requests"])

            if current_rpm >= max_rpm or (current_tpm + estimated_tokens) > max_tpm:
                oldest = now
                if data["requests"]:
                    oldest = min(oldest, data["requests"][0])
                if data["tokens"]:
                    oldest = min(oldest, data["tokens"][0][0])
                
                wait_time = max(0.5, 60.2 - (now - oldest))
                logger.info(
                    f"RateLimiter: {provider} key pacing request ({current_tpm}/{max_tpm} TPM, {current_rpm}/{max_rpm} RPM). "
                    f"Waiting {wait_time:.2f}s..."
                )
                await asyncio.sleep(wait_time)
                
                # Re-prune after wait
                now = time.time()
                cutoff = now - 60.0
                data["requests"] = [t for t in data["requests"] if t > cutoff]
                data["tokens"] = [(t, c) for t, c in data["tokens"] if t > cutoff]

            # Record request
            data["requests"].append(now)
            data["tokens"].append((now, estimated_tokens))

_rate_limiter = ProviderRateLimiter()

_cooldowns: dict[str, float] = {}

def _mark_cooldown(model: str, duration: float = 4.0):
    if model:
        _cooldowns[model] = time.time() + duration
        logger.warning(f"Model {model} placed on cooldown for {duration}s")

def _is_in_cooldown(model: str) -> bool:
    if not model:
        return False
    expiry = _cooldowns.get(model, 0.0)
    if expiry > time.time():
        return True
    return False


async def complete(
    model: str,
    messages: list[dict],
    fallback: Optional[str] = None,
    emergency: Optional[str] = None,
    temperature: float = 0.3,
    max_tokens: int = 2048,
    api_key: Optional[str] = None,
    response_format: Optional[dict] = None,
) -> str:
    """
    Call LiteLLM with automatic fallback routing and key rotation.

    For each model in the chain (primary → fallback → emergency):
      1. Try the primary API key
      2. On rate limit / key error → try alternate keys for the same model
      3. On model failure → move to next model in chain

    Returns the completion text.
    """
    # Check cache 
    key = _cache_key(model, messages)
    if key in _cache:
        logger.debug(f"Cache hit: {key}")
        return _cache[key]

    all_models = [m for m in [model, fallback, emergency] if m]
    # Always include reliable high-speed working models if present in env
    default_chain = []
    if os.getenv("GROQ_API_KEY"):
        default_chain.extend(["groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b"])
    if os.getenv("CEREBRAS_API_KEY"):
        default_chain.extend(["cerebras/gpt-oss-120b", "cerebras/gemma-4-31b"])
    if os.getenv("OPENROUTER_API_KEY"):
        default_chain.append("openrouter/openrouter/free")

    for default_fb in default_chain:
        if default_fb not in all_models:
            all_models.append(default_fb)

    backoffs = [1.0, 3.0, 5.0]
    last_error = None

    for attempt in range(3):
        # Filter out models that are on cooldown
        models_to_try = [m for m in all_models if not _is_in_cooldown(m)]
        
        # If all models are on cooldown, ignore cooldown and try them all anyway
        if not models_to_try:
            models_to_try = all_models

        for m in models_to_try:
            provider = _provider_from_model(m)

            kwargs = {}
            model_to_call = m

            if response_format:
                kwargs["response_format"] = response_format

            # Build list of API keys to try for this model
            if api_key:
                # Caller specified a key explicitly
                keys_to_try = [api_key]
            elif provider:
                keys_to_try = _get_api_keys(provider)
            else:
                keys_to_try = [None]

            if not keys_to_try:
                keys_to_try = [None]

            for key_idx, current_key in enumerate(keys_to_try):
                try:
                    key_label = f"key#{key_idx+1}" if len(keys_to_try) > 1 else "primary"
                    logger.info(f"Attempt {attempt+1}/3 - Trying model: {m} ({key_label})")

                    # Calculate estimated prompt input tokens + max_tokens
                    input_text_len = sum(len(str(msg.get("content", ""))) for msg in messages)
                    est_tokens = (input_text_len // 4) + max_tokens
                    await _rate_limiter.acquire(provider, current_key, est_tokens)

                    response = await litellm.acompletion(
                        model=model_to_call,
                        messages=messages,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        api_key=current_key,
                        timeout=45,
                        num_retries=0,
                        max_retries=0,
                        **kwargs,
                    )
                    content = response.choices[0].message.content or ""
                    finish_reason = getattr(response.choices[0], "finish_reason", None)

                    # Cache the result
                    if len(_cache) < _MAX_CACHE:
                        _cache[key] = content

                    return content

                except Exception as e:
                    last_error = e
                    err_str = str(e).lower()
                    is_credit_error = (
                        "402" in err_str
                        or "payment_required" in err_str
                        or "payment required" in err_str
                        or "visit your billing tab" in err_str
                        or "out of credits" in err_str
                    )

                    if is_credit_error:
                        logger.warning(f"Credit/Payment error on {m} ({key_label}). Marking model on 1h cooldown...")
                        _mark_cooldown(m, duration=3600.0)
                        break

                    is_rate_limit = (
                        "rate_limit" in err_str
                        or "ratelimit" in err_str
                        or "429" in err_str
                        or "too many requests" in err_str
                        or "tokens per minute" in err_str
                    )
                    is_key_error = (
                        is_rate_limit
                        or "402" in err_str
                        or "credit" in err_str
                        or "payment" in err_str
                        or "401" in err_str
                        or "unauthorized" in err_str
                        or "invalid api key" in err_str
                    )

                    if is_key_error:
                        if key_idx < len(keys_to_try) - 1:
                            reason = "Rate limited" if is_rate_limit else "Key/Credit error"
                            logger.warning(
                                f"{reason} on {m} (key#{key_idx+1}), "
                                f"rotating to key#{key_idx+2}..."
                            )
                            await asyncio.sleep(0.5)
                            continue
                        else:
                            logger.warning(
                                f"Key/Rate errors on {m} (all keys exhausted). Falling to next model in chain..."
                            )
                            if is_rate_limit:
                                _mark_cooldown(m)
                            await asyncio.sleep(0.5)
                            break
                    else:
                        logger.warning(f"Model {m} failed: {e}. Falling to next model in chain...")
                        await asyncio.sleep(0.5)
                        break

        # If we finished trying all models in this attempt, sleep briefly before retrying
        if attempt < 2:
            backoff_time = backoffs[attempt]
            logger.warning(
                f"Attempt {attempt+1}/3 failed across tried models. Sleeping for {backoff_time}s before next attempt..."
            )
            await asyncio.sleep(backoff_time)

    error_msg = f"All models and retries failed. Last error: {last_error}"
    logger.error(error_msg)
    raise RuntimeError(error_msg)


async def complete_stream(
    model: str,
    messages: list[dict],
    fallback: Optional[str] = None,
    emergency: Optional[str] = None,
    temperature: float = 0.3,
    max_tokens: int = 2048,
):
    """Call LiteLLM with streaming token output, falling back gracefully."""
    all_models = [m for m in [model, fallback, emergency] if m]
    if os.getenv("GROQ_API_KEY"):
        all_models.extend(["groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b"])
    if os.getenv("CEREBRAS_API_KEY"):
        all_models.extend(["cerebras/gpt-oss-120b", "cerebras/gemma-4-31b"])

    for m in all_models:
        if _is_in_cooldown(m):
            continue
        provider = _provider_from_model(m)
        keys_to_try = _get_api_keys(provider) or [None]

        for k in keys_to_try:
            try:
                kwargs = {}
                if k:
                    kwargs["api_key"] = k
                response = await litellm.acompletion(
                    model=m,
                    messages=messages,
                    temperature=temperature,
                    max_tokens=max_tokens,
                    stream=True,
                    **kwargs,
                )
                async for chunk in response:
                    delta = chunk.choices[0].delta.content if chunk.choices and chunk.choices[0].delta else None
                    if delta:
                        yield delta
                return
            except Exception as e:
                logger.warning(f"Streaming failed for {m}: {e}")
                continue

    # Fallback to non-streaming complete
    try:
        full_text = await complete(
            model=model,
            messages=messages,
            fallback=fallback,
            emergency=emergency,
            temperature=temperature,
            max_tokens=max_tokens,
        )
        yield full_text
    except Exception as e:
        yield f"Error generating response: {e}"


def clear_cache():
    """Clear the semantic cache."""
    _cache.clear()
    logger.info("Cleared semantic cache")
