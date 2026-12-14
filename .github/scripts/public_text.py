"""Check outgoing text without including the submitted content in errors."""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path

_OCTET = r"(?:25[0-5]|2[0-4][0-9]|[01]?[0-9]?[0-9])"
_AGENT_ATTR = (
    r"(?:sub[- ]?agents?|ai|llm|model|assistant|"
    r"claude(?:\s+code)?|codex|gemini|gpt|chatgpt|(?:github\s+)?copilot)"
)
_ROLE_ZH = r"(?:主代理|主智能体|子代理|子智能体|双模型|跨模型|评审角色|评审会话)"
_REVIEW_ZH = r"(?:评审|复审|审查|核验|会审)"
# Preserve colon as a local-path delimiter; queries/fragments containing a bare
# colon before a personal directory prefix are intentionally rejected.
_URL_SEG = (
    r"(?:[^\s<>\"'():;,|`\[\]{}\\，。；：、（）【】《》]|"
    r"\([^\s()<>\"'/:;,|`\[\]{}\\，。；：、（）【】《》]*\))"
)
_PUBLIC_URL = re.compile(
    rf"(?ai:\bhttps?://(?:\[[0-9a-f:.]+\]|[a-z0-9._~%-]+)(?::\d+)?"
    rf"(?:/{_URL_SEG}*)*"
    rf"(?:\?{_URL_SEG}*)?"
    rf"(?:#{_URL_SEG}*)?)"
)
_REL_DIR = r"[^\s/\\<>\"'():;,|`\[\]{}，。；：、（）【】《》]+"
_RELATIVE_DIR_PREFIX = re.compile(
    rf"(?<![A-Za-z0-9._~:/\\@-])[A-Za-z0-9._-]+/(?:{_REL_DIR}/)*(?:Users|Volumes|home)/"
)
_LOCAL_PATH_RULE = (
    "local path",
    re.compile(
        r"(?ai:\bfile://(?:localhost)?/(?:Users|Volumes|home)/)"
        r"|(?<![A-Za-z0-9._~/@-])/(?:Users|Volumes|home)/"
        r"|(?ai:(?<![A-Za-z0-9._~/@-])[a-z]:(?:\\{1,2}|/)users(?:\\{1,2}|/))"
        r"|(?<![A-Za-z0-9._~/@-])~/\."
    ),
)
_RULES = (
    (
        "internal review or attribution language",
        re.compile(
            r"静态评审|模型核验"
            rf"|{_ROLE_ZH}\s*{_REVIEW_ZH}"
            rf"|(?:由|交由|交给|经|通过|派给)\s*{_ROLE_ZH}[^\r\n]{{0,8}}{_REVIEW_ZH}"
            rf"|{_REVIEW_ZH}[^\r\n]{{0,8}}(?:由|交由|交给|经)\s*{_ROLE_ZH}"
            r"|(?:由|经)\s*(?:人工智能|大模型|模型|(?ai:ai|llm|claude|codex|gemini|gpt|chatgpt|copilot))\s*(?:生成|撰写|编写|评审|复审|核验)"
            rf"|(?ai:\b(?:reviewed|verified|generated|authored)\s+(?:by|with)\s+(?:a\s+|an\s+|the\s+)?{_AGENT_ATTR}\b)"
            r"|(?ai:\bsub[- ]?agent\s+(?:review|verification|handoff)\b)"
            rf"|(?aim:^\s*co-authored-by:\s*[^<\r\n]*\b{_AGENT_ATTR}\b)"
        ),
    ),
    (
        "private network address",
        re.compile(
            rf"(?<![0-9])(?<![0-9]\.)(?:10\.{_OCTET}|172\.(?:1[6-9]|2[0-9]|3[01])|192\.168)"
            rf"\.{_OCTET}\.{_OCTET}(?![0-9]|\.[0-9])"
        ),
    ),
)


def normalize_text(text: str) -> str:
    return "".join(
        ch
        for ch in unicodedata.normalize("NFKC", text)
        if unicodedata.category(ch) != "Cf"
    )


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
    path_reason, path_pattern = _LOCAL_PATH_RULE
    path_scan = _RELATIVE_DIR_PREFIX.sub(" ", _PUBLIC_URL.sub(" ", normalized))
    path_match = path_pattern.search(path_scan)
    if path_match:
        line = path_scan.count("\n", 0, path_match.start()) + 1
        raise ValueError(f"{field}, line {line}: remove {path_reason}.")
    if local:
        folded = normalized.casefold()
        if any(term in folded for term in _local_terms()):
            raise ValueError(f"{field}: remove a private term.")
