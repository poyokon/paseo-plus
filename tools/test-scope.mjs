import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const [node, flag, ...tests] = pkg.scripts.test.split(/\s+/);
if (node !== "node" || flag !== "--test" || !tests.length ||
    tests.some(file => !/^[\w./-]+\.test\.(?:tsx?|mjs)$/.test(file) || file.startsWith("-"))) {
  throw new Error("Expected scripts.test to list the test files after node --test");
}

const dashboard = "test-support/dashboard-ui.test.ts";
const botUi = ["test-support/bot-draft-ui.test.ts", "test-support/bot-chat-transcript.test.ts"];
const invariants = "server/repo-invariants.test.ts";
const gitTests = new Set([
  "server/auto-review/feature.test.ts",
  "server/factory/delivery.test.ts",
  "server/factory/host-checks.test.ts",
  "server/factory/runner.test.ts",
  "server/factory/workspace-prep.test.ts",
  "server/next-prompt/predictor.test.ts",
  "server/worktrees/service.test.ts",
]);

const groups = {
  ui: file => file.startsWith("client/") || file === dashboard,
  "factory-ui": file => file.startsWith("client/factory/"),
  sidebar: file => file.startsWith("client/sidebar-view/"),
  bots: file => /^(client|server)\/bots\//.test(file) || botUi.includes(file) ||
    file === "shared/bots.test.ts" || file === "server/factory/bot-bridge.test.ts",
  shared: file => file.startsWith("shared/"),
  git: file => gitTests.has(file) || file.includes(".git.test."),
};

export function groupFiles(name) {
  if (!Object.hasOwn(groups, name)) throw new Error("Unknown test group: " + name);
  const files = tests.filter(groups[name]);
  if (!files.length) throw new Error("No registered tests for " + name);
  return files;
}

export function changedFiles(cwd, base) {
  const git = (...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  });
  const diff = (...revs) => git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", ...revs, "--");
  if (base === undefined) {
    const refs = git("for-each-ref", "--format=%(refname)", "refs/remotes/origin/main", "refs/heads/main").split("\n");
    base = ["refs/remotes/origin/main", "refs/heads/main"].find(ref => refs.includes(ref));
    if (!base) return { full: "No origin/main or main. Pass --base <ref> to select tests." };
  }
  if (!base) throw new Error("--base requires a Git revision");
  const commit = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  const [headTree, baseTree] = git("rev-parse", "HEAD^{tree}", commit + "^{tree}").trim().split("\n");
  // A branch merged by squash can have the same tree but a different merge base.
  let committed = "";
  if (headTree !== baseTree) {
    let ancestor;
    try {
      ancestor = git("merge-base", "HEAD", commit).trim();
    } catch (error) {
      if (error.status !== 1) throw error;
      return { full: "No common history with " + base };
    }
    committed = diff(ancestor, "HEAD");
  }
  const paths = committed + diff("--cached") + diff() + git("ls-files", "--others", "--exclude-standard", "-z");
  return { paths: [...new Set(paths.split("\0").filter(Boolean))], base };
}

function moduleId(file) {
  return file.replace(/\.(?:tsx?|mjs)$/, "");
}

let importGraph;
function reverseImports() {
  if (importGraph) return importGraph;
  const consumers = new Map();
  for (const dir of ["client", "server", "shared", "test-support", "tools"]) {
    for (const name of readdirSync(resolve(root, dir), { recursive: true })) {
      if (!/\.(?:tsx?|mjs)$/.test(name)) continue;
      const file = dir + "/" + name.replaceAll("\\", "/");
      const source = readFileSync(resolve(root, file), "utf8");
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        if (!fileName.startsWith(".")) continue;
        const key = moduleId(posix.join(posix.dirname(file), fileName));
        if (!consumers.has(key)) consumers.set(key, new Set());
        consumers.get(key).add(file);
      }
    }
  }
  importGraph = consumers;
  return consumers;
}

function relatedFiles(path, consumers) {
  const affected = new Set([path]);
  for (const file of affected) {
    for (const importer of consumers.get(moduleId(file)) ?? []) affected.add(importer);
  }
  return affected;
}

function clientTests(file) {
  const area = file.split("/")[1];
  if (area === "ui" || file === "index.client.tsx" || file === "client/web.ts") {
    return [...groupFiles("ui"), ...botUi];
  }
  const matches = tests.filter(test => test.startsWith("client/" + area + "/") || test === moduleId(file) + ".test.ts");
  if (area === "bots") matches.push(...botUi);
  if (["observatory", "insights", "live-speed", "fingerprint"].includes(area)) matches.push(dashboard);
  return matches.length ? matches : groupFiles("ui");
}

export function selectChanged({ paths, full }) {
  if (full) return { files: tests, full };
  const selected = new Set();
  for (const path of paths) {
    if (tests.includes(path)) {
      selected.add(path);
      continue;
    }
    if (path.endsWith(".md")) {
      selected.add(invariants);
      continue;
    }
    if (/\.test\.(?:tsx?|mjs)$/.test(path)) {
      return { files: tests, full: "Test registration changed: " + path };
    }
    if (path !== "index.client.tsx" && !/^(?:client|shared|server)\/.+\.tsx?$/.test(path)) {
      return { files: tests, full: "Unmapped or project-wide change: " + path };
    }
    const matches = new Set();
    for (const file of relatedFiles(path, reverseImports())) {
      if (tests.includes(file)) {
        matches.add(file);
      } else if (file.startsWith("client/") || file === "index.client.tsx") {
        for (const test of clientTests(file)) matches.add(test);
      }
    }
    if (path.startsWith("server/")) {
      const area = path.split("/")[1];
      const paired = moduleId(path) + ".test.ts";
      if (tests.includes(paired)) {
        matches.add(paired);
      } else {
        for (const test of tests) {
          if (test.startsWith("server/" + area + "/")) matches.add(test);
        }
      }
      if (area === "worktrees") for (const test of groupFiles("git")) matches.add(test);
    }
    if (!matches.size) return { files: tests, full: "No known coverage for " + path };
    if (path.startsWith("shared/")) for (const test of groupFiles("shared")) matches.add(test);
    for (const test of matches) selected.add(test);
  }
  return { files: tests.filter(file => selected.has(file)) };
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { base: { type: "string" }, list: { type: "boolean" }, "dry-run": { type: "boolean" } },
  });
  const [scope] = positionals;
  if (positionals.length !== 1 || (values.base !== undefined && scope !== "changed")) {
    throw new Error("Usage: node tools/test-scope.mjs <group> [--list] [--base <ref> for changed]");
  }
  const { files, full } = scope === "changed" ? selectChanged(changedFiles(root, values.base)) : { files: groupFiles(scope) };
  if (!files.length) {
    console.log("No changes found. No tests run.");
    return;
  }
  console.log((full ? "Full test suite: " + full : scope) + " (" + files.length + " files)");
  if (values.list || values["dry-run"]) {
    console.log(files.join("\n"));
    return;
  }
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=2", ...files], {
    cwd: root, stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
