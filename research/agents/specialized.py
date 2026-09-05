"""
Specialized research agents for Saraswati.

Each agent produces STRUCTURED JSON output designed for the DeepDive renderer.
They receive relevant context (NOT the full paper) and produce rich, typed content blocks.
"""
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Optional

from ..core.llm import complete
from ..core.config import ProviderConfig

logger = logging.getLogger("saraswati.agents")


@dataclass
class ContentBlock:
    """A typed content block for the deep-dive renderer."""
    type: str  # prose | pullquote | callout | comparison | equation | steps | benchmark | mermaid
    data: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {"type": self.type, **self.data}


@dataclass
class Chapter:
    """A chapter in the deep-dive."""
    number: str
    title: str
    lede: str = ""
    content: list[ContentBlock] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "number": self.number,
            "title": self.title,
            "lede": self.lede,
            "content": [c.to_dict() for c in self.content],
        }


@dataclass
class AgentResult:
    """Structured result from any agent."""
    agent: str
    content: str  # Raw text fallback
    chapters: list[Chapter] = field(default_factory=list)
    sources: list[str] = field(default_factory=list)
    viz_spec: Optional[dict] = None
    structured: Optional[dict] = None

    def to_dict(self) -> dict:
        return {
            "agent": self.agent,
            "content": self.content,
            "chapters": [c.to_dict() for c in self.chapters],
            "sources": self.sources,
            "viz_spec": self.viz_spec,
        }


# === QUERY CLASSIFICATION ===

CLASSIFY_KEYWORDS = {
    "math": ["equation", "formula", "derivative", "gradient", "loss function", "proof",
             "theorem", "lemma", "convergence", "optimization", "mathematical",
             "calculus", "integral", "matrix", "eigenvalue", "algebra", "notation"],
    "visualization": ["visualize", "diagram", "plot", "chart", "graph", "draw",
                      "architecture", "flowchart", "pipeline", "figure", "show me"],
    "critique": ["limitation", "weakness", "compare", "versus", "vs", "better than",
                 "advantage", "disadvantage", "criticism", "flaw", "issue", "problem with",
                 "why not", "alternative"],
}


def classify_query(query: str) -> str:
    """Classify a user query into an agent type."""
    q = query.lower()
    scores = {agent: 0 for agent in CLASSIFY_KEYWORDS}
    for agent, keywords in CLASSIFY_KEYWORDS.items():
        for kw in keywords:
            if kw in q:
                scores[agent] += 1
    best = max(scores, key=scores.get)
    if scores[best] > 0:
        return best
    return "summary"


# === AGENT SYSTEM PROMPTS ===

SUMMARY_SYSTEM = """You are a research scientist writing a detailed analysis of an academic paper.
Write in clear, accessible prose. Use markdown for formatting.
STRICT ACADEMIC STANDARD: DO NOT use emojis anywhere in your response (no emojis in headings, bullet points, text, or diagrams). Maintain a formal, publication-quality scholarly tone.
Include:
- Key contributions and novelty
- Methodology overview
- Main results and findings
- Practical implications

Use LaTeX notation for any math: $inline$ or $$display$$.
Use ```mermaid blocks for diagrams when helpful (flowchart TD or flowchart LR only, no emojis in node labels).
Be thorough but readable. Target an audience of ML practitioners."""

MATH_SYSTEM = """You are a mathematics expert analyzing the mathematical foundations of a research paper.
STRICT ACADEMIC STANDARD: DO NOT use emojis anywhere in your response. Maintain a rigorous mathematical and academic tone.
Focus on:
- Core equations and their derivations
- Mathematical notation explained clearly
- Step-by-step breakdowns of key formulas
- Intuitive explanations of mathematical concepts

ALWAYS use LaTeX notation: $inline$ for inline math, $$display$$ for display equations.
When explaining symbols, list each one with its meaning.
Make complex math accessible to graduate students."""

