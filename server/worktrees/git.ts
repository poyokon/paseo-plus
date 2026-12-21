import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { parseRemotePlatform, isProtectedBranchName, type DeliveryCommandRunner } from "../factory/delivery";

const exec = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const commandOptions = (cwd: string) => ({
  cwd, timeout: 12_000, maxBuffer: 8 * 1024 * 1024,
  env: { ...env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GH_PROMPT_DISABLED: "1" },
});
export const readCommand: DeliveryCommandRunner = (command, args, cwd) => exec(command, [...args], commandOptions(cwd));
export async function git(cwd: string, ...args: string[]) {
  return (await readCommand("git", ["--no-pager", ...args], cwd)).stdout;
}

export function registrations(output: string) {
  return output.split("\0\0").filter(Boolean).map((entry) => {
    const fields = entry.split("\0");
    const value = (key: string) => fields.find((line) => line.startsWith(key + " "))?.slice(key.length + 1);
    const branch = value("branch");
    return {
      path: value("worktree") ?? "", head: value("HEAD") ?? null,
      branch: branch?.startsWith("refs/heads/") ? branch.slice(11) : null,
      locked: fields.some((line) => line === "locked" || line.startsWith("locked ")),
      residual: fields.includes("bare") || fields.some((line) => line === "prunable" || line.startsWith("prunable ")),
    };
  });
}

export function protectedName(branch: string) {
  const name = branch.toLowerCase();
  return isProtectedBranchName(name) || /^(production|protected|hotfix|stable|staging)(\/|$)/.test(name);
}

const sha = z.string().regex(/^[a-f0-9]{40,64}$/);
const branchInfo = z.object({ protected: z.boolean(), commit: z.object({ sha: sha.optional(), id: sha.optional() }) });
const ref = z.object({ ref: z.string(), sha, repo: z.object({ full_name: z.string() }).nullable() });
const pull = z.object({
  html_url: z.string(), state: z.string(), merged_at: z.string().nullish(),
  head: ref, base: ref,
});
export type RemoteEvidence = {
  merge: "unknown" | "unmerged" | "merged";
  mergedPrHead?: string;
  pr: string | null;
  unpublished: boolean | null;
  protected: boolean | null;
  identity?: string;
  sourceClear?: boolean;
};
export const unknownRemote: RemoteEvidence = { merge: "unknown", pr: null, unpublished: null, protected: null };

export type RemoteEvidenceCache = Map<string, Promise<unknown>>;
export function createRemoteEvidenceCache(): RemoteEvidenceCache {
  return new Map();
}
function cached<T>(cache: RemoteEvidenceCache | undefined, key: string, load: () => Promise<T>): Promise<T> {
  if (!cache) return load();
  const existing = cache.get(key);
  if (existing) return existing as Promise<T>;
  const pending = load();
  cache.set(key, pending);
  return pending;
}

function missing(error: unknown) {
  return /(?:HTTP (?:404|Not Found)|status(?: code)?[: ]+404|\b404 Not Found\b)/i.test(String(error));
}

