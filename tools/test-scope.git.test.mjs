import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { changedFiles, groupFiles, selectChanged } from "./test-scope.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const all = pkg.scripts.test.split(/\s+/).slice(2);
const changed = (...paths) => selectChanged({ paths }).files;
const git = groupFiles("git");

test("all groups are registered and local UI and shared groups exclude Git fixtures", () => {
  assert.ok(all.includes("tools/test-scope.git.test.mjs"));
  assert.equal(new Set(all).size, all.length);
  for (const group of ["ui", "sidebar", "factory-ui", "bots", "shared", "git", "changed"]) {
    assert.equal(pkg.scripts["test:" + group], "node tools/test-scope.mjs " + group);
    if (group !== "changed" && group !== "git") {
      assert.ok(groupFiles(group).every(file => !git.includes(file)));
    }
  }
  for (const file of [
    "server/auto-review/feature.test.ts", "server/next-prompt/predictor.test.ts",
    "server/worktrees/service.test.ts", "server/factory/delivery.test.ts",
    "server/factory/host-checks.test.ts", "server/factory/workspace-prep.test.ts",
    "server/factory/runner.test.ts", "tools/test-scope.git.test.mjs",
  ]) assert.ok(git.includes(file), file);
  assert.throws(() => groupFiles("missing"), /Unknown test group/);
});

test("UI selection stays local and combines changes without duplicating files", () => {
  const sidebar = groupFiles("sidebar");
  const factory = groupFiles("factory-ui");
  assert.ok(sidebar.includes("client/sidebar-view/rows.test.ts"));
  assert.ok(factory.includes("client/factory/workbench.test.ts"));
  assert.deepEqual(changed("client/sidebar-view/rows.tsx"), sidebar);
  assert.deepEqual(changed("client/factory/screen.tsx"), factory);
  const combined = changed("client/sidebar-view/rows.tsx", "client/factory/screen.tsx", ...sidebar);
  assert.deepEqual(combined.sort(), [...factory, ...sidebar].sort());
  assert.deepEqual(changed("client/factory/model.test.ts"), ["client/factory/model.test.ts"]);
  assert.ok(changed("client/bots/panel.tsx").includes("test-support/bot-draft-ui.test.ts"));
  assert.ok(changed("client/observatory/charts.tsx").includes("test-support/dashboard-ui.test.ts"));
  const primitives = changed("client/ui/primitives.tsx");
  assert.ok(groupFiles("ui").every(file => primitives.includes(file)));
  assert.ok(primitives.every(file => !git.includes(file)));
});

test("shared code selects consumers across layers, including transitive imports", () => {
  const files = changed("shared/markdown-fence.ts");
  assert.ok(groupFiles("shared").every(file => files.includes(file)));
  assert.ok(files.includes("client/quick-choices/model.test.ts"));
  assert.ok(files.includes("server/rich-reply/feature.test.ts"));
  assert.ok(files.length < all.length);
  const worktrees = changed("server/worktrees/git.ts");
  assert.ok(git.every(file => worktrees.includes(file)));
  assert.ok(changed("server/todos/store.ts").includes("server/todos/service.test.ts"));
});

test("empty selections cannot invoke implicit discovery, unknown changes fall back to all tests", () => {
  assert.deepEqual(changed(), []);
  assert.deepEqual(changed("README.md"), ["server/repo-invariants.test.ts"]);
  for (const file of ["package.json", "package-lock.json", "tsconfig.json", "tools/test-scope.mjs",
    "test-support/local-ts.mjs", "future/file.ts", "server/new-feature/feature.ts"]) {
    assert.deepEqual(changed("client/sidebar-view/rows.tsx", file), all, file);
  }
  assert.deepEqual(selectChanged({ full: "Missing history" }).files, all);
});

test("Git selection includes branch commits, both sides of renames, staged and unstaged edits and untracked files", t => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-test-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  run("init", "-q", "-b", "topic");
  write("old name.ts", "rename");
  write("local.ts", "original");
  write("partial.ts", "original");
  write(".gitignore", "ignored.ts\n");
  run("add", ".");
  run("commit", "-qm", "base");
  assert.ok(changedFiles(cwd).full);
  run("branch", "main");
  assert.deepEqual(changedFiles(cwd).paths, []);
  write("branch.ts", "committed");
  run("add", "branch.ts");
  run("commit", "-qm", "topic");
  renameSync(join(cwd, "old name.ts"), join(cwd, "new name.ts"));
  write("partial.ts", "staged");
  run("add", "-A");
  write("partial.ts", "original");
  write("local.ts", "unstaged");
  write("untracked 空格.ts", "new");
  write("ignored.ts", "ignored");
  const local = ["old name.ts", "new name.ts", "local.ts", "partial.ts", "untracked 空格.ts"];
  assert.deepEqual(changedFiles(cwd).paths.sort(), ["branch.ts", ...local].sort());
  assert.deepEqual(changedFiles(cwd, "HEAD").paths.sort(), local.sort());
  assert.throws(() => changedFiles(cwd, "nonexistent-branch"));
});
