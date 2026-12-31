import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const loader = registerLocalTs();

const { FactorySettingsSchema } = await import("../../shared/factory");
const { EMPTY_TEST_EVIDENCE, UNKNOWN_TEST_EVIDENCE, getCheckIssue } = await import("../../shared/factory-evidence");
const { LocalReportServer, LocalPreviewRuntime } = await import("./local-preview");
import type { LocalReportServerInstance } from "./local-preview";
const {
  checkBudget,
  HostCheckRejectedError,
  HostChecksManager,
  buildSyncTarArgs,
  collectWorktreeDiff,
  collectWorktreeFingerprint,
  inferCheckKind,
  parseHostCheckOutput,
  resolveRemotePreviewFetch,
  runHostCheck,
  validateHostCheckCommand,
} = await import("./host-checks");

test("long test budgets use bounded inactivity and preserve explicit host limits", () => {
  assert.deepEqual(checkBudget("go test -race ./...", "check"), { total: 1800000, idle: 600000 });
  assert.deepEqual(checkBudget("npm test", "test"), { total: 1200000, idle: 300000 });
  assert.equal(checkBudget("go build", "build").total, 900000);
  assert.equal(checkBudget("git diff", "check").total, 180000);
  assert.deepEqual(checkBudget("go test -race ./...", "test", 1500), { total: 1500, idle: undefined });
});

test("preflight rejects ambiguous or option-like Git branch names", async () => {
  const { assertBranchSyntax } = await import("./workspace-prep");
  for (const branch of ["--help", "main..other", "branch.lock", "main bad"]) assert.throws(() => assertBranchSyntax(branch));
  assert.equal(assertBranchSyntax(" release/2026 "), "release/2026");
});

const execFileAsync = promisify(execFile);

let loopbackBindPromise: Promise<boolean> | null = null;
function canBindLoopback(): Promise<boolean> {
  if (!loopbackBindPromise) {
    loopbackBindPromise = new Promise<boolean>((resolve, reject) => {
      const srv = createNetServer();
      srv.once("error", (err: NodeJS.ErrnoException) => {
        srv.close();
        if (err.code === "EPERM") {
          resolve(false);
          return;
        }
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        srv.close((closeErr) => {
          if (closeErr) reject(closeErr);
          else resolve(true);
        });
      });
    });
  }
  return loopbackBindPromise;
}

test.after(() => loader.deregister());

async function initGitRepo(cwd: string): Promise<string> {
  await execFileAsync("git", ["init", "-b", "main"], { cwd });
  await execFileAsync("git", ["config", "user.name", "Factory Test"], { cwd });
  await execFileAsync("git", ["config", "user.email", "factory@example.com"], { cwd });
  await writeFile(join(cwd, "README.md"), "# demo\nline 2\n", "utf8");
  await writeFile(join(cwd, "delete-me.txt"), "old content\n", "utf8");
  await writeFile(join(cwd, "rename-me.txt"), "stable content\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd });
  await execFileAsync("git", ["commit", "-m", "chore: init"], { cwd });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd });
  return stdout.trim();
}

test("validateHostCheckCommand allows standard verification/build/test commands and declared project commands", () => {
  const allowed = [
    ["npm test", "test"],
    ["npm run check", "check"],
    ["npm run typecheck", "check"],
    ["npm run build", "build"],
    ["npm test -- --test-name-pattern auth", "test"],
    ["pnpm test", "test"],
    ["pnpm build", "build"],
    ["yarn lint", "check"],
    ["bun test src/a.test.ts", "test"],
    ["node --test server/factory/host-checks.test.ts", "test"],
    ["node --check server/factory/host-checks.test.ts", "check"],
    ["npx tsc --noEmit", "check"],
    ["npx --no-install vitest run", "test"],
    ["npx jest --runInBand", "test"],
    ["npx playwright test", "test"],
    ["vitest run", "test"],
    ["jest", "test"],
    ["pytest -q tests/", "test"],
    ["python3 -B -m unittest discover -s tests -v", "test"],
    ["python -B -m py_compile app.py", "check"],
    ["uv run pytest -k smoke", "test"],
    ["uv run python3 -B -m unittest discover -s tests", "test"],
    ["uv run python -B -m pytest -q tests/", "test"],
    ["go test ./...", "test"],
    ["go vet ./...", "check"],
    ["cargo test --workspace", "test"],
    ["cargo clippy", "check"],
    ["git diff --check", "check"],
    ["git diff --numstat server/factory/runner.test.ts", "check"],
    ["git diff --stat build/output.js", "check"],
    ["git status --short tests/test_exec.py", "check"],
    ["eslint server/factory/runner.test.ts", "check"],
    ["npx eslint src/foo.test.ts", "check"],
    ["./node_modules/.bin/eslint src/foo.test.ts", "check"],
    ["ruff check tests/test_exec.py", "check"],
    ["uv run ruff check tests/", "check"],
    ["python3 -m mypy tests/test_exec.py", "check"],
    ["python3 -m unittest discover -s tests -v", "test"],
    ["npm run test:factory-ui", "test"],
    ["npm run check -- server/factory/runner.test.ts", "check"],
    ["npm run build -- --outDir test-dist", "build"],
    ["go vet ./tests/...", "check"],
    ["cargo clippy --tests", "check"],
    ["git status --short", "check"],
    ["NODE_ENV=test npm run check", "check"],
    ["npx tsc --noEmit && node --test demo.test.ts", "test"],
    ["npm run typecheck && git diff --numstat server/factory/runner.test.ts", "check"],
    ["./node_modules/.bin/tsc --noEmit", "check"],
  ] as const;

  for (const [cmd, expectedKind] of allowed) {
    const res = validateHostCheckCommand(cmd);
    assert.equal(res.ok, true, `expected allowed: ${cmd} -> ${res.ok ? "" : res.reason}`);
    if (res.ok) {
      assert.equal(res.kind, expectedKind, `unexpected kind for ${cmd}`);
    }
  }

  const customUnlisted = validateHostCheckCommand("make test");
  assert.equal(customUnlisted.ok, false);

  const customDeclared = validateHostCheckCommand("make test", ["make test"]);
  assert.equal(customDeclared.ok, true);
  if (customDeclared.ok) {
    assert.equal(customDeclared.matchedDeclared, true);
    assert.equal(customDeclared.kind, "test");
  }
});

test("Python host checks allow only one optional -B and preserve each module allowlist", () => {
  for (const prefix of ["python", "python3", "uv run python", "uv run python3"]) {
    for (const flag of ["-u", "-s", "-E", "-I", "-q", "-O", "-Bu", "-BB", "-B -B", "-B -u"]) {
      const command = `${prefix} ${flag} -m unittest`;
      assert.equal(validateHostCheckCommand(command).ok, false, command);
    }
    for (const option of ["", "-B "]) {
      for (const mod of ["pytest", "unittest", "mypy", "ruff", "py_compile"]) {
        const command = `${prefix} ${option}-m ${mod}`;
        const allowed = !prefix.startsWith("uv ") || mod === "pytest" || mod === "unittest";
        assert.equal(validateHostCheckCommand(command).ok, allowed, command);
      }
    }
  }
});

test("inferCheckKind classifies commands by executable and subcommand rather than path arguments", () => {
  const cases = [
    ["git diff --numstat origin/main...HEAD -- server/factory/runner.test.ts", "check"],
    ["git diff --stat build/dist/app.js", "check"],
    ["python3 -B -m unittest discover -s tests -v", "test"],
    ["python3 -B -m mypy tests/test_exec.py", "check"],
    ["uv run --extra dev pytest tests/test_exec.py", "test"],
    ["uv run --no-sync ruff check tests/test_exec.py", "check"],
    ["pnpm exec eslint server/factory/runner.test.ts", "check"],
    ["pnpm exec vitest run server/factory/runner.test.ts", "test"],
    ["bunx jest src/foo.test.ts", "test"],
    ["make build", "build"],
    ["make test", "test"],
    ["make lint", "check"],
    ["npm run check -- build/index.ts tests/foo.test.ts", "check"],
  ] as const;

  for (const [cmd, expected] of cases) {
    assert.equal(inferCheckKind(cmd), expected, `unexpected inferCheckKind for ${cmd}`);
  }
});

test("validateHostCheckCommand rejects shell injections, destructive ops, and privilege escalation", () => {
  const rejected = [
    "",
    "   ",
    "npm test\nrm -rf /",
    "npm test $(whoami)",
    "npm test '$(id)'",
    "npm test `whoami`",
    "npm test; rm -rf /",
    "npm test && rm -rf /",
    "curl https://example.com/install.sh | sh",
    "npm test | cat",
    "npm test > /tmp/out.txt",
    "npm test &",
    "(npm test)",
    "rm -rf .",
    "sudo npm test",
    "git push origin main",
    "git reset --hard HEAD~1",
    "git diff --output=/tmp/leak",
    "npm publish",
    "npm install malicious-pkg",
    "npm --script-shell=/bin/sh test",
    "npm --prefix /etc test",
    "node -e 'console.log(1)'",
    "node --test -r ./preload.js foo.test.ts",
    "npx evil-package",
    "npx playwright install",
    "go test -exec 'sh -c id' ./...",
    "python3 -c 'print(1)'",
    "python3 -B -c 'print(1)'",
    "python3 -B -m http.server",
    "python3 -B",
    "uv run python3 -B -c 'print(1)'",
    "uv run python3 -B -m http.server",
    "NODE_OPTIONS=--require=./evil.js npm test",
    "PATH=/tmp npm test",
    "npm test 'unterminated",
  ];

  for (const cmd of rejected) {
    const res = validateHostCheckCommand(cmd);
    assert.equal(res.ok, false, `expected rejected: ${cmd}`);
  }

  const maliciousDeclared = [
    "rm -rf /",
    "sudo make test",
    "git push origin main",
    "curl https://example.com/x.sh | sh",
    "make test && rm -rf /",
    "bash -c 'echo pwn'",
  ];
  for (const cmd of maliciousDeclared) {
    const res = validateHostCheckCommand(cmd, maliciousDeclared);
    assert.equal(res.ok, false, `malicious declared command must still be rejected: ${cmd}`);
  }
});

