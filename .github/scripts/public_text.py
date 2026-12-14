"""Check outgoing text without including the submitted content in errors."""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path

_OCTET = r"(?:25[0-5]|2[0-4][0-9]|[01]?[0-9]?[0-9])"
_INVISIBLE = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff"))
_RULES = (
    (
        "internal review or attribution language",
        re.compile(
            r"主代理|主智能体|静态评审|模型核验"
            r"|(?:由|交由|交给|经|通过|派给)\s*(?:子代理|子智能体|评审角色|评审会话|双模型|跨模型)"
            r"|(?:子代理|子智能体)\s*(?:评审|复审|审查|核验|执行|修改|提交)"
            r"|(?:双模型|跨模型)\s*(?:评审|复审|会审|核验)"
            r"|(?ai:\b(?:reviewed|verified|generated|authored)\s+by\s+(?:a\s+|an\s+|the\s+)?(?:sub[- ]?agents?|ai|llm|model)\b)"
            r"|(?ai:\bsub[- ]?agent\s+(?:review|verification|handoff)\b)"
            r"|(?aim:^\s*co-authored-by:\s*[^\r\n]*\b(?:ai|llm|assistant|claude|codex|gemini|gpt|copilot)\b)"
        ),
    ),
    (
        "local path",
        re.compile(
            r"(?ai:\bfile:///(?:Users|Volumes|home)/)"
            r"|(?<![A-Za-z0-9._~:/@-])/(?:Users|Volumes|home)/"
            r"|(?ai:(?<![A-Za-z0-9._~:/@-])[a-z]:[/\\]users[/\\])"
            r"|(?<![A-Za-z0-9._~:/@-])~/\."
        ),
    ),
    (
        "private network address",
        re.compile(
            rf"(?<![0-9.])(?:10\.{_OCTET}|172\.(?:1[6-9]|2[0-9]|3[01])|192\.168)"
            rf"\.{_OCTET}\.{_OCTET}(?![0-9]|\.[0-9])"
        ),
    ),
)


def normalize_text(text: str) -> str:
    return unicodedata.normalize("NFKC", text).translate(_INVISIBLE)


def _local_terms() -> tuple[str, ...]:
    """Optional per-user literal terms, one per line, never copied to CI."""
    path = Path.home() / ".config" / "git" / "public-text" / "terms.txt"
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return ()
    except (OSError, UnicodeError) as exc:
        raise ValueError("Cannot read local public-text rules.") from exc
    return tuple(normalize_text(s.strip()).casefold() for s in lines if s.strip())


def check_public_text(text: str, field: str, *, local: bool = False) -> None:
    """Raise on the first match. Field names must come from the caller."""
    normalized = normalize_text(text)
    for reason, pattern in _RULES:
        match = pattern.search(normalized)
        if match:
            line = normalized.count("\n", 0, match.start()) + 1
            raise ValueError(f"{field}, line {line}: remove {reason}.")
    if local:
        folded = normalized.casefold()
        if any(term in folded for term in _local_terms()):
            raise ValueError(f"{field}: remove a private term.")
