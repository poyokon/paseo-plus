"""Validate a local PR draft or a pull_request event using the checkout's history."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import unicodedata
from pathlib import Path

from public_text import check_public_text, normalize_text

TITLE = re.compile(r"[a-z][a-z0-9-]*(?:\([^\s()]+\))?!?: \S[^\r\n]*")
SHA = re.compile(r"[0-9a-f]{40}")
_BLANK_FILLERS = frozenset("\u115f\u1160\u2800\u3164\uffa0")
_FORBIDDEN_TITLE_CATEGORIES = frozenset(("Cc", "Cs", "Zl", "Zp"))


def _is_visible_base(ch: str) -> bool:
    if ch in _BLANK_FILLERS:
        return False
    return unicodedata.category(ch)[0] in ("L", "N", "P", "S")


def check_commits(base: str, head: str, *, local: bool) -> None:
    if not all(isinstance(s, str) and SHA.fullmatch(s) for s in (base, head)):
        raise ValueError("Expected full base and head commit IDs.")
    shallow = subprocess.check_output(
        ["git", "rev-parse", "--is-shallow-repository"], stderr=subprocess.PIPE
    )
    if shallow.strip() != b"false":
        raise ValueError("Fetch full history before checking PR commits.")
    # NUL delimiters keep multiline messages separate, including merge commits.
    log = subprocess.run(
        [
            "git",
            "log",
            "-z",
            "--no-show-signature",
            "--no-notes",
            "--format=%H%x00%B",
            f"{base}..{head}",
            "--",
        ],
        capture_output=True,
        check=True,
    ).stdout
    fields = log.removesuffix(b"\0").decode("utf-8").split("\0")
    if not log.endswith(b"\0") or len(fields) % 2:
        raise ValueError("Missing or malformed PR commit history.")
    for sha, message in zip(fields[::2], fields[1::2]):
        if not SHA.fullmatch(sha):
            raise ValueError("Invalid commit ID in history.")
        check_public_text(message, f"Commit {sha[:12]}", local=local)


def check_pr(title: str, body: str | None, *, local: bool = False) -> None:
    if not isinstance(title, str):
        raise ValueError("Use a Conventional Commits title, e.g. fix(ui): align rows.")
    normalized_title = normalize_text(title)
    if (
        not TITLE.fullmatch(title)
        or not TITLE.fullmatch(normalized_title)
        or any(unicodedata.category(ch) in _FORBIDDEN_TITLE_CATEGORIES for ch in title)
        or any(
            unicodedata.category(ch) in _FORBIDDEN_TITLE_CATEGORIES
            for ch in normalized_title
        )
    ):
        raise ValueError("Use a Conventional Commits title, e.g. fix(ui): align rows.")
    description = normalized_title.split(": ", 1)[1]
    if not any(_is_visible_base(ch) for ch in description):
        raise ValueError("Use a Conventional Commits title, e.g. fix(ui): align rows.")
    if body is not None and not isinstance(body, str):
        raise ValueError("Invalid PR description.")
    check_public_text(title, "PR title", local=local)
    check_public_text(body or "", "PR description", local=local)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--event", type=Path)
    parser.add_argument("--title")
    parser.add_argument("--body-file", type=Path)
    parser.add_argument("--base")
    parser.add_argument("--head")
    args = parser.parse_args()
    try:
        if args.event is not None:
            pr = json.loads(args.event.read_text(encoding="utf-8"))["pull_request"]
            check_pr(pr["title"], pr["body"])
            check_commits(pr["base"]["sha"], pr["head"]["sha"], local=False)
        else:
            if args.title is None or args.body_file is None:
                parser.error("Supply --event or both --title and --body-file.")
            check_pr(args.title, args.body_file.read_text(encoding="utf-8"), local=True)
            if args.base is not None or args.head is not None:
                check_commits(args.base, args.head, local=True)
    except (KeyError, TypeError, OSError, UnicodeError, json.JSONDecodeError):
        print(
            "Cannot read PR input. Check the files and event fields.", file=sys.stderr
        )
        return 1
    except subprocess.CalledProcessError:
        print("Cannot inspect the PR range. Fetch full history.", file=sys.stderr)
        return 1
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    print("PR text checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
