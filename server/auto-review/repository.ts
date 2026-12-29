import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { MergeTarget } from "../factory/local-checks";
import {
  analyzeLocalCommand, BLOCKED_PATH_PART, containsCredential, factorySensitive, featureBranch,
  readOnlyFileTool, SAFE_BASENAME, SAFE_FILE_EXT, sensitive, type Operation,
} from "./policy";

const runFile = promisify(execFile);

function githubRepo(remote: string) {
  const path = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/.exec(remote);
  const repo = path?.[1].replace(/\.git$/, "");
  return repo && /^[a-z0-9][a-z0-9-]*\/[a-z0-9_][a-z0-9_.-]*$/i.test(repo) && !repo.includes("..") ? repo : undefined;
}

async function verifiedGit(cwd: string, signal: AbortSignal) {
  if (Object.keys(process.env).some((key) => /^(GIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG.*|SSH.*|PUSH.*|NAMESPACE|OBJECT_DIRECTORY)|GH_(?:HOST|REPO))$/.test(key))) return null;
  async function git(...args: string[]) {
    const { stdout } = await runFile("git", ["--no-pager", "--no-optional-locks", "-c", "log.showSignature=false", ...args], {
      cwd, signal, timeout: 2000, maxBuffer: 16384,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    });
    return stdout.replace(/\r?\n$/, "");
  }
  const root = await realpath(cwd);
  if ((await lstat(join(root, ".git"))).isSymbolicLink() ||
      await git("rev-parse", "--show-toplevel") !== root) return null;
  const names = await git("config", "--name-only", "--list");
  if (/^core\.fsmonitor$/mi.test(names) && !/^(true|false)$/i.test(await git("config", "--get", "core.fsmonitor"))) return null;
  if (names.split("\n").some((name) =>
    /^(?:core\.(?:worktree|pager)|pager\.|diff\.(?:external|.*\.(?:textconv|command))|filter\..*\.(?:clean|smudge|process))/i.test(name))) return null;
  return { git, root, names };
}

export async function publicationTarget(operation: Operation, cwd: string, signal: AbortSignal) {
  if (operation.kind !== "push" && operation.kind !== "pr") return null;
  const verified = await verifiedGit(cwd, signal);
  if (!verified) return null;
  const { git, root, names } = verified;
  if (names.split("\n").some((name) =>
    /^(?:remote\.origin\.(?!url$|fetch$|pushurl$)|push\.(?:followtags|recursesubmodules|pushoption)|core\.(?:hookspath|sshcommand)|url\.|http\..*proxy|protocol\.|branch\..*\.pushremote)/i.test(name))) return null;
  const hook = resolve(root, await git("rev-parse", "--git-path", "hooks/pre-push"));
  if (await lstat(hook).catch((error) => { if (error.code !== "ENOENT") throw error; })) return null;
  const [remotes, fetch, push, branch, head, defaultRef] = await Promise.all([
    git("remote"), git("remote", "get-url", "--all", "origin"),
    git("remote", "get-url", "--push", "--all", "origin"),
    git("symbolic-ref", "--short", "HEAD"), git("rev-parse", "--verify", "HEAD"),
    git("symbolic-ref", "--short", "refs/remotes/origin/HEAD"),
  ]);
  const repo = githubRepo(fetch);
  const expected = operation.kind === "push" && operation.branch === "HEAD" ? branch : operation.branch;
  if (remotes !== "origin" || !repo || githubRepo(push) !== repo || !featureBranch(branch) ||
      sensitive(repo, false) || sensitive(branch, false) || sensitive(defaultRef, false) ||
      !/^origin\/[\w./-]+$/.test(defaultRef) || defaultRef === "origin/" + branch ||
      branch !== expected || !/^[a-f0-9]{40,64}$/.test(head)) return null;
  const keys = new Set(names.split("\n"));
  const remoteKey = "branch." + branch + ".remote";
  const mergeKey = "branch." + branch + ".merge";
  if (keys.has(remoteKey) || keys.has(mergeKey)) {
    if (!keys.has(remoteKey) || !keys.has(mergeKey) ||
        await git("config", "--get-all", remoteKey) !== "origin" ||
        await git("config", "--get-all", mergeKey) !== "refs/heads/" + branch ||
        await git("for-each-ref", "--format=%(upstream)", "refs/heads/" + branch) !== "refs/remotes/origin/" + branch) return null;
  }
  const base = await git("rev-parse", "--verify", "refs/remotes/origin/HEAD");
  if (base === head || await git("tag", "--list", branch)) return null;
  if (await git("rev-parse", "--is-shallow-repository") !== "false") return null;
  const range = base + ".." + head;
  const commits = Number(await git("rev-list", "--count", "--max-count=101", range));
  if (!Number.isInteger(commits) || commits < 1 || commits > 100) return null;
  const files = await git("log", "--no-notes", "--format=", "--no-ext-diff", "--no-textconv", "--no-renames", "-m", "--name-only", "-z", range);
  if (files.split("\0").some((name) => sensitive(name, false) || /(?:^|\/)(?:\.github\/workflows|\.gitmodules|\.gitlab-ci\.yml)(?:\/|$)/i.test(name))) return null;
  const tracking = "refs/remotes/origin/" + branch;
  const cached = await git("for-each-ref", "--format=%(refname) %(objectname)", tracking);
  const cachedHead = cached.split(" ")[1];
  if (cached && (cached !== tracking + " " + cachedHead || !/^[a-f0-9]{40,64}$/.test(cachedHead))) return null;
  if (operation.kind === "pr") {
    if ((operation.repo && operation.repo !== repo) || defaultRef !== "origin/" + operation.base ||
        cachedHead !== head) return null;
  }
  return { repo, branch, head, defaultRef, base, commits, cachedHead };
}