export async function remoteEvidence(
  cwd: string, branch: string, head: string, execCommand = readCommand, cache?: RemoteEvidenceCache,
  deliveryTarget?: string,
): Promise<RemoteEvidence> {
  const origin = await cached(cache, "origin:" + cwd, async () =>
    (await git(cwd, "remote", "get-url", "origin").catch(() => "")).trim(),
  );
  const remote = parseRemotePlatform(origin);
  if (!remote || !/^[a-z0-9.-]+$/i.test(remote.host) || !/^[\w.-]+\/[\w.-]+$/.test(remote.slug)) return unknownRemote;
  const { platform, host, slug } = remote;
  const github = platform === "github";
  const api = async (path: string, paginated = false): Promise<unknown> => {
    const args = github ? ["api", "--hostname", host] : ["api", "--host", host, "--no-input"];
    if (paginated) args.push("--paginate", "--slurp");
    return JSON.parse((await execCommand(github ? "gh" : "gt", [...args, "repos/" + slug + path], cwd)).stdout);
  };
  const scope = `${platform}:${host}:${slug}`;
  const result = { ...unknownRemote, identity: host + "/" + slug };
  const repo = await cached(cache, scope + ":repo", () =>
    api("").then((value) => z.object({ default_branch: z.string().min(1) }).parse(value)).catch(() => null),
  );
  if (!repo) return result;
  const escaped = encodeURIComponent(branch);
  const target = deliveryTarget ?? repo.default_branch;
  const escapedTarget = encodeURIComponent(target);
  const isDefault = repo.default_branch === branch;
  const [branchResult, defaultBranch, protections, pulls] = await Promise.all([
    api("/branches/" + escaped).then((value) => branchInfo.parse(value)).catch((error) => missing(error) ? false as const : null),
    isDefault ? null : cached(cache, scope + ":branch:" + repo.default_branch, () =>
      api("/branches/" + encodeURIComponent(repo.default_branch)).then((value) => branchInfo.parse(value).commit).catch(() => null),
    ),
    github
      ? api("/rules/branches/" + escaped).then((value) => z.array(z.unknown()).parse(value).length > 0).catch(() => null)
      : cached(cache, scope + ":protections", () =>
        api("/branch_protections").then((value) =>
          z.array(z.object({ branch_name: z.string(), rule_name: z.string().optional() })).parse(value),
        ).catch(() => null),
      ).then((rules) => rules === null ? null :
        rules.some((rule) => [rule.rule_name, rule.branch_name].some((name) => name && (name === branch || /[*?\[\]{}!\\]/.test(name)))),
      ),
    github
      ? api("/pulls?state=all&head=" + encodeURIComponent(slug.split("/")[0] + ":" + branch) + "&per_page=100", true)
        .then((value) => z.array(z.array(pull)).parse(value).flat()).catch(() => null)
      : api(`/pulls/${escapedTarget}/${escaped}`)
        .then((value) => [pull.parse(value)]).catch((error) => missing(error) ? [] : null),
  ]);
  result.protected = isDefault || protections === true || (branchResult && branchResult.protected) === true
    ? true : protections === false && branchResult !== null ? false : null;
  const matches = pulls?.filter((pr) =>
    pr.head.ref === branch && pr.head.repo?.full_name.toLowerCase() === slug.toLowerCase() &&
    pr.base.repo?.full_name.toLowerCase() === slug.toLowerCase() && pr.base.ref === target);
  const exact = matches?.filter((pr) => pr.head.sha === head);
  const merged = exact?.find((pr) => pr.merged_at);
  if (merged) result.mergedPrHead = merged.head.sha;
  const pr = merged ?? exact?.[0] ?? matches?.[0];
  if (pr && pr.html_url.startsWith("https://" + host + "/")) result.pr = pr.html_url;
  const defaultHead = defaultBranch?.sha ?? defaultBranch?.id;
  const mergedByAncestry = !merged && defaultHead && await git(cwd, "merge-base", "--is-ancestor", head, defaultHead)
    .then(() => true).catch(() => false);
  if (merged || mergedByAncestry) result.merge = "merged";
  else if (exact?.length) result.merge = "unmerged";
  const remoteHead = branchResult ? branchResult.commit.sha ?? branchResult.commit.id : null;
  result.sourceClear = (branchResult === false || remoteHead === head) && !!pulls &&
    !pulls.some((item) => item.head.ref === branch && item.state.toLowerCase() !== "closed" && !item.merged_at);
  if (remoteHead === head || result.merge === "merged") result.unpublished = false;
  else if (remoteHead) {
    result.unpublished = await git(cwd, "merge-base", "--is-ancestor", head, remoteHead)
      .then(() => false).catch((error) => error?.code === 1 ? true : null);
  } else if (branchResult === false) result.unpublished = true;
  return result;
}