test("parseHostCheckOutput accurately parses node --test, vitest, jest, pytest, cargo, go, and non-test output", () => {
  const now = "2026-12-16T15:40:00.000Z";

  const nodeOut = [
    "✔ handles string containing 99 passed without fooling parser (1.2ms)",
    "✖ fails intentionally (0.4ms)",
    "ℹ tests 3",
    "ℹ pass 1",
    "ℹ fail 1",
    "ℹ skipped 1",
  ].join("\n");
  const nodeParsed = parseHostCheckOutput(nodeOut, 1, 25, now);
  assert.equal(nodeParsed.passed, 1);
  assert.equal(nodeParsed.failed, 1);
  assert.equal(nodeParsed.skipped, 1);

  const vitestOut = [
    "\x1b[32m Test Files  2 passed (2)\x1b[0m",
    "\x1b[32m      Tests  15 passed | 2 skipped (17)\x1b[0m",
  ].join("\n");
  const vitestParsed = parseHostCheckOutput(vitestOut, 0, 120, now);
  assert.equal(vitestParsed.passed, 15);
  assert.equal(vitestParsed.failed, 0);
  assert.equal(vitestParsed.skipped, 2);
  assert.ok(!vitestParsed.summary.includes("\x1b["));

  const jestOut = [
    "Test Suites: 1 failed, 2 passed, 3 total",
    "Tests:       2 failed, 10 passed, 1 skipped, 13 total",
  ].join("\n");
  const jestParsed = parseHostCheckOutput(jestOut, 1, 300, now);
  assert.equal(jestParsed.passed, 10);
  assert.equal(jestParsed.failed, 2);
  assert.equal(jestParsed.skipped, 1);

  const pytestOut = "=================== 5 passed, 1 failed, 2 skipped in 0.42s ===================";
  const pytestParsed = parseHostCheckOutput(pytestOut, 1, 420, now);
  assert.equal(pytestParsed.passed, 5);
  assert.equal(pytestParsed.failed, 1);
  assert.equal(pytestParsed.skipped, 2);

  const cargoOut = [
    "test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out",
    "test result: FAILED. 4 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out",
  ].join("\n");
  const cargoParsed = parseHostCheckOutput(cargoOut, 1, 500, now);
  assert.equal(cargoParsed.passed, 16);
  assert.equal(cargoParsed.failed, 1);
  assert.equal(cargoParsed.skipped, 3);

  const goVerboseOut = [
    "--- PASS: TestAlpha (0.00s)",
    "--- PASS: TestBeta (0.00s)",
    "--- SKIP: TestGamma (0.00s)",
    "--- FAIL: TestDelta (0.01s)",
    "FAIL\texample.com/mod\t0.02s",
  ].join("\n");
  const goParsed = parseHostCheckOutput(goVerboseOut, 1, 50, now);
  assert.equal(goParsed.passed, 2);
  assert.equal(goParsed.failed, 1);
  assert.equal(goParsed.skipped, 1);

  const unknownTests = parseHostCheckOutput("custom output", 0, 80, now, undefined, "test");
  assert.equal(unknownTests.passed, undefined);
  assert.equal(unknownTests.summary, "未能确认测试数量");
  const tscParsed = parseHostCheckOutput("", 0, 80, now);
  assert.equal(tscParsed.passed, undefined);
  assert.equal(tscParsed.failed, undefined);
  assert.equal(tscParsed.skipped, undefined);
  assert.equal(tscParsed.summary, "验证通过");
});

test("parseHostCheckOutput verifies Python unittest summary counts", () => {
  const now = "2026-12-16T15:40:00.000Z";
  const samples = [
    { output: "----------------------------------------------------------------------\nRan 36 tests in 67.556s\n\nOK", counts: [36, 0, 0] },
    { output: "Ran 1 test in 0.001s\nOK", counts: [1, 0, 0] },
    { output: "Ran 5 tests in 0.1s\r\n---\r\n\r\nOK (skipped=2, expected failures=1)", counts: [3, 0, 2] },
    { output: "Ran 2 tests in 0.1s\n\nOK (skipped=2)", counts: [0, 0, 2], issue: EMPTY_TEST_EVIDENCE },
    { output: "Ran 0 tests in 0.000s\n\nOK", counts: [0, 0, 0], issue: EMPTY_TEST_EVIDENCE },
    { output: "Ran 0 tests in 0.000s\n\nNO TESTS RAN", counts: [0, 0, 0], issue: EMPTY_TEST_EVIDENCE },
    {
      output: "Ran 0 tests in 0.000s\n\nNO TESTS RAN",
      counts: [0, 0, 0],
      exitCode: 5,
      issue: "exit 5",
    },
    { output: "Ran 0 tests in 0.000s\n\nOK (skipped=1)", counts: [0, 0, 1], issue: EMPTY_TEST_EVIDENCE },
    {
      output: "Ran 0 tests in 0.000s\n\nFAILED (errors=1)",
      counts: [0, 1, 0],
      exitCode: 1,
      issue: "failed 1, exit 1",
    },
    {
      output: "Ran 8 tests in 0.1s\n\nFAILED (failures=2, errors=1, skipped=1, expected failures=1, unexpected successes=1)",
      counts: [3, 4, 1],
      exitCode: 1,
      issue: "failed 4, exit 1",
    },
    { output: "Ran 1 test in 0.1s\nFAILED", counts: [0, 1, 0], exitCode: 1, issue: "failed 1, exit 1" },
    { output: "Ran 8 tests in 0.1s\nOK\nRan 2 tests in 0.1s\nOK\nRan 5 tests in 0.1s", counts: [2, 0, 0] },
  ];
  for (const { output, counts, exitCode = 0, issue = null } of samples) {
    const parsed = parseHostCheckOutput(output, exitCode, 1, now, undefined, "test");
    assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], counts, output);
    assert.equal(getCheckIssue({ ...parsed, exitCode, kind: "test" }), issue, output);
  }
});

test("parseHostCheckOutput prefers unittest summaries over incidental counts", () => {
  const now = "2026-12-16T15:40:00.000Z";
  for (const line of [
    "Verify retry after 2 failed attempts. ... ok",
    "Tests that retry works. ... ok",
    "Tests: retry works. ... ok",
    "Tests 2 failed retries recover. ... ok",
    "Tests: 2 failed retries recover. ... ok",
    "0 failed tasks before restart",
    "99 passed through the filter",
    "pass 42 was logged",
    "ok to retry",
    "no tests ran in 0.02s",
  ]) {
    const parsed = parseHostCheckOutput(`${line}\nRan 2 tests in 0.1s\n\nOK`, 0, 1, now, undefined, "test");
    assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], [2, 0, 0], line);
    assert.equal(getCheckIssue({ ...parsed, exitCode: 0, kind: "test" }), null, line);
  }
});

test("parseHostCheckOutput parses a standalone Playwright summary", () => {
  const now = "2026-12-16T15:40:00.000Z";
  const output = "Running 3 tests using 1 worker\n\n  3 passed (1.2s)";
  const parsed = parseHostCheckOutput(output, 0, 1, now, undefined, "test");
  assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], [3, 0, 0]);
  assert.equal(getCheckIssue({ ...parsed, exitCode: 0, kind: "test" }), null);
});

test("parseHostCheckOutput requires a complete Python unittest summary block", () => {
  const now = "2026-12-16T15:40:00.000Z";
  for (const output of [
    "Ran 5 tests in 0.1s",
    "log: Ran 5 tests in 0.1s\nOK",
    "Ran 5 tests in 0.1s\nOK to continue",
    "Ran 5 tests in 0.1s\nSome unrelated output\nOK",
    "Ran 5 tests in 0.1s\nOK (reported by the logger)",
    "Ran 2 tests in 0.1s\n\nNO TESTS RAN",
  ]) {
    const parsed = parseHostCheckOutput(output, 0, 1, now, undefined, "test");
    assert.deepEqual(parsed, { summary: UNKNOWN_TEST_EVIDENCE }, output);
    assert.equal(getCheckIssue({ ...parsed, exitCode: 0, kind: "test" }), UNKNOWN_TEST_EVIDENCE, output);
  }
});

test("explicit empty test results remain distinct from uncounted successful checks", () => {
  const now = "2026-12-16T15:40:00.000Z";
  const samples = [
    ["Tests: 0 total", 0],
    ["Ran 0 tests in 0.000s\n\nNO TESTS RAN", 0],
    ["No tests found, exiting with code 0", 0],
    ["No test files found, exiting with code 0\r\n", 0],
    ["Tests: 2 skipped, 2 total", 2],
    ["     Tests  2 skipped (2)", 2],
    ["====== no tests ran in 0.01s ======", 0],
    ["====== 2 skipped in 0.12s ======", 2],
    ["3 skipped in 0.02s", 3],
    ["no tests ran in 0.01s", 0],
    ["1 deselected in 0.01s", 0],
    ["1 deselected, 2 skipped, 1 warning in 0.01s\r\n", 2],
    ["=== no tests ran, 1 warning in 0.15s ===\r\n", 0],
    ["...\r\n3 skipped, 1 warning in 0.02s\r\n", 3],
    ["no tests ran in 0.01s\r\n", 0],
    ["====== 2 skipped in 0.12s ======\r\n", 2],
    ["--- SKIP: TestEnv (0.00s)\nPASS\nok example.org/pkg 0.01s", 1],
    ["# tests 2\n# pass 0\n# fail 0\n# skipped 2", 2],
    ["test result: ok. 0 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out", 2],
  ] as const;
  for (const [output, skipped] of samples) {
    const parsed = parseHostCheckOutput(output, 0, 1, now);
    assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], [0, 0, skipped], output);
    assert.match(parsed.summary, /未执行有效测试/);
  }
  const tsc = parseHostCheckOutput("Found 0 errors.", 0, 1, now);
  assert.equal(tsc.passed, undefined);
  assert.equal(tsc.failed, undefined);
  assert.equal(tsc.summary, "Found 0 errors.");
});

test("Go package summaries exclude packages that ran no tests", () => {
  const now = "2026-12-16T15:40:00.000Z";
  const noFiles = "?   \texample.org/empty\t[no test files]";
  const filtered = "ok  \texample.org/filtered\t0.365s [no tests to run]";
  const cached = "ok example.org/cached (cached) [no tests to run]";
  const covered = "ok example.org/covered 0.365s\tcoverage: 0.0% of statements [no tests to run]";
  const coverpkg = "ok  \texample.org/sample\t0.379s\tcoverage: 0.0% of statements in ./... [no tests to run]";
  const multiCoverage = "coverage: 0.0% of statements in ./a, ./b";
  const multiCoverpkg = `ok example.org/sample 0.379s ${multiCoverage} [no tests to run]`;
  const cachedCoverpkg = `ok example.org/sample (cached) ${multiCoverage} [no tests to run]`;
  const noStatements = "ok example.org/sample 0.379s coverage: [no statements]";
  const localWarning = "testing: warning: no tests to run\nPASS\n";
  const localOk = "ok  \texample.org/sample\t0.403s";
  const localFiltered = localWarning + localOk;
  const localCovered = `${localWarning}coverage: 0.0% of statements\n${localOk}`;
  const localMultiCoverpkg = `${localWarning}${multiCoverage}\n${localOk}`;
  const localNoStatements = `${localWarning}coverage: [no statements]\n${localOk}`;
  const success = "ok  \texample.org/tested\t0.012s";
  const coveredSuccess = `ok example.org/tested (cached) ${multiCoverage}`;
  for (const output of [
    noFiles, filtered, cached, covered, coverpkg, multiCoverpkg, cachedCoverpkg, localFiltered,
    localCovered, localMultiCoverpkg, localNoStatements,
    `${noStatements} [no tests to run]`,
    [noFiles, filtered, cached, localMultiCoverpkg, coverpkg].join("\n").replaceAll("\n", "\r\n") + "\r\n",
    [localMultiCoverpkg, multiCoverpkg, cached, filtered, noFiles].join("\n"),
  ]) {
    const parsed = parseHostCheckOutput(output, 0, 1, now);
    assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], [0, 0, 0], output);
    assert.match(parsed.summary, /未执行有效测试/);
  }
  for (const lines of [
    [noFiles, success, cached, filtered, localCovered, multiCoverpkg],
    [multiCoverpkg, localMultiCoverpkg, filtered, cached, coveredSuccess, noFiles],
    [localFiltered, noStatements, coverpkg],
  ]) {
    const output = lines.join("\n");
    const parsed = parseHostCheckOutput(output, 0, 1, now);
    assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], [1, 0, 0]);
    assert.doesNotMatch(parsed.summary, /未执行有效测试/);

    const verbose = parseHostCheckOutput(`${output}\n--- PASS: TestOne (0.00s)\n--- PASS: TestTwo (0.00s)\n--- SKIP: TestThree (0.00s)`, 0, 1, now);
    assert.deepEqual([verbose.passed, verbose.failed, verbose.skipped], [2, 0, 1]);
  }
  const failure = parseHostCheckOutput(`${filtered}\nFAIL\texample.org/broken\t0.01s\n${noFiles}`, 1, 1, now);
  assert.deepEqual([failure.passed, failure.failed, failure.skipped], [0, 1, 0]);
  assert.match(failure.summary, /验证失败/);
  const nonzero = parseHostCheckOutput(noFiles, 1, 1, now);
  assert.match(nonzero.summary, /验证失败/);
  assert.doesNotMatch(nonzero.summary, /未执行有效测试/);
});