export async function workspaceMergeRepo(cwd: string, signal: AbortSignal,
  run?: (cmd: string, args: string[], cwd: string) => Promise<{ stdout: string }>, origin = "https://github.com") {
  function repository(remote: string) {
    if (origin === "https://github.com") return githubRepo(remote);
    const url = new URL(origin);
    if (url.hostname === "github.com" || !/^https?:$/.test(url.protocol) || url.origin !== origin) return;
    const prefixes = [origin + "/"];
    if (url.protocol === "https:" && !url.port) {
      prefixes.push("git@" + url.hostname + ":", "ssh://git@" + url.hostname + "/");
    }
    const prefix = prefixes.find(value => remote.startsWith(value));
    if (prefix) return remote.slice(prefix.length).replace(/\.git$/, "");
  }
  const git = run ? async (...args: string[]) => (await run("git", args, cwd)).stdout.trimEnd()
    : (await verifiedGit(cwd, signal))?.git;
  if (!git) return;
  const fetch = repository(await git("remote", "get-url", "--all", "origin"));
  const push = repository(await git("remote", "get-url", "--push", "--all", "origin"));
  return fetch && fetch === push ? fetch : undefined;
}

export async function verifyApprovedMerge(target: MergeTarget, cwd: string, signal: AbortSignal) {
  if (target.platform !== "github" || await workspaceMergeRepo(cwd, signal) !== target.repo) throw new Error("Workspace repository changed");
  const path = "repos/" + target.repo + "/pulls/" + target.number;
  async function check(suffix: string, query: string, expected: string[]) {
    const { stdout } = await runFile("gh", ["api", "--hostname", "github.com", path + suffix, "--jq", query], {
      signal, timeout: 5000, maxBuffer: 4096,
    });
    if (stdout.trimEnd() !== expected.join("\t")) throw new Error("Unverified merge target");
  }
  await check("/reviews/" + target.reviewId, "[.pull_request_url,.state,.commit_id] | @tsv",
    ["https://api.github.com/" + path, "APPROVED", target.sha]);
  await check("", "[.url,.state,.head.sha] | @tsv", ["https://api.github.com/" + path, "open", target.sha]);
}

function inside(root: string, path: string) {
  const local = relative(root, path);
  return !!local && !isAbsolute(local) && local.split(sep)[0] !== "..";
}

