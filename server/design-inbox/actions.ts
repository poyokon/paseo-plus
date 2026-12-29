import type { RpcInput } from "@getpaseo/plugin";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  designSettings, ruleSchema, type applyProposal, type discardProposal, type refineProposal, type Rule,
} from "../../shared/design-inbox";
import { writeTextAtomic } from "../data-dir";
import { mask } from "../insights/privacy";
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

export function analyzeFeedback(draft: Rule, input: string): Rule {
  const feedback = mask(input.trim());
  const next = { ...draft };
  const rename = feedback.match(/^标题(?:改为|改成|[:：])\s*(.+)$/);
  const replacement = feedback.match(/^(?:把|将)?[“「"]?(.+?)[”」"]?(?:改为|改成|替换为)[“「"]?(.+?)[”」"]?$/);
  if (rename) next.title = rename[1];
  else if (replacement && [draft.title, draft.do, draft.dont].some(value => value.includes(replacement[1]))) {
    for (const key of ["title", "do", "dont"] as const) next[key] = draft[key].replaceAll(replacement[1], () => replacement[2]);
  } else if (/^(?:不要|禁止|避免|DON'T)/i.test(feedback)) {
    next.dont = feedback;
  } else {
    const instruction = feedback.replace(/^(?:请|建议|改为|改成|DO[:：])\s*/i, "");
    if (!instruction) throw new Error("请补充具体的改进要求");
    next.do = /^(?:改为|改成|DO[:：])/i.test(feedback) ? instruction : `${instruction.replace(/[。！]$/, "")}。${draft.do}`;
  }
  if (JSON.stringify(next) === JSON.stringify(draft)) throw new Error("反馈未产生变化，请换一种描述");
  return ruleSchema.parse(next);
}

export function proposalActions(store: InboxStore, analyze = analyzeFeedback) {
  return {
    apply(input: RpcInput<typeof applyProposal>) {
      return store.edit(input, "applied", async (item, state) => {
        if (input.target !== state.settings.target) throw new Error("规范库路径已变更，请重新核对");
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
    refine(input: RpcInput<typeof refineProposal>) {
      return store.edit(input, "pending", item => {
        if ("restore" in input) {
          if (!item.previousDraft) throw new Error("没有可恢复的上一版");
          item.draft = item.previousDraft;
          delete item.previousDraft;
        } else {
          const revised = analyze({ ...item.draft }, input.feedback);
          item.previousDraft = item.draft;
          item.draft = revised;
        }
      });
    },
  };
}