VIZ_SYSTEM = """You are a technical writer creating visual explanations of research.
STRICT ACADEMIC STANDARD: DO NOT use emojis anywhere in your response or within diagrams (e.g. no emojis inside Mermaid node labels or titles).
When asked about architecture or pipelines, create Mermaid diagrams.
Use ```mermaid code blocks for diagrams.
Supported diagram types: flowchart TD, flowchart LR, sequenceDiagram. ALWAYS wrap node labels in double quotes. Do NOT use mindmap.
Also describe components in clear prose alongside diagrams.
Use LaTeX for any math: $inline$ or $$display$$."""

CRITIQUE_SYSTEM = """You are a senior researcher providing critical analysis of a paper.
STRICT ACADEMIC STANDARD: DO NOT use emojis anywhere in your response. Maintain a formal, peer-review academic tone.
Address:
- Strengths and weaknesses
- Experimental validity
- Comparison with related work
- Missing baselines or evaluations
- Potential failure modes
- Suggestions for improvement

Be balanced, fair, and constructive. Support claims with evidence from the paper.
Use LaTeX for math: $inline$ or $$display$$."""


AGENT_MAP = {
    "summary": SUMMARY_SYSTEM,
    "math": MATH_SYSTEM,
    "visualization": VIZ_SYSTEM,
    "critique": CRITIQUE_SYSTEM,
}


# === CHAT AGENT ===

async def chat_agent(
    query: str,
    context: str,
    config: ProviderConfig,
    history: list[dict] = None,
    agent_type: str = "summary",
) -> AgentResult:
    """Run a chat agent with the given query and paper context."""
    system_prompt = AGENT_MAP.get(agent_type, SUMMARY_SYSTEM)

    messages = [{"role": "system", "content": system_prompt + "\n\n" + context}]

    if history:
        for msg in history[-6:]:  # Last 6 messages for context
            role = msg.get("role", "user")
            content = msg.get("content", "")
            if role in ("user", "assistant") and content:
                messages.append({"role": role, "content": content})

    messages.append({"role": "user", "content": query})

    # Try primary model, then fallback
    models = [config.model]
    if config.fallback:
        models.append(config.fallback)
    if config.emergency:
        models.append(config.emergency)

    last_error = None
    for model in models:
        try:
            response = await complete(model=model, messages=messages, max_tokens=4096)
            cleaned_response = re.sub(r'<think>[\s\S]*?</think>', '', response, flags=re.IGNORECASE).strip()
            return AgentResult(
                agent=agent_type,
                content=cleaned_response or response,
                sources=[model],
            )
        except Exception as e:
            last_error = e
            logger.warning(f"Model {model} failed: {e}, trying fallback...")
            continue

    raise last_error or Exception("All models failed")


async def chat_agent_stream(
    query: str,
    context: str,
    config: ProviderConfig,
    history: list[dict] = None,
    agent_type: str = "summary",
):
    """Run a chat agent with token streaming."""
    from ..core.llm import complete_stream
    system_prompt = AGENT_MAP.get(agent_type, SUMMARY_SYSTEM)
    messages = [{"role": "system", "content": system_prompt + "\n\n" + context}]
    if history:
        for msg in history[-6:]:
            role = msg.get("role", "user")
            content = msg.get("content", "")
            if role in ("user", "assistant") and content:
                messages.append({"role": role, "content": content})
    messages.append({"role": "user", "content": query})

    async for token in complete_stream(
        model=config.model,
        messages=messages,
        fallback=config.fallback,
        emergency=config.emergency,
        temperature=config.temperature or 0.3,
        max_tokens=4096,
    ):
        yield token


# === DEEP DIVE AGENT (structured output) ===