async function relatedReadRoot(root: string, target: string, signal: AbortSignal) {
  const repo = await verifiedGit(root, signal);
  if (!repo) return;
  const common = await repo.git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const listed = await repo.git("worktree", "list", "--porcelain", "-z");
  for (const field of listed.split("\0")) {
    if (!field.startsWith("worktree ")) continue;
    const path = field.slice("worktree ".length);
    if (path === root || !inside(path, target) || await realpath(path) !== path) continue;
    const linked = await verifiedGit(path, signal);
    if (linked && await linked.git("rev-parse", "--path-format=absolute", "--git-common-dir") === common) return path;
  }
  const parent = dirname(root);
  if (!inside(parent, target)) return;
  const sibling = relative(parent, target).split(sep)[0];
  if (!/^[\w-][\w.-]*$/.test(sibling)) return;
  const manifest = join(root, "package.json");
  const info = await lstat(manifest);
  if (!info.isFile() || info.nlink !== 1 || info.size > 512_000) return;
  const pkg = JSON.parse(await readFile(manifest, { encoding: "utf8", signal }));
  const declared = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(group =>
    group && Object.values(group).some(value =>
      typeof value === "string" && /^(?:file|link):\.\.\/([\w-][\w.-]*)\/?$/.exec(value)?.[1] === sibling));
  if (declared) return join(parent, sibling);
}

async function tempReadRoot(root: string, path: string, target: string) {
  if (!isAbsolute(path)) return;
  const resolved = process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(target) ? "/private" + target : target;
  if (inside(dirname(root), resolved)) return;
  const candidates = new Set<string>([tmpdir()]);
  if (process.platform === "darwin") candidates.add("/private/tmp");
  for (const dir of candidates) {
    const canonical = await realpath(dir).catch(() => null);
    if (canonical && inside(canonical, resolved)) return { root: canonical, resolved };
  }
}

async function tempWriteRoot(root: string, requested: string, target: string) {
  const temp = await tempReadRoot(root, requested, target);
  if (!temp) return;
  const rel = relative(temp.root, temp.resolved);
  const parts = rel.split(sep);
  if (parts.length < 1 || parts.length > 6) return;
  if (parts.some((part) => !part || part.startsWith(".") || part.toLowerCase() === ".git" || part === ".." || BLOCKED_PATH_PART.test(part))) {
    return;
  }
  if (sensitive(temp.resolved, false) || factorySensitive(temp.resolved)) return;
  const fileName = parts[parts.length - 1];
  if (!SAFE_FILE_EXT.test(fileName) && !SAFE_BASENAME.test(fileName)) return;
  return temp;
}

function guidanceRoot(path: string, target: string) {
  const parent = join(homedir(), ".agents");
  if (!inside(parent, target)) return;
  const base = ["docs", "skills"].map(name => join(parent, name)).find(dir => inside(dir, target));
  if (!base || path !== target || !/\.(?:md|mdx|rst|txt)$/i.test(target) || sensitive(target, false) ||
      /credential|password|passwd|secret|token|private|keychain|id_(?:rsa|ed25519|ecdsa|dsa)|api[-_]?key|auth\.|\.env|凭据|密钥|密码/i.test(relative(base, target))) {
    throw new Error("Invalid guidance target");
  }
  return base;
}

async function verifyGuidance(path: string, expected: Stats, signal: AbortSignal) {
  if (expected.size > 512_000) throw new Error("Oversized guidance");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.dev !== expected.dev || info.ino !== expected.ino ||
        info.ctimeMs !== expected.ctimeMs || info.size !== expected.size) throw new Error("Guidance changed");
    signal.throwIfAborted();
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size || (await file.stat()).ctimeMs !== info.ctimeMs) throw new Error("Guidance changed");
    const text = buffer.toString("utf8", 0, bytesRead);
    if (text.includes("\0") || containsCredential(text) || /\{\{secret:|-----BEGIN .*PRIVATE KEY/i.test(text)) {
      throw new Error("Sensitive guidance");
    }
  } finally {
    await file.close();
  }
}

const BLOCKED_STAGE_READ_PREFIXES = [
  "/etc", "/private/etc", "/var/db", "/private/var/db", "/System/Library/Keychains",
];

