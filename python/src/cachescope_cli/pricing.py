from __future__ import annotations

import re

from .types import ModelPricing


def _anthropic_pricing(inp: float, out: float) -> ModelPricing:
    return ModelPricing(
        input=inp,
        output=out,
        cache_read=inp * 0.1,
        cache_write_5m=inp * 1.25,
        cache_write_1h=inp * 2.0,
    )


def _flat_cache_pricing(
    inp: float,
    out: float,
    cache_read: float,
    cache_write: float | None = None,
) -> ModelPricing:
    cw = inp if cache_write is None else cache_write
    return ModelPricing(
        input=inp,
        output=out,
        cache_read=cache_read,
        cache_write_5m=cw,
        cache_write_1h=cw,
    )


_PRICING_RULES: tuple[tuple[re.Pattern[str], ModelPricing], ...] = (
    # Anthropic Claude families (ordered specific -> general)
    (re.compile(r"claude-opus-4(?:[.-][01])(?:[^0-9]|$)", re.I), _anthropic_pricing(15, 75)),
    (re.compile(r"claude-opus-4(?:[.-][5-9])", re.I), _anthropic_pricing(5, 25)),
    (re.compile(r"claude-opus-5", re.I), _anthropic_pricing(5, 25)),
    (re.compile(r"claude-opus-4(?=$|-\d{8}|[^0-9.-])", re.I), _anthropic_pricing(15, 75)),
    (re.compile(r"claude-3-opus", re.I), _anthropic_pricing(15, 75)),
    (re.compile(r"claude-fable", re.I), _anthropic_pricing(8, 40)),
    (re.compile(r"claude-sonnet", re.I), _anthropic_pricing(3, 15)),
    (re.compile(r"claude-3-5-sonnet|claude-3-7-sonnet", re.I), _anthropic_pricing(3, 15)),
    (re.compile(r"claude-haiku-4|claude-haiku-5", re.I), _anthropic_pricing(1, 5)),
    (re.compile(r"claude-3-5-haiku", re.I), _anthropic_pricing(0.8, 4)),
    (re.compile(r"claude-3-haiku", re.I), _anthropic_pricing(0.25, 1.25)),
    # OpenAI families
    (re.compile(r"gpt-5(?:\.\d+)?-mini", re.I), _flat_cache_pricing(0.25, 2, 0.025)),
    (re.compile(r"gpt-5(?:\.\d+)?-nano", re.I), _flat_cache_pricing(0.05, 0.4, 0.005)),
    (re.compile(r"gpt-5|gpt-6", re.I), _flat_cache_pricing(1.25, 10, 0.125)),
    (re.compile(r"gpt-4\.1-mini", re.I), _flat_cache_pricing(0.4, 1.6, 0.1)),
    (re.compile(r"gpt-4\.1-nano", re.I), _flat_cache_pricing(0.1, 0.4, 0.025)),
    (re.compile(r"gpt-4\.1", re.I), _flat_cache_pricing(2, 8, 0.5)),
    (re.compile(r"gpt-4o-mini", re.I), _flat_cache_pricing(0.15, 0.6, 0.075)),
    (re.compile(r"gpt-4o", re.I), _flat_cache_pricing(2.5, 10, 1.25)),
    (re.compile(r"\bo3-mini|\bo4-mini", re.I), _flat_cache_pricing(1.1, 4.4, 0.275)),
    (re.compile(r"\bo3\b", re.I), _flat_cache_pricing(2, 8, 0.5)),
    # Google Gemini families
    (re.compile(r"gemini-2\.5-pro|gemini-3(?:\.\d+)?-pro|gemini-4", re.I), _flat_cache_pricing(1.25, 10, 0.3125)),
    (re.compile(r"gemini-2\.5-flash-lite", re.I), _flat_cache_pricing(0.1, 0.4, 0.025)),
    (re.compile(r"gemini-2\.5-flash|gemini-3(?:\.\d+)?-flash", re.I), _flat_cache_pricing(0.3, 2.5, 0.075)),
    # DeepSeek
    (re.compile(r"deepseek", re.I), _flat_cache_pricing(0.28, 0.42, 0.028)),
)

_PREFIX_RE = re.compile(r"^(?:global\.|us\.|eu\.|ap\.)?(?:anthropic\.|openai/|anthropic/|google/)", re.I)
_VERSION_SUFFIX_RE = re.compile(r"-v\d+:\d+$")
_OPUS_40_41_RE = re.compile(r"claude-opus-4(?:[.-][01])?(?:-\d{8})?$", re.I)
_CLAUDE_RE = re.compile(r"claude", re.I)


def normalize_model_name(raw: str) -> str:
    cleaned = raw.strip()
    cleaned = _PREFIX_RE.sub("", cleaned)
    cleaned = _VERSION_SUFFIX_RE.sub("", cleaned)
    return cleaned


def get_model_pricing(model_id: str) -> ModelPricing | None:
    normalized = normalize_model_name(model_id)
    if _OPUS_40_41_RE.search(normalized):
        return _anthropic_pricing(15, 75)
    for pattern, pricing in _PRICING_RULES:
        if pattern.search(normalized):
            return pricing
    return None


def supports_anthropic_ttl_tiers(model_id: str) -> bool:
    return bool(_CLAUDE_RE.search(normalize_model_name(model_id)))
