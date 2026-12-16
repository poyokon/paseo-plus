import { createHash } from "node:crypto";
import { execCommand } from "@getpaseo/plugin/server";
import type { FactoryRun } from "../../shared/factory";
import { parseGitRemote, requestedIssueUrl, type IssueCommandRunner, type ParsedGitRemote } from "./issue";

const execute: IssueCommandRunner = (cmd, args, cwd) => execCommand(cmd, args, { cwd, timeout: 5000 });

type RemoteRepository = { key: string; target: ParsedGitRemote; branch: string };
type Repository = RemoteRepository | { key: "local"; target?: never };

async function repository(cwd: string, run: IssueCommandRunner): Promise<Repository | undefined> {
  const git = async (...args: string[]) => (await run("git", args, cwd)).stdout.trimEnd();
  if (await git("rev-parse", "--is-inside-work-tree") !== "true") return;
  const names = await git("remote");
  if (!names) return { key: "local" };
  if (names !== "origin") return;
  const url = await git("remote", "get-url", "--all", "origin");
  if (!url || /\s/.test(url) || url !== await git("remote", "get-url", "--push", "--all", "origin")) return;
  const target = parseGitRemote(url);
  if (!target || !requestedIssueUrl(target, 1) || !/^[\w.-]+(:\d+)?$/.test(target.host) ||
      !/^(https?:\/\/|ssh:\/\/git@|git@)/.test(url)) return;
  const branch = await git("symbolic-ref", "--quiet", "--short", "HEAD");
  if (!branch || /\s/.test(branch)) return;
  const key = createHash("sha256").update(JSON.stringify([url, branch])).digest("hex");
  return { key, target, branch };
}

async function hasPullRequest(cwd: string, repo: RemoteRepository, run: IssueCommandRunner) {
  const { target, branch } = repo;
  const path = "repos/" + target.slug + "/pulls?state=all";
  if (target.platform === "github") {
    const query = path + "&head=" + encodeURIComponent(target.owner + ":" + branch) + "&per_page=1";
    const result = JSON.parse((await run("gh", ["api", "--hostname", "github.com", query], cwd)).stdout);
    if (Array.isArray(result)) return result.length > 0;
    return;
  }
  const origin = (target.protocol ?? "https:") + "//" + target.host;
  for (let page = 1; page <= 5; page++) {
    const query = path + "&limit=50&page=" + page;
    const result = JSON.parse((await run("gt", ["api", query, "--host", origin, "--no-input"], cwd)).stdout);
    if (!Array.isArray(result)) return;
    if (!result.length) return false;
    if (result.some(item => item?.head?.ref === branch)) return true;
    if (result.some(item => !item?.head?.ref)) return;
  }
}

export async function bindReviewRepository(run: FactoryRun, executeCommand = execute) {
  const repo = await repository(run.cwd, executeCommand).catch(() => undefined);
  const attempts = run.stages.find(stage => stage.id === "review")?.attempt;
  run.reviewRepository = repo && (attempts === 1 || run.reviewRepository === repo.key) ? repo.key : "unknown";
  delete run.localDelivery;
}

export async function checkLocalDelivery(run: FactoryRun, executeCommand = execute): Promise<FactoryRun> {
  const next = { ...run };
  next.localDelivery = "unknown";
  if (run.remotePrObserved || run.prUrl || run.reviewUrl || run.pendingGate?.reviewState ||
      run.stages.some(stage => stage.artifacts.prUrl || stage.artifacts.reviewUrl)) return next;
  try {
    const repo = await repository(run.cwd, executeCommand);
    if (!repo || (run.reviewRepository && run.reviewRepository !== repo.key)) return next;
    if (!repo.target) {
      if (!run.reviewRepository && run.stages.some(stage => stage.id === "review" && stage.attempt)) return next;
      next.localDelivery = "local";
    } else if (!run.reviewRepository) {
      next.localDelivery = "remote";
    } else if (run.reviewRepository === repo.key) {
      const exists = await hasPullRequest(run.cwd, repo, executeCommand);
      if (exists) next.remotePrObserved = true;
      if (exists === false && (await repository(run.cwd, executeCommand))?.key === repo.key) next.localDelivery = "clear";
    }
  } catch {
    return next;
  }
  return next;
}
