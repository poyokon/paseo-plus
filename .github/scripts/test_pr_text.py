"""Offline checks for the text policy and the actual Git commit range."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath, PureWindowsPath

from check_pr_text import check_pr
from public_text import check_public_text

CHECK = Path(__file__).with_name("check_pr_text.py").resolve()


class PublicTextTests(unittest.TestCase):
    def test_titles_and_release_automation(self):
        for title in (
            "fix(sidebar): 统一项目行间距",
            "chore(main): release 1.0.0",
            "build(deps-dev): bump types",
            "feat(api)!: change response",
        ):
            check_pr(title, None)
        for title in ("No type", "fix: ", "fix(): missing scope", "fix: 本机验证"):
            with self.subTest(title=title), self.assertRaises(ValueError):
                check_pr(title, "")

    def test_rejects_internal_details_without_echoing_content(self):
        for text in (
            "已同步至本机",
            "本\u200b机",
            "主代理核验",
            "sub-agent",
            "静态评审",
            "ＧＰＴ-5",
            "Astra",
            "Sol",
            "Qwen4",
            "Keychain",
            "Mac Studio",
            str(PurePosixPath("/", "Users", "example")),
            str(PurePosixPath("/", "Volumes", "example")),
            "~/.config",
            str(PureWindowsPath("C:/", "Users", "example")),
            "10.1.2.3",
            "172.16.1.1",
            "172.31.255.255",
            "192.168.0.1:8080",
        ):
            with self.subTest(text=text), self.assertRaises(ValueError) as error:
                check_pr("fix: align rows", f"## 验证\n{text} private-marker")
            self.assertIn("PR description, line 2", str(error.exception))
            self.assertNotIn("private-marker", str(error.exception))

    def test_word_and_network_boundaries(self):
        check_public_text(
            "solution neonate astronomical 172.15.1.1 172.32.1.1 192.0.2.1 "
            "行间距检查通过。详见 client/sidebar-view/view.tsx",
            "Review",
        )


class PullRequestEventTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(
            HOME=tmp.name, GIT_CONFIG_NOSYSTEM="1", XDG_CONFIG_HOME=tmp.name
        )
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.tree = self.git("write-tree")
        self.base = self.commit("old: 本机", None)
        self.head = self.commit("fix: clean", self.base)

    def git(self, *args):
        return subprocess.check_output(
            ["git", *args], cwd=self.root, env=self.env, text=True
        ).strip()

    def commit(self, message, parent):
        parents = ["-p", parent] if parent else []
        return self.git("commit-tree", self.tree, *parents, "-m", message)

    def run_event(self, head, body=None):
        pr = {
            "title": "fix: align rows",
            "body": body,
            "base": {"sha": self.base},
            "head": {"sha": head},
        }
        event = self.root / "event.json"
        event.write_text(
            json.dumps({"action": "edited", "pull_request": pr}), encoding="utf-8"
        )
        return subprocess.run(
            [sys.executable, "-B", str(CHECK), "--event", str(event)],
            check=False,
            cwd=self.root,
            env=self.env,
            capture_output=True,
            text=True,
        )

    def test_edit_rechecks_description_on_same_head(self):
        clean = self.run_event(self.head)
        self.assertEqual(clean.returncode, 0, clean.stderr)
        edited = self.run_event(self.head, "本机\n$(touch unexpected)")
        self.assertEqual(edited.returncode, 1)
        self.assertIn("PR description", edited.stderr)
        self.assertNotIn("unexpected", edited.stderr)
        self.assertFalse((self.root / "unexpected").exists())

    def test_scans_earlier_commit_body_but_excludes_base(self):
        bad = self.commit("fix: align\n\n已同步至本机", self.head)
        latest = self.commit("docs: update examples", bad)
        result = self.run_event(latest)
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"Commit {bad[:12]}, line 3", result.stderr)
        self.assertNotIn("本机", result.stderr)

    def test_invalid_or_unavailable_history_fails_closed(self):
        for head in ("--help", "0" * 40, self.base):
            with self.subTest(head=head):
                self.assertEqual(self.run_event(head).returncode, 1)

    def test_rejects_shallow_history_even_when_both_ids_are_present(self):
        (self.root / ".git" / "shallow").write_text(self.head + "\n", encoding="ascii")
        result = self.run_event(self.head)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Fetch full history", result.stderr)
