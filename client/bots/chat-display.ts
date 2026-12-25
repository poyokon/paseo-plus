import { decisionTable } from "../../shared/quick-choices";
import type { z } from "zod";
import type { botChatDisplaySettings } from "../../shared/bots";

export type ChatDisplay = z.output<typeof botChatDisplaySettings.schema>["mode"];
export type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  imageCount?: number;
  pending?: boolean;
  messageId?: string;
  clientMessageId?: string;
  delivery?: "发送中…" | "等待同步" | "待核对";
  tool?: { name: string; label: string; status: "running" | "completed" | "failed" | "canceled" };
  group?: { expanded: boolean; toggle(): void };
};

const labels = new Map(Object.entries({
  fetch: "获取网页", sub_agent: "子代理", plan: "制定计划", worktree_setup: "配置工作树",
  terminal: "终端", exec: "执行命令", command: "执行命令", web: "网络查询", open: "打开页面",
  webfetch: "获取网页", websearch: "搜索网页", multiedit: "批量编辑", todowrite: "更新待办",
  list_directory: "列出目录", search_files: "搜索文件", file_read: "读取文件", file_write: "写入文件",
  shell: "执行命令", bash: "执行命令", exec_command: "执行命令", run_command: "执行命令",
  write_stdin: "终端交互", read_file: "读取文件", read: "读取文件", write: "写入文件",
  write_file: "写入文件", edit: "编辑文件", edit_file: "编辑文件", apply_patch: "应用补丁",
  search: "搜索", grep: "搜索内容", glob: "查找文件", list_dir: "列出目录", list_files: "列出文件",
  web_search: "搜索网页", web_fetch: "获取网页", view_image: "查看图片", update_plan: "更新计划",
  list_models: "查看模型列表", list_profiles: "查看预设列表", inspect_provider: "检查服务商",
  list_agents: "查看会话列表", get_agent_status: "查看会话状态", get_agent_activity: "查看会话动态",
  create_agent: "创建会话", send_agent_prompt: "发送会话指令", list_workspaces: "查看工作区列表",
  inspect_workspace: "检查工作区", create_workspace: "创建工作区", list_hosts: "查看宿主",
  factory_autopilot_status: "查询工厂状态", factory_list_docker_envs: "查看工厂环境",
  factory_launch_autopilot: "启动工厂任务", factory_control: "控制工厂任务",
  browser_snapshot: "查看网页结构", browser_screenshot: "截取网页", browser_click: "点击网页",
  memory_search: "搜索记忆", memory_read: "读取记忆", memory_upsert: "更新记忆",
}));

export function toolMessage(id: string, name: string, status: NonNullable<ChatMessage["tool"]>["status"],
  kind?: string, exitCode?: number | null): ChatMessage {
  const key = name.toLowerCase().replace(/^functions\./, "").replace(/^mcp__.+?__/, "").replace(/^paseo(?:__|\.)/, "");
  const label = labels.get(key) ?? labels.get(kind ?? "") ?? name;
  if (status === "completed" && exitCode != null && exitCode !== 0) status = "failed";
  const result = { running: "执行中", completed: "已完成", failed: "失败", canceled: "已取消" }[status];
  const detail = [label === name ? "" : name, exitCode == null ? "" : "退出码 " + exitCode].filter(Boolean);
  return { id, role: "tool", tool: { name, label, status }, pending: status === "running",
    text: [label + " · " + result, ...detail].join("\n") };
}

export function displayMessages(messages: readonly ChatMessage[], mode: ChatDisplay, active: boolean,
  expanded: ReadonlySet<string>, toggle: (id: string) => void): ChatMessage[] {
  if (mode === "full" || mode === "native") return [...messages];
  const rows: ChatMessage[] = [];
  function group(items: readonly ChatMessage[], turn?: string) {
    const hidden = items.filter(item => item.tool?.status === "completed" ||
      (turn && item.role === "assistant" && !item.pending && !/(?:\x60{3,}|~{3,})\s*(?:choices|factory|reply)/i.test(item.text) && !decisionTable(item.text)));
    if (!hidden.length || (!turn && hidden.length < 2)) {
      for (const item of items) rows.push(item);
      return;
    }
    const counts = new Map<string, number>();
    let calls = 0;
    for (const item of hidden) {
      if (!item.tool) continue;
      counts.set(item.tool.label, (counts.get(item.tool.label) ?? 0) + 1);
      calls++;
    }
    const total = [...counts].map(([label, n]) => n > 1 ? label + " ×" + n : label).join("、");
    const id = turn ? "turn:" + turn : "calls:" + items[0].id;
    const open = expanded.has(id);
    const prefix = turn ? "本轮过程" : "工具调用";
    const notes = hidden.length - calls;
    const text = [prefix, calls ? calls + " 次" : "", notes ? notes + " 条消息" : "", total].filter(Boolean).join(" · ");
    rows.push({ id, role: "tool", text, group: { expanded: open, toggle: () => toggle(id) } });
    const folded = new Set(hidden);
    for (const item of items) if (open || !folded.has(item)) rows.push(item);
  }
  function tools(from: number, to: number) {
    while (from < to) {
      if (!messages[from].tool) { rows.push(messages[from++]); continue; }
      const first = from++;
      while (from < to && messages[from].tool) from++;
      group(messages.slice(first, from));
    }
  }
  if (mode === "collapseToolCalls") tools(0, messages.length);
  else {
    let start = 0;
    for (let i = 0; i <= messages.length; i++) {
      if (i !== messages.length && messages[i].role !== "user") continue;
      const trigger = messages[start - 1];
      let final = i - 1;
      while (final >= start && messages[final].role !== "assistant") final--;
      if (!trigger || final < start || (i === messages.length && (active || messages[final].pending))) {
        tools(start, i);
      } else {
        while (final > start && messages[final].messageId && messages[final - 1].role === "assistant" &&
          messages[final - 1].messageId === messages[final].messageId) final--;
        group(messages.slice(start, final), trigger.id);
        tools(final, i);
      }
      if (i < messages.length) rows.push(messages[i]);
      start = i + 1;
    }
  }
  return rows;
}
