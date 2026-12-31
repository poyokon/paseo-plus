import type { RpcInput } from "@getpaseo/plugin";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  designSettings, ruleSchema, type applyProposal, type discardProposal, type refineProposal, type Rule,
} from "../../shared/design-inbox";
import { writeTextAtomic } from "../data-dir";
import { mask } from "../insights/privacy";
import { generate, readable, type DesignAI } from "./completion";
import type { InboxStore } from "./store";

async function absent<T>(operation: Promise<T>) {
  try { return await operation; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function resolveTarget(target: string) {
  designSettings.shape.target.parse(target);
  const path = target.startsWith("~/") ? join(homedir(), target.slice(2)) : target;
  const info = await absent(lstat(path));
  if (info && !info.isFile()) throw new Error("规范库必须为普通文件");
  let ancestor = dirname(path);
  while (!(await absent(lstat(ancestor)))) ancestor = dirname(ancestor);
  let dir = await realpath(ancestor);
  for (;;) {
    const git = join(dir, ".git");
    const marker = await absent(lstat(git));
    if (marker) {
      const repo = marker.isDirectory() ? git : resolve(dir, (await readFile(git, "utf8")).trim().replace(/^gitdir: /, ""));
      const head = await readFile(join(repo, "HEAD"), "utf8");
      if (head.trim() === "ref: refs/heads/main") throw new Error("不可写入 Git main 工作树");
    }
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return path;
}

async function upsert(target: string, draft: Rule) {
  const path = await resolveTarget(target);
  const original = await absent(readFile(path, "utf8")) ?? "";
  const lines = original.split("\n");
  const ids = new Set<string>();
  let index = -1;
  for (const [i, line] of lines.entries()) {
    if (!line && i === lines.length - 1) continue;
    let rule: Rule;
    try { rule = ruleSchema.parse(JSON.parse(line)); }
    catch { throw new Error(`规范库第 ${i + 1} 行格式无效，原文件未更改`); }
    if (ids.has(rule.id)) throw new Error("规范库存在重复 ID，原文件未更改");
    ids.add(rule.id);
    if (rule.id === draft.id) index = i;
  }
  const next = JSON.stringify(ruleSchema.parse(draft));
  if (index >= 0) lines[index] = next;
  else if (!lines.at(-1)) lines[lines.length - 1] = next;
  else lines.push(next);
  const content = lines.join("\n").replace(/\n?$/, "\n");
  if (content !== original) await writeTextAtomic(path, content);
}

async function revise(ai: DesignAI, draft: Rule, feedback: string) {
  const result = await generate(ai,
    "你是设计评审员，按 feedback 的意图联动修订完整规范，保持原 id 和无关约束。使标题、适用端、组件、严重级别、正反例、执行方式和毕业条件一致，给出可执行的检查方法。",
    { draft, feedback: mask(feedback.trim()) }, ruleSchema, AbortSignal.timeout(40000));
  const next = ruleSchema.parse({ ...result, id: draft.id });
  if (JSON.stringify(next) === JSON.stringify(draft)) throw new Error("反馈未产生变化，请换一种描述");
  if (![next.title, next.dont, next.do, next.graduation_hint].every(readable)) throw new Error("AI 改写内容不符合中文规范，请重试");
  return next;
}

export function proposalActions(store: InboxStore, ai: DesignAI) {
  return {
    apply(input: RpcInput<typeof applyProposal>) {
      return store.edit(input, "applied", async (item, state) => {
        if (input.target !== state.settings.target) throw new Error("规范库路径已变更，请重新核对");
        if (item.source.kind === "factory-rework" && (!item.refined || !item.diffSummary.trim())) throw new Error("请先通过 AI 提炼工单");
        await upsert(state.settings.target, item.draft);
        item.appliedAt = new Date().toISOString();
        item.appliedPath = state.settings.target;
      });
    },
    discard(input: RpcInput<typeof discardProposal>) {
      return store.edit(input, "discarded", (item, state) => {
        if (!state.suppressed.includes(item.fingerprint)) state.suppressed.push(item.fingerprint);
      });
    },
    async refine(input: RpcInput<typeof refineProposal>) {
      if ("restore" in input) {
        return store.edit(input, "pending", item => {
          if (!item.previousDraft) throw new Error("没有可恢复的上一版");
          item.draft = item.previousDraft;
          delete item.previousDraft;
          item.refined = item.previousRefined;
          delete item.previousRefined;
        });
      }
      const current = (await store.list()).items.find(item => item.id === input.id);
      if (!current || current.status !== "pending" || current.revision !== input.revision) throw new Error("提案已变更，请重新核对");
      const revised = await revise(ai, current.draft, input.feedback);
      return store.edit(input, "pending", item => {
        item.previousRefined = !!item.refined;
        item.refined = true;
        item.previousDraft = item.draft;
        item.draft = revised;
      });
    },
  };
}
