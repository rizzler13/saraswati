"""
Saraswati Research Engine -- Configuration

Multi-provider routing with fallback chains.
Each agent gets its own model chain optimized for its task.

API Keys should be set in a .env file at the project root:
  GROQ_API_KEY=gsk_...
  OPENROUTER_API_KEY=sk-or-...
"""
import os
from dataclasses import dataclass, field
from typing import Optional


@dataclass
class ProviderConfig:
    """Single provider configuration with fallback chain."""
    model: str
    fallback: Optional[str] = None
    emergency: Optional[str] = None
    extra_fallbacks: list[str] = field(default_factory=list)
    api_key_env: str = ""
    temperature: float = 0.3

    @property
    def api_key(self) -> Optional[str]:
        if self.api_key_env:
            return os.getenv(self.api_key_env)
        return None


@dataclass
class ResearchConfig:
    """Full research engine configuration."""
@dataclass
class ResearchConfig:
    """Full research engine configuration."""
    # Summary Agent: needs good structured output, fast
    summary_agent: ProviderConfig = field(default_factory=lambda: ProviderConfig(
        model="groq/openai/gpt-oss-120b",
        fallback="groq/openai/gpt-oss-20b",
        emergency="openrouter/openrouter/free",
        api_key_env="GROQ_API_KEY",
    ))
    # Math Agent: needs strong mathematical reasoning
    math_agent: ProviderConfig = field(default_factory=lambda: ProviderConfig(
        model="groq/openai/gpt-oss-120b",
        fallback="groq/openai/gpt-oss-20b",
        emergency="openrouter/openrouter/free",
        api_key_env="GROQ_API_KEY",
    ))
    # Visualization Agent: needs code generation ability
    viz_agent: ProviderConfig = field(default_factory=lambda: ProviderConfig(
        model="groq/openai/gpt-oss-120b",
        fallback="groq/openai/gpt-oss-20b",
        emergency="openrouter/openrouter/free",
        api_key_env="GROQ_API_KEY",
    ))
    # Critique Agent: needs analytical reasoning
    critique_agent: ProviderConfig = field(default_factory=lambda: ProviderConfig(
        model="groq/openai/gpt-oss-120b",
        fallback="groq/openai/gpt-oss-20b",
        emergency="openrouter/openrouter/free",
        api_key_env="GROQ_API_KEY",
    ))
    # Deep Dive Agent: needs high context window and strong structure logic
    deep_dive_agent: ProviderConfig = field(default_factory=lambda: ProviderConfig(
        model="groq/openai/gpt-oss-120b",
        fallback="groq/openai/gpt-oss-20b",
        emergency="openrouter/openrouter/free",
        extra_fallbacks=["groq/qwen/qwen3.6-27b", "openrouter/openrouter/free"],
        api_key_env="GROQ_API_KEY",
    ))

    # Server
    host: str = "0.0.0.0"
    port: int = 8081
    cors_origins: list[str] = field(default_factory=lambda: [
        "http://localhost:5173",
        "http://localhost:8080",
        "http://localhost:3000",
    ])

    # Deep dive settings
    deep_dive_cache_dir: str = "data/cache/deep_dives"
    deep_dive_cache_ttl: int = 86400 * 365 * 10  # 10 years (permanent)
    max_pdf_size_mb: int = 50

    @classmethod
    def from_env(cls) -> "ResearchConfig":
        config = cls()
        
        has_cerebras = bool(os.getenv("CEREBRAS_API_KEY"))
        has_or = bool(os.getenv("OPENROUTER_API_KEY"))
        has_groq = bool(os.getenv("GROQ_API_KEY"))
        has_gemini = bool(os.getenv("GEMINI_API_KEY"))

        # Build list of active working models in priority order
        options = []
        if has_groq:
            options.append(("groq/openai/gpt-oss-120b", "GROQ_API_KEY"))
            options.append(("groq/openai/gpt-oss-20b", "GROQ_API_KEY"))
        if has_cerebras:
            options.append(("cerebras/gpt-oss-120b", "CEREBRAS_API_KEY"))
            options.append(("cerebras/gemma-4-31b", "CEREBRAS_API_KEY"))
        if has_or:
            options.append(("openrouter/openrouter/free", "OPENROUTER_API_KEY"))

        if not options:
            options = [("groq/openai/gpt-oss-120b", "GROQ_API_KEY")]

        primary_model, primary_key = options[0]
        fallback_model = options[1][0] if len(options) > 1 else "groq/openai/gpt-oss-20b"
        emergency_model = options[2][0] if len(options) > 2 else "openrouter/openrouter/free"

        config.summary_agent = ProviderConfig(
            model=primary_model,
            fallback=fallback_model,
            emergency=emergency_model,
            api_key_env=primary_key,
        )
        config.critique_agent = ProviderConfig(
            model=primary_model,
            fallback=fallback_model,
            emergency=emergency_model,
            api_key_env=primary_key,
        )
        config.math_agent = ProviderConfig(
            model=primary_model,
            fallback=fallback_model,
            emergency=emergency_model,
            api_key_env=primary_key,
        )
        config.viz_agent = ProviderConfig(
            model=primary_model,
            fallback=fallback_model,
            emergency=emergency_model,
            api_key_env=primary_key,
        )
        config.deep_dive_agent = ProviderConfig(
            model=primary_model,
            fallback=fallback_model,
            emergency=emergency_model,
            extra_fallbacks=["groq/qwen/qwen3.6-27b", "openrouter/openrouter/free"],
            api_key_env=primary_key,
        )

        return config