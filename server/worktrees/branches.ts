import { createHash, randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { cleanBranches, previewBranches } from "../../shared/worktrees";
import {
  confirmedMerge, createRemoteEvidenceCache, localBranches, mapConcurrent, resolveRemoteWithDeadline, retireBranch,
  type RemoteEvidence, type RemoteEvidenceCache,
} from "./git";

type Paseo = PluginHandlerContext["paseo"];
type Repository = { root: string; projectId: string; busy: Set<string>; identity: string };
type Candidate = { branch: string; head: string; remote: RemoteEvidence };
type Plan = { expires: number; repositoryId: string; repo: Repository; allowed: Map<string, Candidate> };
type Lookup = (root: string, branch: string, head: string, cache?: RemoteEvidenceCache) => Promise<RemoteEvidence>;
const limit = 20;

export function sameMerge(previous: RemoteEvidence, current: RemoteEvidence, head: string) {
  return confirmedMerge(previous, head) && confirmedMerge(current, head) &&
    previous.identity === current.identity && previous.mergedPrHead === current.mergedPrHead && previous.pr === current.pr;
}

export function createBranchCleanup(
  repository: (paseo: Paseo, id: string, projectId: string) => Promise<Repository>,
  lookup: Lookup,
) {
  const plans = new Map<string, Plan>();

  async function preview(paseo: Paseo, { repositoryId, projectId, page }: RpcInput<typeof previewBranches>) {
    const repo = await repository(paseo, repositoryId, projectId);
    const branches = (await localBranches(repo.root)).filter((item) => !item.occupied);
    const slice = branches.slice(page * limit, (page + 1) * limit);
    const allowed = new Map<string, Candidate>();
    const cache = createRemoteEvidenceCache();
    const deadline = Date.now() + 15_000;
    const items = await mapConcurrent(slice, 2, async ({ name: branch, head, blocked }) => {
      const id = createHash("sha256").update(JSON.stringify([repositoryId, branch, head])).digest("hex");
      let reason = blocked ? "受保护、备份或跟踪其他分支" : repo.busy.has(branch) ? "工作区或任务占用"
        : !/^(feat|feature|fix|review|factory|chore|test|docs|refactor|perf)\//.test(branch) ? "非临时开发分支" : null;
      let pr = null;
      if (!reason) {
        let timedOut = false;
        const remote = await resolveRemoteWithDeadline(() => lookup(repo.root, branch, head, cache), deadline,
          () => { timedOut = true; });
        pr = remote.pr;
        if (timedOut) reason = "核验超时，请重新预览";
        else if (remote.protected) reason = "远端保护分支";
        else if (!remote.sourceClear) reason = "远端分支已变化、PR 未关闭或远端状态未知";
        else if (!confirmedMerge(remote, head)) reason = "无法确认已合并或保护状态未知";
        else allowed.set(id, { branch, head, remote });
      }
      return { id, branch, head, pr, reason };
    });
    for (const [key, plan] of plans) if (plan.expires <= Date.now()) plans.delete(key);
    while (plans.size >= 100) plans.delete(plans.keys().next().value!);
    const token = allowed.size ? randomUUID() : null;
    if (token) plans.set(token, { repositoryId, repo, allowed, expires: Date.now() + 300_000 });
    return { token, items, hasMore: branches.length > (page + 1) * limit };
  }

  async function execute(paseo: Paseo, { token, ids }: RpcInput<typeof cleanBranches>) {
    const plan = plans.get(token);
    plans.delete(token);
    if (!plan || plan.expires <= Date.now() || !ids.length || ids.some((id) => !plan.allowed.has(id))) {
      throw new Error("分支确认已失效，请重新预览");
    }
    const results: RpcOutput<typeof cleanBranches>["results"] = [];
    for (const id of new Set(ids)) {
      const { branch, head, remote } = plan.allowed.get(id)!;
      const path = plan.repo.root + " · " + branch;
      try {
        const current = await lookup(plan.repo.root, branch, head);
        const fresh = await repository(paseo, plan.repositoryId, plan.repo.projectId);
        if (plan.expires <= Date.now() || fresh.identity !== plan.repo.identity || fresh.busy.has(branch) ||
            !sameMerge(remote, current, head)) {
          results.push({ id, path, status: "skipped", message: "仓库、任务或合并状态已变化" });
          continue;
        }
        const recovery = await retireBranch(fresh.root, branch, head);
        results.push(recovery ? { id, path, status: "success", message: "已删除本地分支，可从 " + recovery + " 恢复" }
          : { id, path, status: "skipped", message: "分支已变化或被占用" });
      } catch {
        results.push({ id, path, status: "failed", message: "分支核验或清理失败，请刷新确认" });
      }
    }
    return { results };
  }

  return { preview, execute };
}