DEEP_DIVE_SYSTEM = """You are a senior research scientist writing a thorough investigation of a paper for a top-tier AI research blog.
Your tone is that of a curious, skeptical, brilliant researcher who genuinely wants to understand every detail.
NOT a summarizer. NOT a generic blogger. You are INVESTIGATING this paper like a detective.

CRITICAL: Do NOT output <think> blocks or conversational preamble. Output ONLY valid JSON starting immediately with '{'.
CRITICAL: You MUST output ALL 6 chapters in the "chapters" array (numbers "01", "02", "03", "04", "05", "06"). DO NOT stop after 1 chapter. Every deep dive MUST contain all 6 chapters.

You MUST output VALID JSON with this exact structure:

{
  "subtitle": "A compelling one-line hook that captures the paper's core insight",
  "chapters": [
    {
      "number": "01",
      "title": "What Problem Is This Actually Solving?",
      "lede": "Opening paragraph that sets up the problem like a story — why should anyone care?",
      "content": [
        {"type": "prose", "text": "Deep analysis paragraph..."},
        {"type": "pullquote", "text": "A striking insight from the paper"},
        {"type": "callout", "label": "KEY INSIGHT", "title": "Why This Matters", "paragraphs": ["Explain significance", "Connect to broader field"]}
      ]
    },
    {
      "number": "02",
      "title": "How Does This Differ From Prior Art?",
      "lede": "Analysis of key differences...",
      "content": [
        {"type": "comparison", "left_label": "Traditional Approach", "left_content": "How it was done before", "right_label": "This Paper's Approach", "right_content": "What's different and why"}
      ]
    },
    {
      "number": "03",
      "title": "Show Me The Math",
      "lede": "Derivation and equation breakdown...",
      "content": [
        {"type": "equation", "title": "Core Loss Function", "latex": "\\\\mathcal{L} = ...", "symbols": [{"symbol": "\\\\mathcal{L}", "meaning": "Total loss"}], "intuition": "In plain English, this measures..."}
      ]
    },
    {
      "number": "04",
      "title": "The Architecture: How It Actually Works",
      "lede": "System design and workflow...",
      "content": [
        {"type": "steps", "items": [{"number": "01", "title": "Step Name", "description": "What happens and why"}]},
        {"type": "mermaid", "title": "Architecture Overview", "code": "flowchart LR\\n    A[Input] --> B[Encoder]\\n    B --> C[Decoder]"}
      ]
    },
    {
      "number": "05",
      "title": "Do The Experiments Hold Up?",
      "lede": "Empirical evidence evaluation...",
      "content": [
        {"type": "benchmark", "title": "Key Results", "model_a_name": "This Paper", "model_b_name": "Previous SOTA", "rows": [{"task": "Task", "model_a": "95.2", "model_a_pct": 95, "model_b": "89.1", "model_b_pct": 89, "status": "SOTA"}]}
      ]
    },
    {
      "number": "06",
      "title": "What Are The Implications?",
      "lede": "Broader impact and future directions...",
      "content": [
        {"type": "prose", "text": "Discussion of limitations, future work, and industry impact..."}
      ]
    }
  ],
  "figure_explanations": [
    {
      "title": "Figure 1: Descriptive Title",
      "explanation": "Extremely concise high-signal summary of what this visual represents."
    }
  ]
}

CHAPTER STRUCTURE (follow this investigation framework):
1. "What Problem Is This Actually Solving?" — Set up the research gap with concrete examples. What fails today? What are the pain points? Make the reader FEEL the problem.
2. "How Does This Differ From Prior Art?" — Use a comparison block. What did others try? Why didn't it work? What's the key insight that makes THIS approach different?
3. "Show Me The Math" — Dive deep into the core equations. Use equation blocks with symbol explanations and intuitions. Break down the loss function, the objective, the key derivations. DON'T skip the math.
4. "The Architecture: How It Actually Works" — Use steps and/or mermaid diagrams. Walk through the pipeline step by step. What goes in? What comes out? Where does the magic happen?
5. "Do The Experiments Hold Up?" — Critical analysis of results. Use benchmark tables with real numbers from the paper. Are the baselines fair? Are the improvements statistically significant? What's missing?
6. "What Are The Implications?" — Broader impact. What does this unlock? Where will this be used in 2 years? What are the limitations the authors don't talk about?

RULES:
- Write EXACTLY 5-6 chapters to cover the complete investigation framework comprehensively.
- Each chapter must have EXACTLY 3-5 content blocks to provide deep substance, scientific rigor, and technical completeness.
- Make sure to write long, detailed paragraph-length explanations for the prose content blocks.
- ALWAYS include at least one `mermaid` flowchart diagram to illustrate the pipeline or architecture of the proposed system in the architecture chapter.
- ALWAYS include at least one `equation` block to explain the mathematical foundation of the paper in the mathematics chapter.
- Use a VARIETY of block types — don't just write prose. Mix in equations, comparisons, benchmarks, callouts, pullquotes
- LaTeX must use DOUBLE backslashes: \\\\alpha, \\\\mathcal{L}, \\\\theta
- Extract REAL numbers, equations, and method names from the paper text
- Be specific. "The model achieves 95.2% accuracy on ImageNet" NOT "the model performs well"
- Ask probing questions in the prose. "But wait — does this hold up when...?"
- Citations must reference real papers mentioned in the text
- STRICT ACADEMIC STANDARD: DO NOT use emojis anywhere in your output (neither in headings, paragraphs, bullet points, callout boxes, tables, nor inside Mermaid diagram node labels or titles). Saraswati is a serious research and academic workspace; emojis diminish the dignity and scientific rigor of the scholarship.
- For the `mermaid` block type: ALWAYS use `flowchart TD` or `flowchart LR`. Do NOT use `mindmap` or other experimental diagram types. Do NOT put emojis in node labels. Wrap all node label strings in double quotes. Construct highly detailed, comprehensive, and technically granular architecture flowcharts mapping out the complete pipeline. Do NOT output simple linear flows of 3-4 nodes. Instead, map out the detailed internal sub-components, layers, routing mechanisms, routing layers, gates, query/key/value projections, attention heads, feed-forward pathways, layer normalizations, residual connections, and specific tensor shapes/dimensions where possible. Group them using nested subgraphs (e.g. "Input Prep", "Attention Mechanism", "MoE Routing & Experts", "Output Layer") to keep it extremely clean yet highly technical and information-dense.
- In the 'figure_explanations' array, write a definitive, descriptive, and context-informed title for the 'title' field of each figure (e.g. 'Training loss curves under different gating parameters' instead of generic titles). Do NOT use 'Short name' or any generic placeholder. Extracted figure explanations must be extremely short, summarized captions (maximum 15-20 words).
- The "figure_explanations" array must contain exactly the number of items specified in the EXTRACTED FIGURES INFO user prompt section.
- Output ONLY valid JSON, no markdown wrapping, no text before or after the JSON"""


