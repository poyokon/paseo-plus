import { createHash } from "node:crypto";
import type { FactoryCommandReceipt, FactoryRun } from "../../shared/factory";
import { issueReport, queryReport } from "../../shared/factory-report";

const controls = { 暂停: "pause", 继续: "resume", 重试: "retry_stage", 取消: "cancel" } as const;
export type Intervention = { action: "scope" | "specialist" | "retest" | "hold" | "redirect"; detail: string; findings: string[] };
type Intent =
  | Intervention
  | { action: "start"; factoryName?: string; requirement: string }
  | { action: "supplement"; detail: string }
  | { action: typeof controls[keyof typeof controls] }
  | { action: "reply"; text: string };

export function isReportQuery(text: string) {
  return !/^(?:启动|补充|工厂名称|Factory name)[：:]/.test(text) &&
      /^(?:看板|状态|进度|查询|帮助|汇报|主管汇报|返工情况|问题变化|值得继续吗|团队|各岗位|所有岗位)$|[?？]|^(?:现在|目前|谁|什么|怎么|为什么|请问|查看|查询)|(?:在做什么|做了什么|进度如何|工作情况)/u.test(text);
}

export function parseCommand(text: string, run?: FactoryRun): Intent {
  if (run && !/[?？]|吗[。！]?$/.test(text)) {
    const phrase = text.replace(/^请/, "").replace(/[。！]$/, "");
    const plan = (action: Intervention["action"], detail: string, findings: string[] = []): Intervention => ({ action, detail, findings });
    if (/^(?:先)?(?:停一下|暂停一下|暂停)(?:[，, ]*我看看效果)?$/.test(phrase)) return { action: "pause" };
    if (/^(?:先别继续|暂缓)(?:[，, ]*等我决定)?$/.test(phrase)) return plan("hold", "暂缓，等待管理决定");
    if (/^(?:让)?架构(?:先)?(?:分析一下|专项复核|复核一下)$/.test(phrase)) return plan("specialist", "架构只读专项复核，完成后待决");
    const swap = /^换(?:个|一个)测试(?:重新检查|复测)(?:[：:](.+))?$/.exec(phrase);
    if (swap) return plan("retest", swap[1]?.trim() ?? "");
    const change = /^(下一轮(?:补上|补充|增加)|现在就按新的要求改|立即修改)(?:这个要求)?[：: ]*(.*)$/s.exec(phrase);
    if (change) {
      const detail = change[2].trim();
      if (!detail || /^(这个|这个要求|新要求)$/.test(detail)) return { action: "reply", text: "请在指令后写明具体要求，未更改任务。" };
      return change[1].startsWith("下一轮") ? { action: "supplement", detail } : plan("redirect", detail);
    }
    if (phrase.startsWith("只修")) {
      const report = issueReport(run);
      const numbers = /^只修[：: ]*第?(\d+(?:[、,， ]+\d+)*)(?:项|个问题)?$/.exec(phrase);
      const ids = numbers ? numbers[1].split(/[、,， ]+/).map(Number) :
        phrase === "只修这两个问题" && report.items.length === 2 ? [1, 2] : [];
      const selected = [...new Set(ids)].map(i => report.items[i - 1]);
      if (!selected.length || selected.some(v => !v)) return { action: "reply", text: "请按编号指定，例如「只修第1、3项」。\n" + report.text };
      return plan("scope", "仅修复：" + selected.join("、"), selected);
    }
  }
  if (isReportQuery(text)) {
    if (!run) return { action: "reply", text: "本会话尚未启动任务。发送「启动：任务需求」并确认即可开始。" };
    return { action: "reply", text: queryReport(run, text) };
  }
  if (!run) {
    const named = /^(?:工厂名称|Factory name)[：:]([^\r\n]{1,48})\r?\n([\s\S]+)$/.exec(text);
    const requirement = (named?.[2] ?? /^启动[：:]([\s\S]+)$/.exec(text)?.[1])?.trim();
    if (requirement) return { action: "start", factoryName: named?.[1].trim(), requirement };
    return { action: "reply", text: "请发送「启动：任务需求」或从工厂看板启动。查询请发送「状态」。" };
  }
  if (Object.hasOwn(controls, text)) return { action: controls[text as keyof typeof controls] };
  const detail = /^补充[：:]([\s\S]+)$/.exec(text)?.[1].trim();
  if (detail) return { action: "supplement", detail };
  return { action: "reply", text: "未更改任务。可发送「状态」「暂停」「继续」「重试」「取消」或「补充：内容」。门禁请使用审批卡。" };
}

export function commandId(agentId: string, messageId: string) {
  return createHash("sha256").update(JSON.stringify([agentId, messageId])).digest("hex");
}

export function alreadyApplied(run: FactoryRun, command: FactoryCommandReceipt) {
  const previous = run.history.find(entry => entry.command?.id === command.id)?.command;
  if (!previous) return false;
  if (previous.action !== command.action || previous.source !== command.source) throw new Error("指令标识冲突");
  return true;
}