function blockedStageReadPath(target: string): boolean {
  const normalized = process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(target) ? "/private" + target : target;
  if (factorySensitive(normalized)) return true;
  if (BLOCKED_STAGE_READ_PREFIXES.some(prefix => inside(prefix, normalized))) return true;
  const library = join(homedir(), "Library");
  if (["Keychains", "Cookies", "Application Support"].some(sub => inside(join(library, sub), normalized))) return true;
  const segments = normalized.split(sep).filter(Boolean);
  return segments.some(part =>
    part.startsWith(".") ||
    /^(?:Keychains?|Cookies|Login Data|auth\.json)$/i.test(part) ||
    /(?:credential|password|passwd|keychain|id_(?:rsa|ed25519|ecdsa|dsa))/i.test(part),
  );
}

async function stageReadProof(target: string, key: string, signal: AbortSignal) {
  const resolved = process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(target) ? "/private" + target : target;
  if (blockedStageReadPath(resolved)) throw new Error("Sensitive target");
  signal.throwIfAborted();
  const info = await lstat(resolved).catch(error => {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return { key, target: resolved, missing: true };
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error("Indirect local target");
  const canonical = await realpath(resolved);
  if (canonical !== resolved || blockedStageReadPath(canonical)) throw new Error("Indirect local target");
  return {
    key,
    target: resolved,
    device: info.dev,
    inode: info.ino,
    mode: info.mode,
    uid: info.uid,
    gid: info.gid,
    modified: info.ctimeMs,
    size: info.size,
  };
}

async function toolProof(op: Extract<Operation, { kind: "tool" }>, cwd: string, signal: AbortSignal, stageReview: boolean) {
  if ((op.mcp && !["read", "write", "edit"].includes(op.detailType ?? "")) || !(op.filePath || op.oldPath || op.newPath)) return null;
  const root = await realpath(cwd);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) throw new Error("Invalid workspace");
  const entries = [];
  for (const key of ["filePath", "oldPath", "newPath"] as const) {
    const path = op[key];
    if (!path) continue;
    let target = resolve(root, path);
    if (isAbsolute(path) && cwd !== root) {
      if (inside(cwd, path)) target = resolve(root, relative(cwd, path));
      else if (inside(dirname(cwd), path) && await realpath(dirname(cwd)) === dirname(root)) {
        target = resolve(dirname(root), relative(dirname(cwd), path));
      }
    }
    let base = root;
    let baseInfo = rootInfo;
    let isTempWrite = false;
    const read = key === "filePath" && !op.mcp && !op.oldPath && !op.newPath && readOnlyFileTool(op.toolName, op.detailType);
    const canTempWrite = !stageReview && !op.mcp && key === "filePath" && !op.oldPath && !op.newPath &&
      (op.detailType === "write" || op.detailType === "edit" ||
        /^(?:write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content)$/.test(op.toolName));
    const stageRead = stageReview && read;
    const requested = stageRead && !isAbsolute(path) ? target : path;
    const guidance = guidanceRoot(requested, target);
    if (guidance || !inside(root, target)) {
      if (guidance && !stageRead) throw new Error("Guidance is read only");
      if (stageRead && !guidance) {
        entries.push(await stageReadProof(target, key, signal));
        continue;
      }
      if (stageRead ? factorySensitive(target) : sensitive(target, false)) throw new Error("Sensitive target");
      const tempRead = read && !guidance ? await tempReadRoot(root, requested, target) : undefined;
      const tempWrite = !tempRead && canTempWrite && !guidance ? await tempWriteRoot(root, requested, target) : undefined;
      const temp = tempRead ?? tempWrite;
      isTempWrite = Boolean(tempWrite);
      const related = guidance ?? temp?.root ?? (read ? await relatedReadRoot(root, target, signal) : undefined);
      if (temp) target = temp.resolved;
      if (!related || !inside(related, target) || await realpath(related) !== related) throw new Error("Unrelated target");
      const info = await lstat(related);
      if (!info.isDirectory()) throw new Error("Invalid related root");
      base = related;
      baseInfo = info;
      entries.push({ base, device: info.dev, inode: info.ino });
    }
    const parts = relative(base, target).split(sep);
    if (parts.some(part => part.toLowerCase() === ".git" || (base !== root && part.startsWith(".")))) {
      throw new Error("Invalid local target");
    }
    const create = key === "newPath" || (key === "filePath" &&
      (op.detailType === "write" || /^(?:write_to_file|write_file)$/.test(op.toolName)));
    let current = base;
    let existingParent = baseInfo;
    let existingParentPath = base;
    let missing = false;
    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      current = join(current, part);
      const info = await lstat(current).catch(error => {
        if ((create || (stageRead && !guidance)) && error.code === "ENOENT") return null;
        throw error;
      });
      if (!info) {
        missing = true;
        break;
      }
      const directory = index < parts.length - 1 || op.toolName === "list_dir";
      if (info.isSymbolicLink() || await realpath(current) !== current ||
          (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
        throw new Error("Indirect local target");
      }
      if (isTempWrite && typeof process.getuid === "function" && info.uid !== process.getuid()) {
        throw new Error("Foreign temp target");
      }
      if (guidance && !directory) await verifyGuidance(current, info, signal);
      const identity = { key, index, device: info.dev, inode: info.ino, mode: info.mode, uid: info.uid, gid: info.gid };
      entries.push(stageRead && directory ? identity : { ...identity, modified: info.ctimeMs, size: info.size });
      if (directory) {
        existingParent = info;
        existingParentPath = current;
      }
    }
    if (isTempWrite && missing) {
      const parentIdentity = {
        key,
        missingParent: existingParentPath,
        device: existingParent.dev,
        inode: existingParent.ino,
        mode: existingParent.mode,
        uid: existingParent.uid,
        gid: existingParent.gid,
      };
      entries.push(
        existingParentPath === base
          ? parentIdentity
          : { ...parentIdentity, modified: existingParent.ctimeMs },
      );
    }
  }
  return { root, device: rootInfo.dev, inode: rootInfo.ino, entries };
}

async function verificationInputs(cwd: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  let remaining = 4096;
  let bytes = 32 * 1024 * 1024;
  async function visit(directory: string, depth: number) {
    signal.throwIfAborted();
    if (depth > 32) throw new Error("Unbounded verification tree");
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      signal.throwIfAborted();
      if (--remaining < 0) throw new Error("Too many verification inputs");
      const path = join(directory, name);
      const stat = await lstat(path);
      hash.update(JSON.stringify([path, stat.dev, stat.ino, stat.mode, stat.ctimeMs, stat.size]));
      if (name === ".git" || name === "node_modules") continue;
      if (stat.isDirectory()) {
        await visit(path, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unverified project input");
      if (!/\.[cm]?[jt]sx?$/i.test(name) || factorySensitive(name)) continue;
      bytes -= stat.size;
      if (bytes < 0) throw new Error("Too many verification bytes");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await file.stat();
        if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.ctimeMs !== stat.ctimeMs ||
            opened.size !== stat.size || !opened.isFile()) throw new Error("Project input changed");
        hash.update(await file.readFile({ signal }));
      } finally {
        await file.close();
      }
    }
  }
  await visit(await realpath(cwd), 0);
  return hash.digest("hex");
}