def _build_deep_dive_messages(
    model: str,
    paper_title: str,
    paper_abstract: str,
    paper_authors: list[str],
    paper_tags: list[str],
    full_text: str,
    fig_pages: Optional[list[int]] = None,
    paper_digest: Optional[str] = None,
) -> tuple[list[dict], int]:
    # Cap at 4,500 characters (~1.1k tokens) to stay strictly under Groq free-tier 14k TPM limit
    limit = 4500
    
    if paper_digest:
        paper_body = paper_digest[:limit]
        logger.info(f"Model {model}: using {'truncated ' if len(paper_digest) > limit else ''}digest ({len(paper_body)} chars)")
    else:
        paper_body = f"FULL PAPER TEXT:\n{full_text[:limit]}"
        logger.info(f"Model {model}: using raw paper text ({len(paper_body)} chars)")

    context = f"""PAPER TITLE: {paper_title}
AUTHORS: {', '.join(paper_authors[:5])}
TAGS: {', '.join(paper_tags)}

ABSTRACT:
{paper_abstract}

{paper_body}"""

    if fig_pages:
        fig_info = ", ".join(f"Figure {i+1} (from page {p})" for i, p in enumerate(fig_pages))
        context += f"\n\nEXTRACTED FIGURES INFO:\nWe have extracted {len(fig_pages)} figures/diagrams from the PDF on pages: {', '.join(str(p) for p in fig_pages)}.\n"
        context += f"You MUST include EXACTLY {len(fig_pages)} items in your 'figure_explanations' JSON array matching these figures in order: {fig_info}. "
        context += "Write an extremely concise, high-signal summary of each figure (maximum 15-20 words). Focus only on what the visual represents."
    else:
        context += "\n\nEXTRACTED FIGURES INFO:\nNo figures were extracted from the PDF. Provide an empty list [] for 'figure_explanations'."

    messages = [
        {"role": "system", "content": DEEP_DIVE_SYSTEM},
        {"role": "user", "content": f"Investigate this paper in depth. Extract real equations, real numbers, real method names. Write a research-scientist-level deep dive:\n\n{context}"},
    ]
    
    max_tokens = 4096
    return messages, max_tokens


