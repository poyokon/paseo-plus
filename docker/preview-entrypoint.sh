#!/bin/sh
set -eu

HOME_DIR="${HOME:-/home/paseo}"
PASEO_DIR="${PASEO_HOME:-${HOME_DIR}/.paseo}"
SETTINGS_DIR="${PASEO_DIR}/plugin-settings/paseo-plus"
DATA_DIR="${PASEO_PLUS_DATA_DIR:-${HOME_DIR}/.paseo-plus}"

mkdir -p "$PASEO_DIR" "$SETTINGS_DIR" "$DATA_DIR"

HOME_DIR="$HOME_DIR" PASEO_DIR="$PASEO_DIR" SETTINGS_DIR="$SETTINGS_DIR" DATA_DIR="$DATA_DIR" node <<'EOF'
const fs = require("node:fs");
const path = require("node:path");

const paseoDir = process.env.PASEO_DIR;
const settingsDir = process.env.SETTINGS_DIR;
const dataDir = process.env.DATA_DIR;

const configPath = path.join(paseoDir, "config.json");
if (!fs.existsSync(configPath)) {
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({
      version: 1,
      daemon: {
        relay: {
          enabled: false,
        },
      },
      features: {
        dictation: {
          enabled: false,
        },
        voiceMode: {
          enabled: false,
        },
      },
      pluginsEnabled: true,
      plugins: {
        "paseo-plus": {
          source: "directory",
          path: "/workspace",
          enabled: true,
        },
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

const serverIdPath = path.join(paseoDir, "server-id");
if (!fs.existsSync(serverIdPath)) {
  fs.writeFileSync(serverIdPath, "srv_paseopreview\n", { encoding: "utf8", mode: 0o600 });
}

const botsPath = path.join(dataDir, "bots.json");
if (process.env.PREVIEW_MODE === "true" && !fs.existsSync(botsPath)) {
  const now = new Date().toISOString();
  const sample = (id, name, roleTitle, pinned, kind, value, accent) => ({
    id, name, roleTitle, pinned, avatar: { kind, value, accent },
    persona: { systemPrompt: "你是一名" + roleTitle + "。", tone: "简洁清晰" },
    runtime: { provider: "codex", model: "gpt-5" },
    scope: { mode: "home_only", projectIds: [] },
    createdAt: now, updatedAt: now,
  });
  const bots = [
    sample("preview-review", "小禾", "代码评审助手", true, "icon", "Sparkles", "#2563EB"),
    sample("preview-docs", "墨墨", "文档编辑", true, "emoji", "✍️", "#0F766E"),
    sample("preview-qa", "QA", "测试工程师", false, "monogram", "QA", "#9333EA"),
    sample("preview-plan", "星野", "项目规划助手", false, "icon", "Star", "#B45309"),
  ];
  fs.writeFileSync(botsPath, JSON.stringify({ version: 1, bots }), { flag: "wx", mode: 0o600 });
}

if (process.env.PREVIEW_MODE === "true") {
  const inboxPath = path.join(dataDir, "design-inbox.json");
  let inbox;
  try {
    inbox = JSON.parse(fs.readFileSync(inboxPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      inbox = { version: 1, items: [], suppressed: [], radar: {},
        settings: { enabled: true, intervalHours: 24, target: "~/.agents/skills/frontend-design/references/anti-patterns.jsonl" } };
    } else {
      console.warn("[preview] existing design inbox left untouched");
    }
  }
  if (inbox?.version === 1 && Array.isArray(inbox.items) && !inbox.items.length &&
    Array.isArray(inbox.suppressed) && inbox.settings?.target && inbox.radar) {
    const sample = (key, hours, status, diffSummary, fields, previous) => {
      const id = "ap-preview-" + key;
      const createdAt = new Date(Date.now() - hours * 3600000).toISOString();
      const draft = { id, category: "layout", severity: "P1", platforms: ["web"], components: ["panel"],
        enforcement: "gate3_visual", ...fields };
      return {
        id, fingerprint: id, createdAt, status, revision: previous || status !== "pending" ? 1 : 0,
        source: { kind: "factory-rework", runId: "示例 " + key }, diffSummary, draft,
        ...(previous && { previousDraft: { ...draft, ...previous } }),
        ...(status === "applied" && { appliedAt: createdAt, appliedPath: inbox.settings.target }),
      };
    };
    const contrast = sample("01", 1, "pending",
      "浅灰色的辅助文字在深色背景上容易失去对比度。让文字颜色跟随所在表面变化，用户在两种主题下都能读清日期和状态。", {
        title: "让辅助文字在深浅主题下都清晰可读", category: "a11y", components: ["label"], platforms: ["all"],
        dont: "给所有辅助文字套用同一个浅灰色，或仅靠降低透明度来区分信息层级。",
        do: "从当前主题选取文字颜色，在实际背景上检查普通文字的对比度至少为 4.5:1。",
        graduation_hint: "分别检查默认态和选中态，覆盖浅色与深色主题。",
      }, { title: "提高辅助文字的对比度", do: "在两种主题下检查辅助文字是否清晰。" });
    contrast.source = { kind: "external-radar", name: "WAI · 示例", sourceUrl: "https://www.w3.org/WAI/WCAG22/quickref/" };
    const discarded = sample("05", 96, "discarded", "标题层级已经由共享样式统一定义，这条建议与现有规则重复。", {
      title: "用字号和字重区分标题层级", category: "hierarchy", severity: "P2",
      dont: "每个区块都使用最大字号。", do: "仅页面标题使用最高级字号。", graduation_hint: "检查各级标题的样式令牌。",
    });
    inbox.items = [
      contrast,
      sample("02", 4, "pending", "窄屏下路径会挤占操作区。优先保留文件名和常用操作，让用户不必横向滚动。", {
        title: "长路径为主要操作留出空间", platforms: ["mobile", "web"], components: ["toolbar"],
        dont: "让完整路径撑宽工具栏，把保存按钮挤出屏幕。", do: "允许路径所在列收缩，省略中间目录并保留文件名。",
        graduation_hint: "在窄屏验证 scrollWidth <= clientWidth。", enforcement: "gate2_static",
      }, { do: "空间不足时缩短路径。" }),
      sample("03", 14, "pending", "紧邻的保存和删除按钮容易引发误触。分开两个操作，并在删除前让用户核对对象。", {
        title: "将删除操作与保存按钮分区", category: "interaction", severity: "P0", components: ["button"],
        dont: "将删除按钮紧贴保存按钮。", do: "将删除入口移到操作栏另一端，并在确认条中标明对象。",
        graduation_hint: "确认取消操作不会改变数据。",
      }),
      sample("04", 48, "applied", "弹窗关闭后，键盘用户需要从原来的位置继续操作。", {
        title: "关闭弹窗后恢复键盘焦点", category: "a11y", components: ["dialog"],
        dont: "关闭后把焦点移回页面顶部。", do: "将焦点还给打开弹窗的按钮。", graduation_hint: "用键盘完成一次打开和关闭。",
      }),
      discarded,
    ].filter(item => item.status === "discarded" || !inbox.suppressed.includes(item.fingerprint));
    if (!inbox.suppressed.includes(discarded.fingerprint)) inbox.suppressed.push(discarded.fingerprint);
    const temporary = inboxPath + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(inbox), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, inboxPath);
  }
}

const todosPath = path.join(dataDir, "todos.json");
if (process.env.PREVIEW_MODE === "true" && !fs.existsSync(todosPath)) {
  const stamp = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const sample = (id, minutes, title, note, fields = {}) => ({
    id, title, note, createdAt: stamp(minutes), updatedAt: stamp(minutes), pinned: false,
    status: "open", source: { kind: "manual" }, summary: "", excerpt: "", ...fields,
  });
  const legacy = ["助手：```reply", JSON.stringify({
    title: "回归结果", summary: "宽屏检查通过",
    sections: [{ title: "后续验证", items: ["深色模式", "窄屏换行"] }],
  }), "```", "```choices", JSON.stringify({ options: [{ label: "继续验证" }, { label: "暂缓" }] }), "```"].join("\n");
  const todos = [
    sample("dashboard", 3, "核对观测台的移动端布局", "优先复查 375px 宽度", {
      pinned: true, source: { kind: "workspace", projectId: "demo", projectName: "Paseo Plus", branch: "feat/dashboard", workspaceId: "archived-example" },
      summary: "当前进展：已统一统计卡片样式，宽屏检查通过。\n下一步：检查小屏换行和深色对比度。", excerpt: legacy,
    }),
    sample("release", 24, "整理本周发布说明", "汇总体验修复，补充升级提醒。"),
    sample("search", 135, "复核搜索与筛选组合", "", {
      source: { kind: "workspace", projectId: "demo", projectName: "工作台" },
      summary: "助手：```reply\n" + JSON.stringify({ title: "已完成搜索索引更新", sections: [
        { title: "下一步", body: "按来源和状态交叉筛选，确认置顶顺序。", items: ["中文关键词", "空结果重置", "已完成列表"] },
      ] }) + "\n```", excerpt: "用户：请核对几种组合筛选。\n" + legacy,
    }),
    sample("guide", 1600, "更新机器人使用指南", "示例已补齐。", { status: "done" }),
  ];
  fs.writeFileSync(todosPath, JSON.stringify({ version: 1, todos }), { flag: "wx", mode: 0o600 });
}

const targets = [
  { backend: "antigravity-cli", model: "demo-pro-alpha", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "antigravity-cli", model: "demo-fast-beta", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "antigravity-cli", model: "demo-opus-gamma", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "antigravity-cli", model: "demo-sonnet-delta", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "codex-cli", model: "demo-codex-epsilon", effort: "low", enabled: true, sessionProvider: "" },
  { backend: "codex-cli", model: "demo-codex-zeta", effort: "low", enabled: true, sessionProvider: "" },
];

const settingsPath = path.join(settingsDir, "session-fingerprint.json");
if (!fs.existsSync(settingsPath)) {
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify({
      version: 1,
      values: {
        enabled: false,
        intervalMinutes: 30,
        baselineRounds: 5,
        confirmRounds: 2,
        pillMode: "drift",
        targets,
      },
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

const probesPath = path.join(dataDir, "fingerprint-probes.json");
if (!fs.existsSync(probesPath)) {
  const blockSizes = [355, 16, 16, 16, 16, 10];
  const makeSample = (targetIndex, roundIndex) => {
    const out = [];
    let state = ((targetIndex + 1) * 1009 + (roundIndex + 1) * 97) >>> 0;
    const next = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 0xffffffff;
    };
    for (let b = 0; b < blockSizes.length; b++) {
      const size = blockSizes[b];
      const raw = [];
      let sumSq = 0;
      for (let i = 0; i < size; i++) {
        const base = 0.4 + (((targetIndex + 1) * 37 + b * 13 + i * 7) % 100) / 100;
        const val = base + next() * 0.08;
        raw.push(val);
        sumSq += val * val;
      }
      const scale = Math.sqrt(sumSq);
      for (const val of raw) out.push(val / scale);
    }
    return out;
  };

  const now = Date.now();
  const stepMs = 30 * 60 * 1000;
  const patterns = [
    Array.from({ length: 48 }, (_, i) => (i === 5 ? "e" : i === 18 ? "w" : "n")),
    Array.from({ length: 48 }, (_, i) => (i === 0 ? "d" : i === 1 ? "w" : "n")),
    Array.from({ length: 48 }, () => "n"),
    Array.from({ length: 36 }, (_, i) => (i === 12 ? "e" : "n")),
    Array.from({ length: 48 }, (_, i) => (i % 15 === 4 ? "w" : "n")),
    Array.from({ length: 18 }, (_, i) => (i === 0 ? "e" : "n")),
  ];

  const entries = {};
  targets.forEach((target, idx) => {
    const key = JSON.stringify([target.backend, target.model, target.effort]);
    const samples = Array.from({ length: 5 }, (_, r) => makeSample(idx, r));
    const history = patterns[idx].map((code, i) => {
      const at = now - i * stepMs;
      if (code === "n") {
        return { status: "normal", at, distance: Number((0.18 + (i % 7) * 0.04).toFixed(4)), closestTarget: null, error: null };
      }
      if (code === "w") {
        return {
          status: "warn",
          at,
          distance: 0.89,
          closestTarget: { target: { backend: "antigravity-cli", model: "demo-fast-beta", effort: "low" }, distance: 0.78 },
          error: null,
        };
      }
      if (code === "d") {
        return {
          status: "drift",
          at,
          distance: 1.34,
          closestTarget: { target: { backend: "antigravity-cli", model: "demo-sonnet-delta", effort: "low" }, distance: 0.51 },
          error: null,
        };
      }
      return { status: "error", at, distance: null, closestTarget: null, error: i % 2 === 0 ? "backend" : "insufficient" };
    });
    entries[key] = { samples, history };
  });

  fs.writeFileSync(probesPath, `${JSON.stringify({ entries })}\n`, { encoding: "utf8", mode: 0o600 });
}
EOF

if [ "$(id -u)" = "0" ]; then
  chown -R paseo:paseo "$PASEO_DIR" "$DATA_DIR"
fi

if [ "$#" -eq 0 ]; then
  (
    (
      set +e
    run_paseo() {
      if [ "$(id -u)" = "0" ] && command -v gosu >/dev/null 2>&1; then
        HOME="$HOME_DIR" gosu paseo paseo --home "$PASEO_DIR" "$@"
      else
        HOME="$HOME_DIR" paseo --home "$PASEO_DIR" "$@"
      fi
    }
    seed_sidebar_workspaces() {
      project_id="$(run_paseo project ls --json 2>/dev/null | node -e '
        const projects = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        if (!Array.isArray(projects)) process.exit(1);
        const project = projects.find((entry) => entry.path === "/workspace");
        if (project?.projectId) process.stdout.write(project.projectId);
      ' 2>/dev/null)" || return 1
      [ -n "$project_id" ] || return 1
      workspaces="$(run_paseo workspace ls --background --json 2>/dev/null)" || return 1
      while IFS='|' read -r fixture_dir fixture_title; do
        fixture_path="/workspace/$fixture_dir"
        printf '%s' "$workspaces" | node -e '
          try {
            const rows = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            if (!Array.isArray(rows) || rows.some((row) => typeof row?.cwd !== "string")) process.exit(2);
            process.exit(rows.some((row) => row.cwd === process.argv[1]) ? 0 : 1);
          } catch {
            process.exit(2);
          }
        ' "$fixture_path"
        case "$?" in
          0) continue ;;
          1)
            if run_paseo workspace create --isolation local --path "$fixture_path" \
              --project "$project_id" --title "$fixture_title" --no-background >/dev/null 2>&1; then
              echo "[preview] created sidebar sample $fixture_dir" >&2
            else
              echo "[preview] could not create sidebar sample $fixture_dir" >&2
            fi
            ;;
          *) return 1 ;;
        esac
      done <<'SIDEBAR_FIXTURES'
client|工厂｜工厂修复 4/4：界面状态与历史归属
server|工厂｜多 Bot 长期助理 Phase 1：实体底座、多项目作用域与会话状态
shared|工厂｜自定义标签展示样例
SIDEBAR_FIXTURES
    }
    label_sidebar_workspaces() {
      [ -f "$PASEO_DIR/local-credential" ] || return 0
      PASEO_DIR="$PASEO_DIR" node --input-type=module - "$project_id" >/dev/null 2>&1 <<'SIDEBAR_LABELS'
import { readFileSync } from "node:fs";
import { join } from "node:path";

const token = readFileSync(join(process.env.PASEO_DIR, "local-credential"), "utf8").trim();
if (!token) process.exit(0);

const { createPaseoClient } = await import("/opt/paseo/packages/client/dist/index.js");
const client = createPaseoClient({
  url: "ws://127.0.0.1:6767/ws",
  auth: { kind: "localCredential", token },
  connectTimeoutMs: 5000,
  reconnect: { enabled: false },
});
const pending = new Map([
  ["/workspace/client", ["软件工厂"]],
  ["/workspace/server", ["软件工厂", "前端"]],
  ["/workspace/shared", ["这是一个非常长的自定义工作区标签示例"]],
]);

try {
  await client.connect();
  const projectId = process.argv[2];
  let cursor;
  do {
    const { entries, pageInfo } = await client.workspaces.list({
      filter: { projectId },
      page: { limit: 100, cursor },
    });
    for (const workspace of entries) {
      const labels = pending.get(workspace.workspaceDirectory);
      if (workspace.projectId !== projectId || !labels) continue;
      const handle = client.workspaces.ref(workspace.id);
      for (const label of labels) {
        await handle.setLabel(label, { assigned: true });
      }
      pending.delete(workspace.workspaceDirectory);
    }
    cursor = pageInfo.nextCursor;
  } while (pending.size && cursor);
  if (pending.size) process.exitCode = 1;
} finally {
  await client.close();
}
SIDEBAR_LABELS
    }
    if node -e '
      const deadline = Date.now() + 30000;
      (async () => {
        while (Date.now() < deadline) {
          try {
            const res = await fetch("http://127.0.0.1:6767/api/health", { signal: AbortSignal.timeout(2000) });
            if (res.status === 200) process.exit(0);
          } catch {}
          await new Promise((r) => setTimeout(r, 1000));
        }
        process.exit(1);
      })();
    ' >/dev/null 2>&1; then
      attempt=0
      while [ "$attempt" -lt 10 ]; do
        projects="$(run_paseo project ls --json 2>/dev/null | tr -d "[:space:]" || true)"
        if [ "$projects" = "[]" ]; then
          if run_paseo project create /workspace >/dev/null 2>&1; then
            echo "[preview] registered default project /workspace" >&2
          fi
          break
        fi
        case "$projects" in
          \[*\]) break ;;
        esac
        attempt=$((attempt + 1))
        sleep 1
      done
      if [ "${PREVIEW_MODE:-}" = "true" ]; then
        if seed_sidebar_workspaces; then
          label_sidebar_workspaces || echo "[preview] could not label sidebar samples" >&2
        else
          echo "[preview] could not initialize sidebar samples" >&2
        fi
      fi
    fi
    exit 0
    ) </dev/null &
  )
fi

exec /usr/local/bin/paseo-docker-entrypoint "$@"