export async function testFileProof(operation: Operation, cwd: string, signal: AbortSignal) {
  const proof = await localProof(operation, cwd, signal, true);
  if (operation.kind !== "inspect" && operation.kind !== "test") throw new Error("Not a test operation");
  const analyzed = analyzeLocalCommand(operation.command);
  const path = operation.path ?? (analyzed?.script ? "package.json" : undefined);
  if (!path) return proof;
  if (!proof || !("directory" in proof) || proof.directory) throw new Error("Missing file evidence");
  const file = await open(join(cwd, path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (stat.ino !== proof.inode || stat.dev !== proof.device || stat.ctimeMs !== proof.modified ||
        stat.size !== proof.size || stat.nlink !== 1 || !stat.isFile()) throw new Error("Test input changed");
    const data = await file.readFile({ signal });
    if (factorySensitive(data.toString("utf8"))) throw new Error("Sensitive test input");
    const inputs = operation.kind === "test" ? await verificationInputs(cwd, signal) : undefined;
    return { ...proof, digest: createHash("sha256").update(data).digest("hex"), inputs };
  } finally {
    await file.close();
  }
}

export async function localProof(operation: Operation, cwd: string, signal: AbortSignal, stageReview = false) {
  if (operation.kind === "tool") return toolProof(operation, cwd, signal, stageReview);
  if (operation.kind !== "inspect" && operation.kind !== "test") return null;
  const analyzed = analyzeLocalCommand(operation.command);
  if (!analyzed && !(stageReview && /^(?:bash|sh|zsh) -n /.test(operation.command))) {
    throw new Error("Unrecognized local operation");
  }
  if (analyzed?.usesGit && !await verifiedGit(cwd, signal)) {
    throw new Error("Unverified repository root");
  }
  const script = analyzed?.script;
  const allowMissing = Boolean(stageReview && analyzed?.allowMissingStageTarget);
  const fileOnlyByPath = new Map(analyzed?.paths.map((entry) => [entry.path, entry.fileOnly]) ?? []);
  const targetPaths = operation.paths ?? (operation.path ? [operation.path] : script ? ["package.json"] : []);
  if (!targetPaths.length) return null;
  const root = await realpath(cwd);
  const entries: ({ directory: boolean; size: number; device: number; inode: number; modified: number } | { path: string; missing: true })[] = [];
  for (const path of targetPaths) {
    let current = root;
    let missing = false;
    for (const part of path.split("/")) {
      signal.throwIfAborted();
      current = join(current, part);
      const stat = await lstat(current).catch((error) => {
        if (allowMissing && error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          return null;
        }
        throw error;
      });
      if (!stat) {
        missing = true;
        break;
      }
      if (stat.isSymbolicLink()) throw new Error("Indirect path");
    }
    if (missing) {
      entries.push({ path, missing: true });
      continue;
    }
    const info = await lstat(current);
    const isFile = info.isFile() && info.nlink === 1 && info.size <= 512_000;
    const isDir = info.isDirectory();
    const isScriptManifest = Boolean(script && (path === "package.json" || path.endsWith("/package.json")));
    const analyzedFileOnly = fileOnlyByPath.get(path) ?? analyzed?.paths.find((entry) => path.endsWith("/" + entry.path))?.fileOnly;
    const fileOnly = !analyzed || isScriptManifest || analyzedFileOnly === true;
    if (fileOnly ? !isFile : !isDir && !isFile) {
      throw new Error("Unsafe local target");
    }
    if (isScriptManifest && script) {
      const manifest = JSON.parse(await readFile(current, { encoding: "utf8", signal }));
      const scripts = manifest?.scripts;
      if (!scripts || !safeScript(scripts, script, stageReview)) throw new Error("Opaque project script");
    }
    entries.push({ directory: isDir, size: info.size, device: info.dev, inode: info.ino, modified: info.ctimeMs });
  }
  if (entries.length === 1) return entries[0];
  return { entries };
}

const basicScript = /^(?:tsc --noEmit|eslint \.|vitest run|jest|node --test(?: [\w][\w/-]*\.test\.[cm]?[jt]s)*)$/;

function safeScript(scripts: Record<string, unknown>, name: string, stageReview = false, verified = new Map<string, boolean>()): boolean {
  const value = scripts[name];
  if (typeof value !== "string" || "pre" + name in scripts || "post" + name in scripts) return false;
  if (!stageReview) {
    if (name === "check" && value === "npm run typecheck && npm test") {
      return safeScript(scripts, "typecheck") && safeScript(scripts, "test");
    }
    return basicScript.test(value);
  }
  if (/[\r\n]/.test(value)) return false;
  if (verified.has(name)) return verified.get(name)!;
  verified.set(name, false);
  const valid = value.split("&&").every(part => {
    const step = part.trim().replace(/[ \t]+/g, " ");
    const child = /^npm (?:run )?(typecheck|lint|test|check)$/.exec(step);
    if (child) return safeScript(scripts, child[1], true, verified);
    if (name === "build" && /^(?:tsc(?: -b)?|vite build)$/.test(step)) return true;
    if (step.startsWith("node --test ")) {
      return step.slice("node --test ".length).split(" ").every(path =>
        /^(?:\.\/)?(?:[\w][\w.-]*\/)*[\w][\w.-]*\.test\.[cm]?[jt]s$/.test(path));
    }
    if (/^eslint (?:\.|[\w][\w.-]*(?:\/[\w][\w.-]*)*)(?: --max-warnings 0)?$/.test(step)) return true;
    return basicScript.test(step);
  });
  verified.set(name, valid);
  return valid;
}