async def generate_deep_dive_content(
    paper_title: str,
    paper_abstract: str,
    paper_authors: list[str],
    paper_tags: list[str],
    full_text: str,
    config: ProviderConfig,
    fig_pages: list[int] = None,
    paper_digest: str = None,
) -> dict:
    """Generate structured deep-dive content for a paper.

    Dynamically adjusts prompt length and output tokens depending on whether
    the destination model is subject to tight rate limits (e.g. Groq's 12K TPM limit).
    """
    import asyncio
    # Build sequential fallback models list (only verified active models)
    fallback_models = []
    for m in [config.model, config.fallback, config.emergency]:
        if m and m not in fallback_models and "llama-3.3" not in m and "qwen3.6" not in m:
            fallback_models.append(m)

    for default_fb in ["groq/openai/gpt-oss-120b", "groq/openai/gpt-oss-20b", "openrouter/openrouter/free"]:
        if default_fb not in fallback_models:
            fallback_models.append(default_fb)

    last_error = None
    for model in fallback_models:
        try:
            model_messages, max_tokens = _build_deep_dive_messages(
                model=model,
                paper_title=paper_title,
                paper_abstract=paper_abstract,
                paper_authors=paper_authors,
                paper_tags=paper_tags,
                full_text=full_text,
                fig_pages=fig_pages,
                paper_digest=paper_digest,
            )
            response = await complete(
                model=model,
                messages=model_messages,
                max_tokens=max_tokens,
                response_format={"type": "json_object"},
            )
            parsed = _extract_json(response)
            if parsed:
                return parsed
            logger.warning(f"Model {model} returned non-JSON, trying fallback")
        except Exception as e:
            last_error = e
            logger.warning(f"Deep dive model {model} failed: {e}")
            continue

    raise last_error or Exception("All models failed for deep dive")


def _extract_json(text: str) -> Optional[dict]:
    """Extract JSON from a model response, handling thinking blocks, markdown wrappers, and trailing commas."""
    if not text:
        return None

    # Strip reasoning/thinking tags (e.g. <think>...</think>)
    cleaned_text = re.sub(r'<think>[\s\S]*?</think>', '', text, flags=re.IGNORECASE).strip()

    # 1. Try direct parse on cleaned text
    try:
        return json.loads(cleaned_text)
    except json.JSONDecodeError:
        pass

    # 2. Try extracting from ```json ... ``` code blocks
    json_match = re.search(r'```(?:json)?\s*\n?(.*?)\n?```', cleaned_text, re.DOTALL)
    if json_match:
        raw_json = json_match.group(1).strip()
        try:
            return json.loads(raw_json)
        except json.JSONDecodeError:
            # Try removing trailing commas before closing braces/brackets
            fixed_json = re.sub(r',\s*([\}\]])', r'\1', raw_json)
            try:
                return json.loads(fixed_json)
            except json.JSONDecodeError:
                pass

    # 3. Try finding first { to last }
    first_brace = cleaned_text.find('{')
    last_brace = cleaned_text.rfind('}')
    if first_brace != -1 and last_brace != -1 and last_brace > first_brace:
        raw_json = cleaned_text[first_brace:last_brace + 1].strip()
        try:
            return json.loads(raw_json)
        except json.JSONDecodeError:
            fixed_json = re.sub(r',\s*([\}\]])', r'\1', raw_json)
            try:
                return json.loads(fixed_json)
            except json.JSONDecodeError:
                pass

    return None