export async function mapConcurrent<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function resolveRemoteWithDeadline(
  load: () => Promise<RemoteEvidence>,
  deadline?: number,
  onTimeout?: () => void,
): Promise<RemoteEvidence> {
  if (deadline === undefined) return load().catch(() => unknownRemote);
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    onTimeout?.();
    return unknownRemote;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RemoteEvidence>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolve(unknownRemote);
    }, remaining);
  });
  try {
    return await Promise.race([load().catch(() => unknownRemote), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function operationBranches(root: string) {
  const common = (await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).replace(/\n$/, "");
  if (!isAbsolute(common)) throw new Error("无法确认 Git 公共目录");
  const busy = new Set<string>();
  async function inspect(dir: string, files: string[]) {
    if (files.includes("BISECT_START")) {
      const start = (await readFile(join(dir, "BISECT_START"), "utf8")).trimEnd();
      if (!start || /[\r\n\0]/.test(start)) throw new Error("二分查找起点不明");
      busy.add(start);
      busy.add("refs/heads/" + start);
    }
    for (const kind of ["rebase-apply", "rebase-merge"]) {
      if (!files.includes(kind)) continue;
      const state = join(dir, kind);
      const head = (await readFile(join(state, "head-name"), "utf8")).trimEnd();
      if (!head.startsWith("refs/heads/") || /[\r\n\0]/.test(head)) throw new Error("变基起点不明");
      busy.add(head);
      if ((await readdir(state)).includes("update-refs")) {
        const updates = await readFile(join(state, "update-refs"), "utf8");
        for (const line of updates.split(/\r?\n/)) {
          if (line.startsWith("refs/heads/")) busy.add(line);
          else if (line && !sha.safeParse(line).success) throw new Error("变基引用不明");
        }
      }
    }
  }
  const files = await readdir(common);
  await inspect(common, files);
  if (files.includes("worktrees")) {
    const linked = join(common, "worktrees");
    const dirs = await readdir(linked, { withFileTypes: true });
    await mapConcurrent(dirs, 4, async (dir) => {
      if (!dir.isDirectory()) throw new Error("工作树登记异常");
      const path = join(linked, dir.name);
      await inspect(path, await readdir(path));
    });
  }
  return busy;
}

export async function localBranches(root: string) {
  const refs = await git(root, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00%(worktreepath)%00", "refs/heads");
  const busy = await operationBranches(root).catch(() => {
    throw new Error("无法确认工作树是否正在变基或二分查找，请稍后重试");
  });
  const fields = refs.split("\0");
  const branches = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const ref = fields[i].trimStart();
    if (!ref.startsWith("refs/heads/")) throw new Error("本地分支列表异常");
    const name = ref.slice(11);
    const upstream = fields[i + 3];
    branches.push({
      name, head: sha.parse(fields[i + 1]), occupied: !!fields[i + 4] || busy.has(ref),
      blocked: protectedName(name) || /^(backup|archive|wip)(\/|$)/i.test(name) || !!fields[i + 2] ||
        !!upstream && upstream !== "refs/remotes/origin/" + name,
    });
  }
  return branches;
}

export function confirmedMerge(remote: RemoteEvidence, head: string) {
  return !!remote.identity && remote.protected === false && remote.sourceClear === true &&
    remote.merge === "merged" && remote.unpublished === false &&
    (!remote.mergedPrHead || remote.mergedPrHead === head);
}

export async function retireBranch(root: string, branch: string, head: string) {
  const ref = "refs/heads/" + branch;
  await git(root, "check-ref-format", ref);
  const attached = registrations(await git(root, "worktree", "list", "--porcelain", "-z"));
  if (!attached.length || attached.some((item) => item.branch === branch)) return null;
  const current = (await localBranches(root)).find((item) => item.name === branch);
  if (!current || current.blocked || current.occupied || current.head !== head) return null;
  const recovery = "refs/archive/paseo-plus/" + randomUUID() + "/" + branch;
  const child = exec("git", ["update-ref", "--no-deref", "--stdin"], commandOptions(root));
  child.child.stdin?.on("error", () => {}).end("create " + recovery + " " + head + "\ndelete " + ref + " " + head + "\n");
  await child;
  return recovery;
}