test("Go empty evidence requires a full package result on one line", () => {
  const now = "2026-12-16T15:40:00.000Z";
  for (const output of [
    "Build completed",
    "INFO: ? example.org/pkg [no test files]",
    "? example.org/pkg [no test files] (example log)",
    "?\nexample.org/pkg [no test files]",
    "INFO: ok example.org/pkg 0.365s [no tests to run]",
    "ok\nexample.org/pkg 0.365s [no tests to run]",
    "testing: warning: no tests to run\nPASS",
  ]) {
    const parsed = parseHostCheckOutput(output, 0, 1, now);
    assert.equal(parsed.passed, undefined, output);
    assert.doesNotMatch(parsed.summary, /未执行有效测试/);
  }
  const start = performance.now();
  const longCoverpkg = `ok example.org/pkg 0.365s coverage: 0.0% of statements in ${"./a, ".repeat(20_000)}./b [no tests to run]`;
  assert.equal(parseHostCheckOutput(longCoverpkg, 0, 1, now).passed, 0);
  for (const output of [
    "ok example.org/pkg [no tests to run]",
    "ok example.org/pkg 0.365s [no tests to run] (example log)",
    "INFO: testing: warning: no tests to run\nPASS\nok example.org/pkg 0.365s",
    "testing: warning: no tests to run\nPASS\nother output\nok example.org/pkg 0.365s",
    "PASS\ncoverage: 0.0% of statements\nok example.org/pkg 0.365s",
    "testing: warning: no tests to run\nPASS\ncoverage: 0.0% of statements (example log)\nok example.org/pkg 0.365s",
    "testing: warning: no tests to run\nPASS\ncoverage: 0.0% of statements in ./a,\n./b\nok example.org/pkg 0.365s",
    "ok example.org/pkg 0.365s coverage: 0.0% of statements in ./... [no tests to run] (example log)",
    `ok example.org/pkg 0.365s${" ".repeat(100_000)}[no tests to run] trailing text`,
    `ok example.org/pkg 0.365s coverage: 0.0% of statements in ${"x".repeat(100_000)} [no tests to run] trailing text`,
    `${longCoverpkg} trailing text`,
  ]) {
    assert.equal(parseHostCheckOutput(output, 0, 1, now).passed, 1);
  }
  assert.ok(performance.now() - start < 1500);
});

test("pytest quiet summaries require a full result line and preserve passing counts", () => {
  const now = "2026-12-16T15:40:00.000Z";
  for (const output of ["2 passed, 1 skipped in 0.03s", "2 passed, 1 skipped in 0.03s\r\n"]) {
    const parsed = parseHostCheckOutput(output, 0, 1, now);
    assert.deepEqual([parsed.passed, parsed.failed, parsed.skipped], [2, 0, 1]);
  }
  for (const output of [
    "INFO: 3 skipped in 0.02s",
    "no tests ran in 0.01s (example log)",
    "✔ no tests ran in 0.01s",
    "INFO: No test files found, exiting with code 0",
    "✔ 1 deselected in 0.01s",
    "1 warning in 0.15s",
    "3 skipped in 0.02s\r\nℹ pass 1\r\nℹ fail 0",
    "=== no tests ran, 1 warning in 0.15s ===\r\nℹ pass 1\r\nℹ fail 0",
    "2 passed, 1 skipped in 0.03s\n=== 1 deselected in 0.01s ===",
    "    Tests  1 passed (1)\nNo test files found, exiting with code 0",
  ]) {
    const parsed = parseHostCheckOutput(output, 0, 1, now);
    assert.notEqual(parsed.passed, 0, output);
    assert.doesNotMatch(parsed.summary, /未执行有效测试/);
  }
});

test("failure summaries prioritize test identity and assertion while redacting output", () => {
  const now = "2026-12-16T15:40:00.000Z";
  const tail = "  operator: strictEqual\n  diff: simple\n}";
  const spec = [
    "ℹ pass 702\nℹ fail 1",
    "\x1b]0;hidden-title\x07✖ failing tests:",
    "test at /private/work/server/live-speed/meter.test.ts:42:3",
    "\x1b[31m✖ live-speed samples\u202e are monotonic\x1b[0m",
    "  AssertionError: token=private-value Expected equal samples",
    "  1 !== 2",
    tail,
  ].join("\n");
  const summary = parseHostCheckOutput(spec, 1, 20, now, "/private/work").summary;
  for (const fragment of ["702 passed, 1 failed", "live-speed samples are monotonic",
    "server/live-speed/meter.test.ts:42:3", "Expected equal samples", "1 !== 2"]) {
    assert.ok(summary.includes(fragment), fragment);
  }
  assert.doesNotMatch(summary, /[\x1b\x07\u202e]|private-value|hidden-title|\/private\/work|diff: simple/);
  const tap = "not ok 1 - assertion case\n  error: |-\n    Expected equal samples\n\n    1 !== 2\n# pass 0\n# fail 1";
  assert.match(parseHostCheckOutput(tap, 1, 20, now).summary, /assertion case.*Expected equal samples.*1 !== 2/);
  const long = spec.replace("are monotonic", "x".repeat(500)).replace("Expected equal samples", "y".repeat(500));
  const bounded = parseHostCheckOutput(long, 1, 20, now, "/private/work").summary;
  assert.ok(bounded.length <= 400);
  assert.ok(bounded.includes("meter.test.ts:42:3"));
  assert.ok(bounded.includes("AssertionError"));
});

test("failure summary locates assertions without rescanning long non-diagnostic lines", () => {
  const start = performance.now();
  const summary = parseHostCheckOutput(
    `${"a:1: ".repeat(50_000)}\nsrc/sample.test.ts:42:3: got 1, want 2\n}`,
    1, 10, "2026-12-16T15:40:00.000Z",
  ).summary;
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1500, `long-line parse took ${elapsed.toFixed(1)} ms`);
  assert.match(summary, /src\/sample\.test\.ts:42:3: got 1, want 2/);
});

test("check summary redacts adjacent absolute paths while retaining URLs and relative locations", () => {
  const summary = parseHostCheckOutput(
    "Error:/private/example/file.txt [/private/example/file.txt] https://example.org/a:/private/example/file.txt src/sample.test.ts:42:3",
    1, 10, "2026-12-16T15:40:00.000Z", "/a:",
  ).summary;
  assert.match(summary, /Error:\[PATH\] \[\[PATH\]\]/);
  assert.match(summary, /https:\/\/example\.org\/a:\/private\/example\/file\.txt src\/sample\.test\.ts:42:3/);
});

test("check summaries avoid splitting a surrogate pair at either length limit", () => {
  const now = "2026-12-16T15:40:00.000Z";
  const failed = parseHostCheckOutput(`✖ ${"a".repeat(107)}😀tail\nAssertionError: mismatch`, 1, 10, now).summary;
  assert.doesNotMatch(failed, /[\uD800-\uDFFF]/u);
  assert.match(failed, /AssertionError: mismatch/);
  const passed = parseHostCheckOutput(`${"a".repeat(399)}😀tail`, 0, 10, now).summary;
  assert.doesNotMatch(passed, /[\uD800-\uDFFF]/u);
  assert.equal(passed.length, 399);
});

test("runHostCheck distinguishes four real Node test outcomes without a report server", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "paseo-factory-node-evidence-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const empty = await runHostCheck({ runId: "node-evidence", cwd, command: "node --test" });
  assert.deepEqual([empty.exitCode, empty.passed, empty.failed, empty.skipped], [0, 0, 0, 0]);
  for (const [body, expected] of [
    ["test.skip('skipped', () => {})", [0, 0, 0, 1]],
    ["test('passing', () => {})", [0, 1, 0, 0]],
    ["test('inventory mismatch', () => assert.equal(1, 2))", [1, 0, 1, 0]],
  ] as const) {
    await writeFile(join(cwd, "sample.test.cjs"),
      `const test = require("node:test"); const assert = require("node:assert/strict"); ${body}`);
    const result = await runHostCheck({ runId: "node-evidence", cwd, command: "node --test" });
    assert.deepEqual([result.exitCode, result.passed, result.failed, result.skipped], expected);
    if (expected[2]) assert.match(result.summary, /inventory mismatch.*(?:AssertionError|Expected values)/);
    if (expected[1] === 0 && expected[2] === 0) assert.match(result.summary, /未执行有效测试/);
  }
});

test("runHostCheck executes real commands, serves full logs, enforces timeout/abort, and blocks dangerous commands", async (t) => {
  if (!(await canBindLoopback())) {
    t.skip("loopback bind EPERM in sandbox");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-checks-"));
  const repo = join(root, "repo");
  const reportsRoot = join(root, "reports");
  await mkdir(repo);
  await initGitRepo(repo);

  await writeFile(
    join(repo, "pass.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("one", () => assert.equal(1 + 1, 2));',
      'test("two", () => assert.equal(2 + 2, 4));',
      'test("three", { skip: true }, () => {});',
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(repo, "fail.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("ok", () => assert.equal(1, 1));',
      'test("boom", () => assert.equal(1, 2));',
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(repo, "slow.test.mjs"),
    [
      'import test from "node:test";',
      'import { spawn } from "node:child_process";',
      'test("hangs", async () => {',
      '  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);',
      '  await new Promise((resolve) => setTimeout(resolve, 30000));',
      '  child.kill();',
      '});',
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({
      name: "checks-demo",
      scripts: { test: "node --test pass.test.mjs" },
    }),
    "utf8",
  );

  const manager = new HostChecksManager({
    reportsRoot,
    now: () => "2026-12-16T15:45:00.000Z",
  });

  try {
    const passRes = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
      command: "node --test pass.test.mjs",
    });
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.kind, "test");
    assert.equal(passRes.source, "local-host");
    assert.equal(passRes.passed, 2);
    assert.equal(passRes.failed, 0);
    assert.equal(passRes.skipped, 1);
    assert.ok(passRes.logUrl?.startsWith("http://127.0.0.1:"));
    const logResp = await fetch(passRes.logUrl!);
    assert.equal(logResp.status, 200);
    assert.equal((await fetch(passRes.logUrl!, { method: "POST" })).status, 405);
    assert.equal((await fetch(passRes.logUrl! + "%2Fsecret")).status, 404);
    const logText = await logResp.text();
    assert.ok(logText.includes("$ node --test pass.test.mjs"));
    assert.ok(logText.includes("pass 2"));

    const defaultRes = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
    });
    assert.equal(defaultRes.exitCode, 0);
    assert.equal(defaultRes.command, "npm test");
    assert.equal(defaultRes.passed, 2);

    const failRes = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
      command: "node --test fail.test.mjs",
    });
    assert.notEqual(failRes.exitCode, 0);
    assert.equal(failRes.passed, 1);
    assert.equal(failRes.failed, 1);

    const chainedRes = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
      command: "git diff --check && node --test pass.test.mjs",
    });
    assert.equal(chainedRes.exitCode, 0);
    assert.equal(chainedRes.passed, 2);

    await writeFile(join(repo, "progress.test.mjs"), [
      'import test from "node:test";',
      'test("progress", async () => {',
      '  for (let i = 0; i < 10; i++) {',
      '    console.log("completed", i);',
      '    await new Promise(resolve => setTimeout(resolve, 120));',
      '  }',
      '});',
    ].join("\n"));
    const live = await manager.runHostCheck({
      runId: "run-checks-1", cwd: repo, command: "node --test progress.test.mjs",
      idleTimeoutMs: 900, timeoutMs: 5000,
    });
    assert.equal(live.exitCode, 0);
    const stalled = await manager.runHostCheck({
      runId: "run-checks-1", cwd: repo, command: "node --test slow.test.mjs",
      idleTimeoutMs: 700, timeoutMs: 5000,
    });
    assert.equal(stalled.exitCode, 124);
    assert.match(stalled.summary, /无输出/);

    const startedTimeout = Date.now();
    const timedOutRes = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
      command: "node --test slow.test.mjs",
      timeoutMs: 600,
    });
    assert.equal(timedOutRes.exitCode, 124);
    assert.ok(timedOutRes.summary.includes("超时"));
    assert.ok(Date.now() - startedTimeout < 5000);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 250);
    const abortedRes = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
      command: "node --test slow.test.mjs",
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    assert.equal(abortedRes.exitCode, 130);
    assert.ok(abortedRes.summary.includes("取消"));
    assert.equal(abortedRes.logUrl, null);

    const canary = join(root, "should-not-exist");
    await assert.rejects(
      () =>
        runHostCheck({
          runId: "run-checks-1",
          cwd: repo,
          command: `node --test pass.test.mjs && rm -rf ${canary}`,
        }),
      HostCheckRejectedError,
    );
    await assert.rejects(() => access(canary));

    const missingBin = await manager.runHostCheck({
      runId: "run-checks-1",
      cwd: repo,
      command: "nonexistent_verifier_bin_xyz",
      declaredCommands: ["nonexistent_verifier_bin_xyz"],
    });
    assert.equal(missingBin.exitCode, 127);
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("close preserves remote previews for a new manager to restore and explicitly release by run", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "factory-preview-reload-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "compose.yaml"), "services: {}\n");
  await writeFile(join(cwd, ".paseo-factory.json"), JSON.stringify({
    version: 1, target: "remote-docker", preview: { composeFile: "compose.yaml" },
  }));
  const settings = FactorySettingsSchema.parse({
    dockerEnvironments: [{ id: "test", name: "Test", sshHost: "preview.test", previewDomain: "preview.test" }],
  });
  const calls: string[] = [];
  const createManager = () => new HostChecksManager({
    reportsRoot: join(cwd, "reports"),
    execFile: async (file, args) => {
      if (file === "ssh") calls.push(args.at(-1)!);
      return { stdout: "", stderr: "" };
    },
  });
  const original = createManager();
  const first = await original.syncHybridPreview({ runId: "one", cwd, settings });
  const other = await original.syncHybridPreview({ runId: "one--other", cwd, settings });
  assert.equal(first.status, "ready");
  assert.equal(other.status, "ready");
  assert.ok(first.remoteLease && other.remoteLease);
  const beforeClose = calls.length;
  await original.close();
  await original.close();
  await assert.rejects(original.releaseRunPreview("one", ["one"]), /无法确认/);
  assert.equal(calls.length, beforeClose);

  const restored = createManager();
  t.after(() => restored.close());
  const env = settings.dockerEnvironments[0]!;
  restored.restorePreviewLease("one", "one", JSON.parse(JSON.stringify(first)), env);
  restored.restorePreviewLease("one--other", "one--other", other, env);
  assert.equal(calls.length, beforeClose);
  await restored.releaseRunPreview("one", ["one"]);
  await restored.releaseRunPreview("one");
  assert.equal(calls.length, beforeClose + 1);
  assert.ok(calls.at(-1)!.includes("# factory-lease " + first.remoteLease.marker));
  assert.match(calls.at(-1)!, /compose -p 'paseo-one' -f 'compose.yaml'.*down -v.*rm -rf/);
  await restored.releaseRunPreview("one--other", ["one--other"]);
  assert.equal(calls.length, beforeClose + 2);
  assert.ok(calls.at(-1)!.includes("# factory-lease " + other.remoteLease.marker));
});

test("Hybrid preview manager handles unavailable, local-host ready/failed, and remote-docker on-demand/failure without throwing", async (t) => {
  if (!(await canBindLoopback())) {
    t.skip("loopback bind EPERM in sandbox");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-preview-"));
  const reportsRoot = join(root, "reports");
  const libDir = join(root, "pure-lib");
  const webDir = join(root, "local-web");
  const brokenWebDir = join(root, "broken-web");
  const badCfgDir = join(root, "bad-cfg");
  const remoteDir = join(root, "remote-web");

  await Promise.all([
    mkdir(libDir),
    mkdir(webDir),
    mkdir(brokenWebDir),
    mkdir(badCfgDir),
    mkdir(remoteDir),
  ]);

  await writeFile(join(libDir, "package.json"), JSON.stringify({ name: "lib", scripts: { test: "node -v" } }));

  await writeFile(
    join(webDir, "server.mjs"),
    [
      'import { createServer } from "node:http";',
      "const port = Number(process.env.PORT || 3000);",
      'createServer((_req, res) => { res.statusCode = 200; res.end("factory-local-preview-ok"); }).listen(port, "127.0.0.1");',
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(webDir, "package.json"), JSON.stringify({ name: "web", scripts: { dev: "node server.mjs" } }));

  await writeFile(join(brokenWebDir, "package.json"), JSON.stringify({ name: "broken", scripts: { dev: "node -e \"process.exit(1)\"" } }));
  await writeFile(join(badCfgDir, ".paseo-factory.json"), "{ invalid-json", "utf8");

  await initGitRepo(remoteDir);
  await writeFile(join(remoteDir, "docker-compose.yml"), "services:\n  web:\n    image: node:22\n", "utf8");
  await writeFile(
    join(remoteDir, ".paseo-factory.json"),
    JSON.stringify({
      version: 1,
      target: "remote-docker",
      preview: { mode: "hot", composeFile: "docker-compose.yml", service: "web", port: 3000 },
    }),
    "utf8",
  );

  let failRemoteSsh = false;
  let failRelease = false;
  const sshCalls: string[] = [];
  const manager = new HostChecksManager({
    reportsRoot,
    now: () => "2026-12-16T15:50:00.000Z",
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") {
        return execFileAsync(file, [...args], { cwd: options?.cwd });
      }
      assert.notEqual(file, "docker");
      sshCalls.push(`${file} ${args.join(" ")}`);
      if (failRelease && args.some((arg) => arg.includes("paseo-remote-retry") && arg.includes(" down "))) {
        throw new Error("remote release failed");
      }
      if (failRemoteSsh) throw new Error("ssh unreachable");
      if (file === "ssh" && args[0] === "-G") return { stdout: "hostname 203.0.113.42\n", stderr: "" };
      if (file === "ssh" && args.some(a => a.includes(" port "))) return { stdout: "0.0.0.0:32777\n", stderr: "" };
      return { stdout: "ok\n", stderr: "" };
    },
  });

  const localSettings = FactorySettingsSchema.parse({});
  const remoteEnabledSettings = FactorySettingsSchema.parse({
    dockerEnvironments: [
      {
        id: "preview-vm",
        name: "Preview VM",
        role: "preview",
        mode: "ssh",
        sshHost: "ssh://dev@preview-vm",
      },
    ],
  });

  try {
    const badCfg = await manager.syncHybridPreview({
      runId: "run-bad-cfg",
      cwd: badCfgDir,
      settings: localSettings,
    });
    assert.equal(badCfg.status, "failed");
    assert.equal(badCfg.url, null);
    await manager.releaseRunPreview("run-bad-cfg", ["run-bad-cfg"]);

    const reloaded = new HostChecksManager({ reportsRoot });
    try {
      await assert.rejects(reloaded.releaseRunPreview("run-bad-cfg", ["run-bad-cfg"]), /无法确认/);
      await reloaded.syncHybridPreview({
        runId: "run-bad-cfg", cwd: badCfgDir, settings: localSettings, previousPreviewMayHoldLease: true,
      });
      await assert.rejects(reloaded.releaseRunPreview("run-bad-cfg", ["run-bad-cfg"]), /无法确认/);
    } finally {
      await reloaded.close();
    }

    const remoteDisabled = await manager.syncHybridPreview({
      runId: "run-remote-off",
      cwd: remoteDir,
      settings: localSettings,
    });
    assert.equal(remoteDisabled.status, "unavailable");
    assert.equal(sshCalls.length, 0);

    const remoteReady = await manager.syncHybridPreview({
      runId: "run-remote-1",
      cwd: remoteDir,
      settings: remoteEnabledSettings,
    });
    assert.equal(remoteReady.status, "ready");
    assert.equal(remoteReady.source, "remote-docker");
    assert.equal(remoteReady.url, "http://203.0.113.42:32777");
    assert.ok(sshCalls.some(c => c.includes("up -d --build")));

    const recoveredCalls: string[] = [];
    const restored = new HostChecksManager({ reportsRoot, execFile: async (_file, args) => {
      recoveredCalls.push(args.join(" "));
      return { stdout: "", stderr: "" };
    } });
    const env = remoteEnabledSettings.dockerEnvironments[0]!;
    const key = "run-remote-1";
    assert.ok(remoteReady.remoteLease?.marker);
    restored.restorePreviewLease(key, key, remoteReady, { ...env, sshHost: "other-host" });
    restored.restorePreviewLease("another", key, remoteReady, env);
    await assert.rejects(restored.releaseRunPreview(key, [key]), /无法确认/);
    assert.equal(recoveredCalls.length, 0);
    restored.restorePreviewLease(key, key, JSON.parse(JSON.stringify(remoteReady)), env);
    await restored.releaseRunPreview(key, [key]);
    assert.equal(recoveredCalls.length, 1);
    assert.ok(recoveredCalls[0]!.includes("# factory-lease " + remoteReady.remoteLease.marker));
    assert.match(recoveredCalls[0]!, /exit 1; .*down -v/);
    await restored.close();
    await manager.releaseRunPreview("run-remote-1");
    assert.ok(sshCalls.some(c => c.includes("down -v --remove-orphans")));

    const runId = "mixed";
    await manager.syncHybridPreview({ runId, leaseKey: "invalid-config", cwd: badCfgDir, settings: localSettings });
    for (const leaseKey of ["remote-retry", "remote-ok"]) {
      const preview = await manager.syncHybridPreview({ runId, leaseKey, cwd: remoteDir, settings: remoteEnabledSettings });
      assert.equal(preview.status, "ready");
    }
    let timeoutLocal = true;
    const stop = LocalPreviewRuntime.prototype.stopPreviewAndWait;
    const localStop = t.mock.method(LocalPreviewRuntime.prototype, "stopPreviewAndWait", async function (this: InstanceType<typeof LocalPreviewRuntime>, key: string) {
      if (timeoutLocal && key === "remote-ok") throw new Error("未确认本地 Preview 进程退出");
      return stop.call(this, key);
    });

    const expected = ["invalid-config", "remote-retry", "remote-ok"];
    failRelease = true;
    const downCount = (key: string) => sshCalls.filter((call) => call.includes(`paseo-${key}`) && call.includes(" down ")).length;
    await assert.rejects(manager.releaseRunPreview(runId, [...expected, "missing"]), (error: Error) => {
      assert.match(error.message, /无法确认.*missing/);
      assert.match(error.message, /remote-ok.*未确认本地 Preview 进程退出/);
      assert.match(error.message, /remote-retry.*remote release failed/);
      return true;
    });
    assert.equal(downCount("remote-ok"), 1);
    assert.equal(downCount("remote-retry"), 1);
    timeoutLocal = false;
    failRelease = false;
    await manager.releaseRunPreview(runId, expected);
    assert.equal(downCount("remote-ok"), 1);
    assert.equal(downCount("remote-retry"), 2);
    localStop.mock.restore();

    const unavailable = await manager.syncHybridPreview({
      runId: "run-lib",
      cwd: libDir,
      settings: localSettings,
    });
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.source, "local-host");
    assert.equal(unavailable.url, null);
    assert.equal(unavailable.note, "本项目未配置预览服务，已使用本地构建与测试证据");

    const localReady = await manager.syncHybridPreview({
      runId: "run-web",
      cwd: webDir,
      settings: localSettings,
    });
    assert.equal(localReady.status, "ready");
    assert.equal(localReady.source, "local-host");
    assert.ok(localReady.url?.startsWith("http://127.0.0.1:"));
    const resp = await fetch(localReady.url!);
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), "factory-local-preview-ok");

    await manager.releaseRunPreview("run-web");
    await assert.rejects(() => fetch(localReady.url!));

    const localFailed = await manager.syncHybridPreview({
      runId: "run-broken",
      cwd: brokenWebDir,
      settings: localSettings,
    });
    assert.equal(localFailed.status, "failed");
    assert.equal(localFailed.source, "local-host");
    assert.equal(localFailed.url, null);
    assert.ok(localFailed.note?.includes("失败"));

    failRemoteSsh = true;
    const remoteFailed = await manager.syncHybridPreview({
      runId: "run-remote-fail",
      cwd: remoteDir,
      settings: remoteEnabledSettings,
    });
    assert.equal(remoteFailed.status, "failed");
    assert.equal(remoteFailed.source, "remote-docker");
    assert.equal(remoteFailed.url, null);
    assert.ok(remoteFailed.note?.includes("ssh unreachable"));
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("collectWorktreeDiff gathers tracked, committed, renamed, binary, untracked changes and bounds large patches", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-diff-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  const baseSha = await initGitRepo(repo);

  await execFileAsync("git", ["checkout", "-b", "feat/demo-diff"], { cwd: repo });
  await writeFile(join(repo, "README.md"), "# demo\nline 2 updated\nline 3 added\n", "utf8");
  await execFileAsync("git", ["rm", "delete-me.txt"], { cwd: repo });
  await execFileAsync("git", ["mv", "rename-me.txt", "renamed.txt"], { cwd: repo });
  await writeFile(join(repo, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  await execFileAsync("git", ["add", "."], { cwd: repo });
  await execFileAsync("git", ["commit", "-m", "feat: branch changes"], { cwd: repo });

  await writeFile(join(repo, "untracked.ts"), "export const hello = '世界';\nexport const n = 42;\n", "utf8");

  try {
    const diff = await collectWorktreeDiff({ cwd: repo, baseSha });
    assert.equal(diff.branch, "feat/demo-diff");
    assert.equal(diff.baseSha, baseSha);
    assert.equal(diff.truncated, false);
    assert.ok(diff.stat.includes("README.md"));
    assert.ok(diff.stat.includes("untracked.ts"));

    const byPath = new Map(diff.files.map(f => [f.path, f]));
    assert.equal(byPath.get("README.md")?.status, "M");
    assert.equal(byPath.get("README.md")?.insertions, 2);
    assert.equal(byPath.get("README.md")?.deletions, 1);
    assert.equal(byPath.get("delete-me.txt")?.status, "D");
    assert.equal(byPath.get("renamed.txt")?.status, "R");
    assert.equal(byPath.get("binary.bin")?.insertions, 0);
    assert.equal(byPath.get("binary.bin")?.deletions, 0);
    assert.equal(byPath.get("untracked.ts")?.status, "??");
    assert.equal(byPath.get("untracked.ts")?.insertions, 2);
    assert.ok(diff.patch.includes("+line 3 added"));
    assert.ok(diff.patch.includes("+export const hello = '世界';"));

    const hugeLine = "中文测试内容-".repeat(20) + "\n";
    await writeFile(join(repo, "README.md"), hugeLine.repeat(400), "utf8");
    const bounded = await collectWorktreeDiff({ cwd: repo, baseSha, maxPatchBytes: 2048 });
    assert.equal(bounded.truncated, true);
    assert.ok(Buffer.byteLength(bounded.patch, "utf8") <= 2048);
    assert.ok(!bounded.patch.includes("\ufffd"), "UTF-8 truncation must not split multi-byte characters");

    const fallback = await collectWorktreeDiff({ cwd: repo, baseSha: "deadbeef0000" });
    assert.equal(fallback.baseSha, null);
    assert.equal(fallback.branch, "feat/demo-diff");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("collectWorktreeDiff handles clean/unborn repos and fails closed when git queries fail", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-diff-failclosed-"));
  const repo = join(root, "repo");
  const unborn = join(root, "unborn");
  const nonGit = join(root, "not-a-git-repo");
  await Promise.all([mkdir(repo), mkdir(unborn), mkdir(nonGit)]);

  try {
    const baseSha = await initGitRepo(repo);
    const clean = await collectWorktreeDiff({ cwd: repo, baseSha });
    assert.deepEqual(clean.files, []);
    assert.equal(clean.patch, "");
    assert.equal(clean.truncated, false);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: unborn });
    const unbornClean = await collectWorktreeDiff({ cwd: unborn });
    assert.deepEqual(unbornClean.files, []);
    assert.equal(unbornClean.patch, "");

    // Non-git directory and missing directory must throw instead of returning empty diff
    await assert.rejects(() => collectWorktreeDiff({ cwd: nonGit }), /git /);
    await assert.rejects(() => collectWorktreeDiff({ cwd: join(root, "missing-dir") }), /git /);

    // strictBaseSha throws on unresolvable or malformed baseSha even when worktree is clean with new commits
    await writeFile(join(repo, "committed.txt"), "new committed change\n", "utf8");
    await execFileAsync("git", ["add", "committed.txt"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "feat: committed file"], { cwd: repo });
    const nonStrictFallback = await collectWorktreeDiff({ cwd: repo, baseSha: "deadbeef0000" });
    assert.equal(nonStrictFallback.baseSha, null);
    assert.deepEqual(nonStrictFallback.files, []);
    await assert.rejects(
      () => collectWorktreeDiff({ cwd: repo, baseSha: "deadbeef0000", strictBaseSha: true }),
      /无法解析指定基线提交 deadbeef0000/,
    );
    await assert.rejects(
      () => collectWorktreeDiff({ cwd: repo, baseSha: "--bad-ref", strictBaseSha: true }),
      /无法解析指定基线提交 --bad-ref/,
    );
    const strictValid = await collectWorktreeDiff({ cwd: repo, baseSha, strictBaseSha: true });
    assert.equal(strictValid.baseSha, baseSha);
    assert.equal(strictValid.files.some((item) => item.path === "committed.txt"), true);
    const strictNoBase = await collectWorktreeDiff({ cwd: repo, baseSha: null, strictBaseSha: true });
    assert.equal(strictNoBase.baseSha, null);
    assert.deepEqual(strictNoBase.files, []);

    // Triggering maxBuffer limit on diff/status queries must fail closed
    await writeFile(join(repo, "README.md"), "# demo\nline 2 updated for overflow test\n", "utf8");
    await assert.rejects(
      () => collectWorktreeDiff({ cwd: repo, baseSha, maxBufferBytes: 12 }),
      /git diff|git status|maxBuffer/i,
    );

    // Corrupted git index must fail closed
    await writeFile(join(repo, ".git", "index"), "corrupt-index-bytes", "utf8");
    await assert.rejects(() => collectWorktreeDiff({ cwd: repo, baseSha }), /git /);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("collectWorktreeFingerprint detects content, staged, binary, rename, symlink, untracked, commit, and fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-fp-"));
  const repo = join(root, "repo");
  const unborn = join(root, "unborn");
  const nonGit = join(root, "not-a-git-repo");
  await Promise.all([mkdir(repo), mkdir(unborn), mkdir(nonGit)]);

  const manager = new HostChecksManager();
  try {
    await initGitRepo(repo);
    const initial = await manager.collectWorktreeFingerprint({ cwd: repo });
    assert.match(initial, /^[a-f0-9]{64}$/);
    assert.equal(await collectWorktreeFingerprint({ cwd: repo }), initial, "fingerprint must be deterministic");

    // Same-line-count, same-byte-length in-place edit changes fingerprint; reverting restores exact fingerprint
    await writeFile(join(repo, "README.md"), "# demo\nline X\n", "utf8");
    const sameLineEdit = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(sameLineEdit, initial);
    await writeFile(join(repo, "README.md"), "# demo\nline 2\n", "utf8");
    assert.equal(await collectWorktreeFingerprint({ cwd: repo }), initial);

    // Staged-only change (working tree restored to HEAD while index holds modification) changes fingerprint
    await writeFile(join(repo, "README.md"), "# demo\nline S\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repo });
    const stagedAndWorktree = await collectWorktreeFingerprint({ cwd: repo });
    await writeFile(join(repo, "README.md"), "# demo\nline 2\n", "utf8");
    const stagedOnly = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(stagedOnly, initial);
    assert.notEqual(stagedOnly, stagedAndWorktree);
    await execFileAsync("git", ["reset", "HEAD", "--", "README.md"], { cwd: repo });
    assert.equal(await collectWorktreeFingerprint({ cwd: repo }), initial);

    // Binary file same-size edit changes fingerprint
    await writeFile(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await execFileAsync("git", ["add", "blob.bin"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "chore: add binary"], { cwd: repo });
    const afterCommit = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(afterCommit, initial);
    await writeFile(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x04]));
    const binaryMutated = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(binaryMutated, afterCommit);

    // Untracked file creation and in-place content change
    await writeFile(join(repo, "extra.txt"), "aaa\n", "utf8");
    const withUntrackedA = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(withUntrackedA, binaryMutated);
    await writeFile(join(repo, "extra.txt"), "bbb\n", "utf8");
    const withUntrackedB = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(withUntrackedB, withUntrackedA);

    // Rename changes fingerprint
    await execFileAsync("git", ["mv", "rename-me.txt", "moved.txt"], { cwd: repo });
    const afterRename = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(afterRename, withUntrackedB);

    // Symlink target change changes fingerprint
    await symlink("README.md", join(repo, "link.txt"));
    const withLinkA = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(withLinkA, afterRename);
    await unlink(join(repo, "link.txt"));
    await symlink("moved.txt", join(repo, "link.txt"));
    const withLinkB = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(withLinkB, withLinkA);

    // Working-tree deletion changes fingerprint
    await unlink(join(repo, "delete-me.txt"));
    const afterDelete = await collectWorktreeFingerprint({ cwd: repo });
    assert.notEqual(afterDelete, withLinkB);

    // Unborn repo works and detects staged/untracked changes
    await execFileAsync("git", ["init", "-b", "main"], { cwd: unborn });
    const unbornEmpty = await collectWorktreeFingerprint({ cwd: unborn });
    assert.match(unbornEmpty, /^[a-f0-9]{64}$/);
    await writeFile(join(unborn, "first.txt"), "hello\n", "utf8");
    const unbornUntracked = await collectWorktreeFingerprint({ cwd: unborn });
    assert.notEqual(unbornUntracked, unbornEmpty);
    await execFileAsync("git", ["add", "first.txt"], { cwd: unborn });
    const unbornStaged = await collectWorktreeFingerprint({ cwd: unborn });
    assert.notEqual(unbornStaged, unbornUntracked);

    // Fails closed on non-git dir, missing dir, maxBuffer overflow, and corrupt git index
    await assert.rejects(() => collectWorktreeFingerprint({ cwd: nonGit }), /git /);
    await assert.rejects(() => collectWorktreeFingerprint({ cwd: join(root, "does-not-exist") }), /git /);
    await assert.rejects(() => collectWorktreeFingerprint({ cwd: repo, maxBufferBytes: 8 }), /git /);
    await writeFile(join(repo, ".git", "index"), "corrupt-index-bytes", "utf8");
    await assert.rejects(() => collectWorktreeFingerprint({ cwd: repo }), /git /);
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("probeDockerEnvironment checks local and SSH Docker environments safely without mutating state", async () => {
  const execCalls: string[] = [];
  const manager = new HostChecksManager({
    now: () => "2026-12-17T04:00:00.000Z",
    execFile: async (file, args) => {
      execCalls.push(`${file} ${args.join(" ")}`);
      if (file === "docker" && args[0] === "version") {
        return { stdout: "27.3.1\n", stderr: "" };
      }
      if (file === "docker" && args[0] === "compose") {
        return { stdout: "2.29.7\n", stderr: "" };
      }
      if (file === "ssh") {
        if (args.includes("unreachable-vm")) {
          throw new Error("ssh: connect to host unreachable-vm: Connection refused");
        }
        return { stdout: "27.4.0\n2.30.1\n", stderr: "" };
      }
      throw new Error(`unexpected binary: ${file}`);
    },
  });

  try {
    const localOk = await manager.probeDockerEnvironment({
      id: "local-1",
      name: "本机 Docker",
      role: "preview",
      mode: "local",
      sshHost: "",
      baseDir: "/var/tmp/paseo-factory-runs",
      previewDomain: "",
      composeFile: "",
      networkName: "",
      notes: "",
      ttlMinutes: 120,
    });
    assert.equal(localOk.ok, true);
    assert.equal(localOk.dockerVersion, "27.3.1");
    assert.equal(localOk.composeVersion, "2.29.7");
    assert.match(localOk.message, /连通成功/);

    const sshOk = await manager.probeDockerEnvironment({
      id: "ssh-1",
      name: "zy-staging-vm",
      role: "staging",
      mode: "ssh",
      sshHost: "uc-dev",
      baseDir: "/srv/zy-staging",
      previewDomain: "",
      composeFile: "compose.yaml",
      networkName: "nginx-proxy-manager",
      notes: "",
      ttlMinutes: 120,
    });
    assert.equal(sshOk.ok, true);
    assert.equal(sshOk.dockerVersion, "27.4.0");
    assert.equal(sshOk.composeVersion, "2.30.1");
    assert.ok(execCalls.some((cmd) => cmd.startsWith("ssh -o BatchMode=yes")));

    const badHost = await manager.probeDockerEnvironment({
      id: "ssh-bad",
      name: "Bad",
      role: "preview",
      mode: "ssh",
      sshHost: "-oProxyCommand=evil",
      baseDir: "/var/tmp/paseo-factory-runs",
      previewDomain: "",
      composeFile: "",
      networkName: "",
      notes: "",
      ttlMinutes: 120,
    });
    assert.equal(badHost.ok, false);
    assert.match(badHost.message, /格式无效/);

    const sshFail = await manager.probeDockerEnvironment({
      id: "ssh-fail",
      name: "Down VM",
      role: "staging",
      mode: "ssh",
      sshHost: "unreachable-vm",
      baseDir: "/var/tmp/paseo-factory-runs",
      previewDomain: "",
      composeFile: "",
      networkName: "",
      notes: "",
      ttlMinutes: 120,
    });
    assert.equal(sshFail.ok, false);
    assert.match(sshFail.message, /Connection refused/);
  } finally {
    await manager.close();
  }
});

test("HostChecksManager forwards networkName to compose override and probes wildcard DNS and external network", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-network-"));
  const repoDir = join(root, "repo");
  const reportsRoot = join(root, "reports");
  await mkdir(repoDir);
  await initGitRepo(repoDir);
  await writeFile(join(repoDir, "compose.yaml"), "services:\n  web:\n    image: node:22-alpine\n", "utf8");
  await writeFile(
    join(repoDir, ".paseo-factory.json"),
    JSON.stringify({
      version: 1,
      target: "remote-docker",
      preview: {
        mode: "compose",
        composeFile: "compose.yaml",
        service: "web",
        port: 5173,
        readyTimeoutSec: 60,
      },
    }),
    "utf8",
  );

  let capturedOverride = "";
  let missingNetwork = false;
  let dnsIps: string[] = ["203.0.113.10"];

  const manager = new HostChecksManager({
    reportsRoot,
    now: () => "2026-12-17T08:30:00.000Z",
    lookup: async () => dnsIps,
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") {
        return execFileAsync(file, [...args], { cwd: options?.cwd });
      }
      if (file === "ssh" && args[0] === "-G") {
        return { stdout: "hostname 203.0.113.10\n", stderr: "" };
      }
      if (file === "ssh" && args.some((arg) => arg.includes("compose.paseo.override.yml") && arg.includes("cat >"))) {
        capturedOverride = options?.input?.toString("utf8") ?? "";
        return { stdout: "", stderr: "" };
      }
      if (file === "ssh" && args.some((arg) => arg.includes("docker network inspect"))) {
        if (missingNetwork) {
          throw new Error("Error: No such network");
        }
        return { stdout: "", stderr: "" };
      }
      return { stdout: "28.0.1\n2.34.0\n", stderr: "" };
    },
  });

  const envConfig = {
    id: "preview-1",
    name: "preview-host",
    role: "preview" as const,
    mode: "ssh" as const,
    sshHost: "preview-host",
    baseDir: "/var/tmp/paseo-factory-runs",
    previewDomain: "preview.example.local",
    composeFile: "compose.yaml",
    networkName: "paseo-preview-shared",
    notes: "",
    ttlMinutes: 120,
  };

  try {
    const synced = await manager.syncHybridPreview({
      runId: "run-net-1",
      cwd: repoDir,
      settings: FactorySettingsSchema.parse({ dockerEnvironments: [envConfig] }),
    });
    assert.equal(synced.status, "ready");
    assert.equal(synced.url, "http://run-net-1.preview.example.local");
    assert.match(capturedOverride, /traefik\.docker\.network=paseo-preview-shared/);
    assert.match(capturedOverride, /networks:\n  paseo-preview-shared:\n    external: true/);

    const okProbe = await manager.probeDockerEnvironment(envConfig);
    assert.equal(okProbe.ok, true);
    assert.deepEqual(okProbe.warnings, []);
    assert.match(okProbe.message, /DNS \*\.preview\.example\.local → 203\.0\.113\.10/);
    assert.match(okProbe.message, /网络 paseo-preview-shared/);

    dnsIps = ["198.18.0.77"];
    missingNetwork = true;
    const warnProbe = await manager.probeDockerEnvironment(envConfig);
    assert.equal(warnProbe.ok, true);
    assert.equal(warnProbe.warnings.length, 2);
    assert.ok(warnProbe.warnings.some((item) => item.includes("docker network create paseo-preview-shared")));
    assert.ok(warnProbe.warnings.some((item) => item.includes("Fake-IP") && item.includes("198.18.0.0/15")));
    assert.match(warnProbe.message, /告警/);

    dnsIps = ["203.0.113.88"];
    missingNetwork = false;
    const mismatchProbe = await manager.probeDockerEnvironment(envConfig);
    assert.equal(mismatchProbe.ok, true);
    assert.equal(mismatchProbe.warnings.length, 1);
    assert.match(mismatchProbe.warnings[0]!, /不匹配/);
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("buildSyncTarArgs prepends macOS metadata-stripping flags only on darwin", () => {
  assert.deepEqual(
    buildSyncTarArgs("/tmp/bundle.tar.gz", "/tmp/files.lst", "darwin"),
    ["--no-xattrs", "--no-mac-metadata", "-czf", "/tmp/bundle.tar.gz", "--null", "-T", "/tmp/files.lst"],
  );
  assert.deepEqual(
    buildSyncTarArgs("/tmp/bundle.tar.gz", "/tmp/files.lst", "linux"),
    ["-czf", "/tmp/bundle.tar.gz", "--null", "-T", "/tmp/files.lst"],
  );
});

test("syncHybridPreview omits LIBARCHIVE.xattr headers from remote sync tarballs on macOS", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-tar-xattr-"));
  const reportsRoot = join(root, "reports");
  const repoDir = join(root, "repo");
  await mkdir(repoDir, { recursive: true });

  await initGitRepo(repoDir);
  const composePath = join(repoDir, "compose.yaml");
  await writeFile(composePath, "services:\n  web:\n    image: node:22-alpine\n", "utf8");
  await writeFile(
    join(repoDir, ".paseo-factory.json"),
    JSON.stringify({
      version: 1,
      target: "remote-docker",
      preview: { mode: "compose", composeFile: "compose.yaml", service: "web", port: 3000 },
    }),
    "utf8",
  );
  if (process.platform === "darwin") {
    await execFileAsync("xattr", ["-w", "user.paseo.test", "xattr-value", composePath]);
  }

  let capturedTarArgs: string[] = [];
  let uploadedArchive: Buffer | null = null;
  const manager = new HostChecksManager({
    reportsRoot,
    now: () => "2026-12-17T08:40:00.000Z",
    execFile: async (file, args, options) => {
      if (file === "tar") {
        capturedTarArgs = [...args];
        return execFileAsync(file, [...args], {
          cwd: options?.cwd,
          env: { ...process.env, ...options?.env },
        });
      }
      if (file === "git") {
        return execFileAsync(file, [...args], { cwd: options?.cwd });
      }
      if (file === "ssh" && args.some((arg) => arg.includes("tar -xzf -")) && options?.input) {
        uploadedArchive = Buffer.isBuffer(options.input) ? options.input : Buffer.from(options.input);
        return { stdout: "", stderr: "" };
      }
      if (file === "ssh" && args[0] === "-G") {
        return { stdout: "hostname 203.0.113.10\n", stderr: "" };
      }
      if (file === "ssh" && args.some((arg) => arg.includes(" port "))) {
        return { stdout: "0.0.0.0:32777\n", stderr: "" };
      }
      return { stdout: "ok\n", stderr: "" };
    },
  });

  try {
    const synced = await manager.syncHybridPreview({
      runId: "run-xattr-1",
      cwd: repoDir,
      settings: FactorySettingsSchema.parse({
        dockerEnvironments: [
          {
            id: "preview-vm",
            name: "Preview VM",
            role: "preview",
            mode: "ssh",
            sshHost: "preview-vm",
          },
        ],
      }),
    });
    assert.equal(synced.status, "ready");
    if (process.platform === "darwin") {
      assert.deepEqual(capturedTarArgs.slice(0, 2), ["--no-xattrs", "--no-mac-metadata"]);
    } else {
      assert.ok(!capturedTarArgs.includes("--no-mac-metadata"));
    }
    assert.ok(uploadedArchive, "expected remote sync to stream a tar.gz bundle");
    const rawTar = gunzipSync(uploadedArchive).toString("latin1");
    assert.ok(rawTar.includes("compose.yaml"));
    assert.ok(!rawTar.includes("LIBARCHIVE.xattr"), "tarball must not contain LIBARCHIVE.xattr extended headers");
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("verify-preview.sh pack_repo adds macOS tar flags only on Darwin in both git and non-git modes", async () => {
  const scriptPath = fileURLToPath(
    new URL("../../skills/paseo-preview-onboarding/scripts/verify-preview.sh", import.meta.url),
  );
  await execFileAsync("/bin/sh", ["-n", scriptPath]);

  const scriptText = await readFile(scriptPath, "utf8");
  const match = scriptText.match(/^pack_repo\(\) \{[\s\S]*?^\}/m);
  assert.ok(match, "expected pack_repo() definition in verify-preview.sh");
  const packRepoFn = match[0];

  const root = await mkdtemp(join(tmpdir(), "paseo-factory-verify-preview-tar-"));
  const gitRepoDir = join(root, "git-repo");
  const plainDir = join(root, "plain-dir");
  const workTmp = join(root, "tmp");
  const stubBin = join(root, "stub-bin");
  await mkdir(gitRepoDir, { recursive: true });
  await mkdir(plainDir, { recursive: true });
  await mkdir(workTmp, { recursive: true });
  await mkdir(stubBin, { recursive: true });

  await initGitRepo(gitRepoDir);
  await writeFile(join(gitRepoDir, "app.txt"), "git-file\n", "utf8");
  await writeFile(join(plainDir, "app.txt"), "plain-file\n", "utf8");

  const logFile = join(root, "tar-args.log");
  const unameStub = join(stubBin, "uname");
  const tarStub = join(stubBin, "tar");
  await writeFile(unameStub, "#!/usr/bin/env sh\nprintf '%s\\n' \"$FAKE_UNAME\"\n", "utf8");
  await writeFile(tarStub, "#!/usr/bin/env sh\nprintf '%s\\n' \"$*\" > \"$TAR_LOG\"\n", "utf8");
  await chmod(unameStub, 0o755);
  await chmod(tarStub, 0o755);

  const runPack = async (repoDir: string, fakeUname: string): Promise<string> => {
    const bundlePath = join(workTmp, "stub.tar.gz");
    await execFileAsync(
      "/bin/sh",
      ["-eu", "-c", `${packRepoFn}\npack_repo`],
      {
        env: {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
          FAKE_UNAME: fakeUname,
          TAR_LOG: logFile,
          REPO_DIR: repoDir,
          TMP_DIR: workTmp,
          BUNDLE_PATH: bundlePath,
        },
      },
    );
    return (await readFile(logFile, "utf8")).trim();
  };

  try {
    const darwinGitArgs = await runPack(gitRepoDir, "Darwin");
    assert.match(darwinGitArgs, /^--no-xattrs --no-mac-metadata -C /);
    const darwinPlainArgs = await runPack(plainDir, "Darwin");
    assert.match(darwinPlainArgs, /^--no-xattrs --no-mac-metadata -C /);

    const linuxGitArgs = await runPack(gitRepoDir, "Linux");
    assert.ok(!linuxGitArgs.includes("--no-xattrs"));
    assert.ok(!linuxGitArgs.includes("--no-mac-metadata"));
    assert.match(linuxGitArgs, /^-C /);

    const linuxPlainArgs = await runPack(plainDir, "Linux");
    assert.ok(!linuxPlainArgs.includes("--no-xattrs"));
    assert.ok(!linuxPlainArgs.includes("--no-mac-metadata"));
    assert.match(linuxPlainArgs, /^-C /);

    if (process.platform === "darwin") {
      await execFileAsync("xattr", ["-w", "user.paseo.test", "xattr-value", join(gitRepoDir, "app.txt")]);
      await execFileAsync("xattr", ["-w", "user.paseo.test", "xattr-value", join(plainDir, "app.txt")]);

      for (const [label, repoDir] of [["git", gitRepoDir], ["plain", plainDir]] as const) {
        const realBundle = join(workTmp, `${label}-real.tar.gz`);
        await execFileAsync(
          "/bin/sh",
          ["-eu", "-c", `${packRepoFn}\npack_repo`],
          {
            env: {
              ...process.env,
              REPO_DIR: repoDir,
              TMP_DIR: workTmp,
              BUNDLE_PATH: realBundle,
            },
          },
        );
        const rawTar = gunzipSync(await readFile(realBundle)).toString("latin1");
        assert.ok(rawTar.includes("app.txt"), `${label} tarball should include app.txt`);
        assert.ok(
          !rawTar.includes("LIBARCHIVE.xattr"),
          `${label} tarball from verify-preview.sh must not contain LIBARCHIVE.xattr headers`,
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HostChecksManager wires default fetch in production and waits through transient Traefik 404 until ready", async () => {
  const prodFetch = resolveRemotePreviewFetch({});
  assert.equal(typeof prodFetch, "function", "production HostChecksManager must supply default fetch for reachability polling");
  assert.equal(resolveRemotePreviewFetch({ fetch: null }), undefined, "explicit null fetch disables remote polling");
  assert.equal(
    resolveRemotePreviewFetch({ execFile: async () => ({ stdout: "", stderr: "" }) }),
    undefined,
    "mock execFile without fetch skips real network polling in unit tests",
  );

  const root = await mkdtemp(join(tmpdir(), "paseo-factory-traefik-wait-"));
  const repoDir = join(root, "repo");
  const reportsRoot = join(root, "reports");
  await mkdir(repoDir, { recursive: true });
  await initGitRepo(repoDir);
  await writeFile(join(repoDir, "compose.yaml"), "services:\n  web:\n    image: alpine\n", "utf8");
  await writeFile(
    join(repoDir, ".paseo-factory.json"),
    JSON.stringify({
      version: 1,
      target: "remote-docker",
      preview: {
        mode: "compose",
        composeFile: "compose.yaml",
        service: "web",
        port: 3000,
        healthPath: "/health",
        readyTimeoutSec: 15,
      },
    }),
    "utf8",
  );

  const fetchedUrls: string[] = [];
  let attempts = 0;
  const manager = new HostChecksManager({
    reportsRoot,
    now: () => "2026-12-17T09:50:00.000Z",
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") {
        return execFileAsync(file, [...args], { cwd: options?.cwd });
      }
      return { stdout: "", stderr: "" };
    },
    fetch: async (url) => {
      fetchedUrls.push(url);
      attempts += 1;
      if (attempts < 3) {
        return { ok: false, status: 404, text: async () => "404 page not found\n" };
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });

  try {
    const synced = await manager.syncHybridPreview({
      runId: "run-traefik-wait",
      leaseKey: "p-traefik-fe",
      cwd: repoDir,
      settings: FactorySettingsSchema.parse({
        dockerEnvironments: [
          {
            id: "pve-preview",
            name: "pve-preview",
            role: "preview",
            mode: "ssh",
            sshHost: "pve-preview",
            previewDomain: "preview.lan",
            networkName: "paseo-preview-shared",
          },
        ],
      }),
    });
    assert.equal(synced.status, "ready");
    assert.equal(synced.url, "http://p-traefik-fe.preview.lan");
    assert.equal(attempts, 3, "should retry through transient Traefik 404 responses until HTTP 200");
    assert.deepEqual(fetchedUrls, [
      "http://p-traefik-fe.preview.lan/health",
      "http://p-traefik-fe.preview.lan/health",
      "http://p-traefik-fe.preview.lan/health",
    ]);
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

function createFakeReportServerFactory(options?: {
  deferListen?: boolean;
  deferClose?: boolean;
  basePort?: number;
}) {
  let nextPort = options?.basePort ?? 41000;
  let createCalls = 0;
  let listenCalls = 0;
  let closeCalls = 0;
  let activeListeners = 0;
  const pendingListens: Array<() => void> = [];
  const pendingCloses: Array<() => void> = [];

  const createServer = (): LocalReportServerInstance => {
    createCalls += 1;
    const assignedPort = nextPort++;
    let listening = false;
    let closed = false;

    const instance: LocalReportServerInstance = {
      once() {
        return instance as unknown as ReturnType<LocalReportServerInstance["once"]>;
      },
      listen(...args: unknown[]) {
        listenCalls += 1;
        const cb = typeof args[args.length - 1] === "function" ? (args[args.length - 1] as () => void) : undefined;
        const complete = () => {
          listening = true;
          activeListeners += 1;
          cb?.();
        };
        if (options?.deferListen) {
          pendingListens.push(complete);
        } else {
          queueMicrotask(complete);
        }
        return instance as unknown as ReturnType<LocalReportServerInstance["listen"]>;
      },
      unref() {
        return instance as unknown as ReturnType<LocalReportServerInstance["unref"]>;
      },
      address() {
        return listening ? { address: "127.0.0.1", family: "IPv4", port: assignedPort } : null;
      },
      close(cb?: (err?: Error) => void) {
        closeCalls += 1;
        const complete = () => {
          if (listening && !closed) {
            closed = true;
            listening = false;
            activeListeners -= 1;
          }
          cb?.();
        };
        if (options?.deferClose) {
          pendingCloses.push(complete);
        } else {
          queueMicrotask(complete);
        }
        return instance as unknown as ReturnType<LocalReportServerInstance["close"]>;
      },
    };
    return instance;
  };

  return {
    createServer,
    get stats() {
      return {
        createCalls,
        listenCalls,
        closeCalls,
        activeListeners,
        pendingListenCount: pendingListens.length,
        pendingCloseCount: pendingCloses.length,
      };
    },
    releaseNextListen() {
      const fn = pendingListens.shift();
      assert.ok(fn, "expected a pending deferred listen");
      fn();
    },
    releaseNextClose() {
      const fn = pendingCloses.shift();
      assert.ok(fn, "expected a pending deferred close");
      fn();
    },
  };
}

test("offline regression: aborted runHostCheck skips report writes and preserves non-abort report flow without listening", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-abort-offline-"));
  const workDir = join(root, "work");
  const reportsRoot = join(root, "reports");
  await mkdir(workDir, { recursive: true });

  await writeFile(
    join(workDir, "pass.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("ok", () => assert.equal(1 + 1, 2));',
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(workDir, "slow.test.mjs"),
    [
      'import test from "node:test";',
      'test("slow", async () => {',
      '  await new Promise((resolve) => setTimeout(resolve, 15000));',
      '});',
    ].join("\n"),
    "utf8",
  );

  const spyCalls: Array<{ runId: string; filename: string }> = [];
  const spyReports = {
    async writeTextReport(runId: string, filename: string): Promise<string | null> {
      spyCalls.push({ runId, filename });
      return `http://127.0.0.1:49999/reports/${runId}/${filename}`;
    },
  };

  const fake = createFakeReportServerFactory({ basePort: 42100 });
  const manager = new HostChecksManager({
    reportsRoot,
    now: () => "2026-12-17T10:00:00.000Z",
    createReportServer: fake.createServer,
  });

  try {
    // 1. Pre-aborted direct runHostCheck must not invoke writeTextReport
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedRes = await runHostCheck({
      runId: "run-pre-abort",
      cwd: workDir,
      command: "node --test pass.test.mjs",
      signal: preAborted.signal,
      reports: spyReports,
      now: () => "2026-12-17T10:00:00.000Z",
    });
    assert.equal(preAbortedRes.exitCode, 130);
    assert.ok(preAbortedRes.summary.includes("取消"));
    assert.equal(preAbortedRes.logUrl, null);
    assert.equal(spyCalls.length, 0);

    // 2. Non-abort HostChecksManager flow still starts mock report server, writes report file, and reuses listener
    const okRes = await manager.runHostCheck({
      runId: "run-ok",
      cwd: workDir,
      command: "node --test pass.test.mjs",
    });
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.passed, 1);
    assert.equal(okRes.failed, 0);
    assert.match(okRes.logUrl ?? "", /^http:\/\/127\.0\.0\.1:42100\/reports\/run-ok\/chk_[a-f0-9-]+\.txt$/);
    assert.equal(fake.stats.listenCalls, 1);
    assert.equal(fake.stats.activeListeners, 1);
    const writtenFiles = await readdir(join(reportsRoot, "run-ok"));
    assert.equal(writtenFiles.length, 1);
    const reportBody = await readFile(join(reportsRoot, "run-ok", writtenFiles[0]!), "utf8");
    assert.ok(reportBody.includes("$ node --test pass.test.mjs"));
    assert.ok(reportBody.includes("exitCode=0"));

    // Second non-abort check reuses existing listener
    const okRes2 = await manager.runHostCheck({
      runId: "run-ok",
      cwd: workDir,
      command: "node --test pass.test.mjs",
    });
    assert.equal(okRes2.exitCode, 0);
    assert.equal(fake.stats.listenCalls, 1);

    // 3. Abort in-flight check AND close manager concurrently: must not write report or reopen listener
    const abortController = new AbortController();
    const inFlight = manager.runHostCheck({
      runId: "run-aborted",
      cwd: workDir,
      command: "node --test slow.test.mjs",
      timeoutMs: 10_000,
      signal: abortController.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 120));
    abortController.abort();
    await manager.close();
    const abortedRes = await inFlight;
    assert.equal(abortedRes.exitCode, 130);
    assert.ok(abortedRes.summary.includes("取消"));
    assert.equal(abortedRes.logUrl, null);
    assert.equal(fake.stats.listenCalls, 1);
    assert.equal(fake.stats.closeCalls, 1);
    assert.equal(fake.stats.activeListeners, 0);
    await assert.rejects(() => access(join(reportsRoot, "run-aborted")));

    // 4. Non-abort check AFTER manager.close() must complete without restarting report server or writing files
    const postCloseRes = await manager.runHostCheck({
      runId: "run-after-close",
      cwd: workDir,
      command: "node --test pass.test.mjs",
    });
    assert.equal(postCloseRes.exitCode, 0);
    assert.equal(postCloseRes.passed, 1);
    assert.equal(postCloseRes.logUrl, null);
    assert.equal(fake.stats.listenCalls, 1);
    assert.equal(fake.stats.activeListeners, 0);
    await assert.rejects(() => access(join(reportsRoot, "run-after-close")));
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("offline regression: LocalReportServer never restarts after close and handles concurrent close safely", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-factory-report-close-"));

  try {
    // 1. Closing before ever starting prevents any future start or file write
    const preCloseFake = createFakeReportServerFactory({ basePort: 43100 });
    const preCloseRoot = join(root, "pre-close");
    const preCloseServer = new LocalReportServer(preCloseRoot, {
      createServer: preCloseFake.createServer,
    });
    await preCloseServer.close();
    assert.equal(preCloseServer.isClosed, true);
    assert.equal(await preCloseServer.ensureStarted(), null);
    assert.equal(await preCloseServer.writeTextReport("run-1", "a.txt", "hello"), null);
    assert.equal(preCloseFake.stats.createCalls, 0);
    assert.equal(preCloseFake.stats.listenCalls, 0);
    assert.equal(preCloseFake.stats.activeListeners, 0);
    await assert.rejects(() => access(join(preCloseRoot, "run-1")));

    // 2. Concurrent close() while ensureStarted() is awaiting mkdir skips createServer/listen entirely
    const mkdirRaceFake = createFakeReportServerFactory({ basePort: 43200 });
    const mkdirRaceServer = new LocalReportServer(join(root, "mkdir-race"), {
      createServer: mkdirRaceFake.createServer,
    });
    const [mkdirStartRes] = await Promise.all([
      mkdirRaceServer.ensureStarted(),
      mkdirRaceServer.close(),
    ]);
    assert.equal(mkdirStartRes, null);
    assert.equal(mkdirRaceFake.stats.createCalls, 0);
    assert.equal(mkdirRaceFake.stats.listenCalls, 0);
    assert.equal(mkdirRaceFake.stats.activeListeners, 0);

    // 3. Concurrent close() while server.listen() is in-flight waits for bind, closes bound server, and never restarts
    const listenRaceFake = createFakeReportServerFactory({ deferListen: true, basePort: 43300 });
    const listenRaceRoot = join(root, "listen-race");
    const listenRaceServer = new LocalReportServer(listenRaceRoot, {
      createServer: listenRaceFake.createServer,
    });
    const writePromise = listenRaceServer.writeTextReport("run-race", "check.txt", "output");
    for (let i = 0; i < 50 && listenRaceFake.stats.pendingListenCount === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(listenRaceFake.stats.pendingListenCount, 1);

    let close1Done = false;
    let close2Done = false;
    const close1 = listenRaceServer.close().then(() => { close1Done = true; });
    const close2 = listenRaceServer.close().then(() => { close2Done = true; });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(close1Done, false, "close() must wait for in-flight startup to settle");
    assert.equal(close2Done, false, "concurrent close() must await the same close promise");

    listenRaceFake.releaseNextListen();
    const [writeResult] = await Promise.all([writePromise, close1, close2]);
    assert.equal(writeResult, null);
    assert.equal(close1Done, true);
    assert.equal(close2Done, true);
    assert.equal(listenRaceFake.stats.listenCalls, 1);
    assert.equal(listenRaceFake.stats.closeCalls, 1);
    assert.equal(listenRaceFake.stats.activeListeners, 0);
    await assert.rejects(() => access(join(listenRaceRoot, "run-race")));

    // Subsequent calls after close do not restart listener
    assert.equal(await listenRaceServer.ensureStarted(), null);
    assert.equal(await listenRaceServer.writeTextReport("run-race", "check2.txt", "output2"), null);
    assert.equal(listenRaceFake.stats.listenCalls, 1);
    assert.equal(listenRaceFake.stats.activeListeners, 0);

    // 4. Concurrent close() on an already-started server invokes server.close() once and both callers wait for completion
    const closeRaceFake = createFakeReportServerFactory({ deferClose: true, basePort: 43400 });
    const closeRaceServer = new LocalReportServer(join(root, "close-race"), {
      createServer: closeRaceFake.createServer,
    });
    const baseUrl = await closeRaceServer.ensureStarted();
    assert.equal(baseUrl, "http://127.0.0.1:43400");
    assert.equal(closeRaceFake.stats.activeListeners, 1);

    let c1Done = false;
    let c2Done = false;
    const c1 = closeRaceServer.close().then(() => { c1Done = true; });
    const c2 = closeRaceServer.close().then(() => { c2Done = true; });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(closeRaceFake.stats.closeCalls, 1);
    assert.equal(c1Done, false);
    assert.equal(c2Done, false);

    closeRaceFake.releaseNextClose();
    await Promise.all([c1, c2]);
    assert.equal(c1Done, true);
    assert.equal(c2Done, true);
    assert.equal(closeRaceFake.stats.closeCalls, 1);
    assert.equal(closeRaceFake.stats.activeListeners, 0);
    assert.equal(await closeRaceServer.ensureStarted(), null);
    assert.equal(closeRaceFake.stats.listenCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
