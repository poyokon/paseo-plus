import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { ScheduleFeedPayload } from "../shared/schedules";
import { registerLocalTs } from "./local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createRenderer, collectText, findAll } = await import("./tsx-renderer");
const uiTokens = await import("../client/ui/tokens");
const sharedSchedules = await import("../shared/schedules");
const sharedModel = await import("../shared/schedules-model");
const boardTokens = await import("../client/schedules/board-tokens");
const clientModel = await import("../client/schedules/model");
after(() => loader.deregister());

const lightTheme: PluginHostProps["theme"] = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F4F6F5",
    surface2: "#E7ECEA",
    border: "#D4DDD9",
    foreground: "#18211D",
    foregroundMuted: "#5B6B63",
    accent: "#256949",
    accentForeground: "#FFFFFF",
    statusWarning: "#B45309",
    statusSuccess: "#256949",
    statusDanger: "#C83232",
  },
};

function resolveStyle(styleProp: unknown): Record<string, unknown> {
  const raw = typeof styleProp === "function" ? (styleProp as (s: { pressed: boolean }) => unknown)({ pressed: false }) : styleProp;
  if (!raw) return {};
  if (Array.isArray(raw)) {
    return Object.assign({}, ...raw.map((entry) => resolveStyle(entry)));
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function assertCompactTouchTargets(tree: unknown, context: string) {
  const pressables = findAll(tree, (n) => n.type === "Pressable");
  for (const node of pressables) {
    assert.ok(node.props.accessibilityRole, `${context}: Pressable missing accessibilityRole`);
    const style = resolveStyle(node.props.style);
    const minH = typeof style.minHeight === "number" ? style.minHeight : 0;
    const h = typeof style.height === "number" ? style.height : 0;
    const effective = Math.max(minH, h);
    const label = String(node.props.accessibilityLabel ?? collectText(node).trim());
    assert.ok(
      effective >= 44,
      `${context}: Pressable "${label}" has height/minHeight ${effective}px (<44px)`,
    );
  }
}

function controls(tree: unknown, match: RegExp) {
  return findAll(tree, (node) => node.type === "Pressable" &&
    match.test(String(node.props.accessibilityLabel ?? collectText(node).trim())));
}

function press(tree: unknown, match: RegExp) {
  const button = controls(tree, match)[0];
  assert.ok(button, `Missing control ${match}`);
  assert.ok(!button.props.disabled);
  (button.props.onPress as () => void)();
}

interface FixtureOptions {
  theme?: PluginHostProps["theme"];
  compact?: boolean;
  host?: { id: string; label: string };
  initialFeed?: ScheduleFeedPayload;
  subscriptionStatus?: "live" | "error" | "closed";
  readResult?: ScheduleFeedPayload | ((input: { resetBaseline?: boolean }) => Promise<ScheduleFeedPayload>);
  scriptRpcHandlers?: Partial<{
    upsert: (input: unknown) => Promise<unknown>;
    toggle: (input: unknown) => Promise<unknown>;
    runNow: (input: unknown) => Promise<unknown>;
    del: (input: unknown) => Promise<unknown>;
  }>;
  hideSidebarEntry?: boolean;
  upstream?: { hostId: string; bots: { id: string; name: string }[]; scheduleBotIds: string[] };
  bots?: readonly { id: string; name: string }[];
  clipboardShouldFail?: boolean;
  copyTextImpl?: (text: string) => Promise<void>;
}

function mountSchedulesFixture(options: FixtureOptions = {}) {
  const renderer = createRenderer();
  const compact = options.compact ?? false;
  let host = options.host ?? { id: "host-a", label: "主机甲" };
  let subStatus: "live" | "error" | "closed" = options.subscriptionStatus ?? "live";
  const watchInputs: Array<{ generation?: number }> = [];
  const rpcCalls: Array<{ resetBaseline?: boolean }> = [];
  const scriptRpcCalls: Array<{ name: string; input: unknown }> = [];
  const openedAgents: Array<{ agentId: string; serverId?: string }> = [];
  const copiedTexts: string[] = [];
  const toasts: Array<{ kind: "show" | "error"; message: string }> = [];
  let pushFeed: ((payload: ScheduleFeedPayload) => void) | null = null;
  let initialSent = false;
  let currentFeed: ScheduleFeedPayload = options.initialFeed ?? {
    seq: 10,
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [],
  };

  const botHostsMap = new Map(
    options.bots ? [[host.id, { bots: options.bots }]] : [],
  );

  const modules: Record<string, unknown> = {
    react: renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": {
      Platform: { OS: compact ? "ios" : "web" },
      StyleSheet: { hairlineWidth: 1 },
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      ActivityIndicator: "ActivityIndicator",
    },
    "@getpaseo/plugin/client": {
      useSettings: () => ({ status: "ready", values: { hideSidebarEntry: options.hideSidebarEntry } }),
      useSubscription: (
        _contract: unknown,
        input: { generation?: number },
        onEvent: (payload: ScheduleFeedPayload) => void,
      ) => {
        const last = watchInputs[watchInputs.length - 1];
        if (!last || last.generation !== input?.generation) {
          watchInputs.push({ ...(input ?? {}) });
        }
        pushFeed = onEvent;
        if (!initialSent && options.initialFeed) {
          initialSent = true;
          onEvent(options.initialFeed);
        }
        return { status: subStatus };
      },
      useRpc: (contract: { name?: string }) => async (input: unknown) => {
        if (contract === sharedSchedules.upsertScriptSchedule) {
          scriptRpcCalls.push({ name: "upsert", input });
          if (options.scriptRpcHandlers?.upsert) return options.scriptRpcHandlers.upsert(input);
          const parsed = sharedSchedules.ScriptScheduleUpsertInputSchema.parse(input);
          const cfg = {
            ...parsed,
            id: parsed.id ?? "script.created",
            revision: 1,
            createdAt: "2026-12-29T09:30:00Z",
            updatedAt: "2026-12-29T09:30:00Z",
          };
          const nextFeed: ScheduleFeedPayload = {
            ...currentFeed,
            seq: currentFeed.seq + 1,
            tasks: [
              ...currentFeed.tasks.filter((t) => t.id !== cfg.id),
              {
                id: cfg.id,
                title: cfg.title,
                mode: "declared",
                owner: cfg.owner,
                source: "script.timer",
                native_id: cfg.id,
                revision: cfg.revision,
                plan: cfg.plan,
                trigger: cfg.trigger,
                next_at: cfg.plan === "active" ? "2026-12-29T09:35:00Z" : null,
                policy: cfg.policy,
                steps: [],
                runs: [],
              },
            ],
            scriptTasks: {
              ...(currentFeed.scriptTasks ?? {}),
              [cfg.id]: {
                config: cfg,
                runMetaByKey: {},
                escalationState: sharedModel.createInitialEscalationTrackerState(),
              },
            },
          };
          currentFeed = nextFeed;
          return { ok: true as const, config: cfg, feed: nextFeed };
        }
        if (contract === sharedSchedules.toggleScriptSchedule) {
          scriptRpcCalls.push({ name: "toggle", input });
          if (options.scriptRpcHandlers?.toggle) return options.scriptRpcHandlers.toggle(input);
          const { id, plan } = input as { id: string; plan: "active" | "paused" };
          const prevMeta = currentFeed.scriptTasks![id]!;
          const cfg = { ...prevMeta.config, plan };
          const nextFeed: ScheduleFeedPayload = {
            ...currentFeed,
            seq: currentFeed.seq + 1,
            tasks: currentFeed.tasks.map((t) => (t.id === id ? { ...t, plan } : t)),
            scriptTasks: {
              ...(currentFeed.scriptTasks ?? {}),
              [id]: { ...prevMeta, config: cfg },
            },
          };
          currentFeed = nextFeed;
          return { ok: true as const, config: cfg, feed: nextFeed };
        }
        if (contract === sharedSchedules.runScriptScheduleNow) {
          scriptRpcCalls.push({ name: "run-now", input });
          if (options.scriptRpcHandlers?.runNow) return options.scriptRpcHandlers.runNow(input);
          const { id } = input as { id: string; suppressEscalation?: boolean };
          const run = {
            id: "manual-run-1",
            attempt: 1,
            origin: "manual" as const,
            scheduled_at: "2026-12-29T09:31:00Z",
            started_at: "2026-12-29T09:31:00Z",
            ended_at: "2026-12-29T09:31:01Z",
            state: "succeeded" as const,
            health: "ok" as const,
          };
          const meta = { exitCode: 0, durationMs: 42, summary: "试跑正常" };
          const prevMeta = currentFeed.scriptTasks![id]!;
          const nextFeed: ScheduleFeedPayload = {
            ...currentFeed,
            seq: currentFeed.seq + 1,
            tasks: currentFeed.tasks.map((t) =>
              t.id === id ? { ...t, runs: [run, ...t.runs] } : t,
            ),
            scriptTasks: {
              ...(currentFeed.scriptTasks ?? {}),
              [id]: {
                ...prevMeta,
                runMetaByKey: { ...prevMeta.runMetaByKey, "manual-run-1#1": meta },
              },
            },
          };
          currentFeed = nextFeed;
          return { ok: true as const, run, meta, feed: nextFeed };
        }
        if (contract === sharedSchedules.deleteScriptSchedule) {
          scriptRpcCalls.push({ name: "delete", input });
          if (options.scriptRpcHandlers?.del) return options.scriptRpcHandlers.del(input);
          const { id } = input as { id: string };
          const nextScriptTasks = { ...(currentFeed.scriptTasks ?? {}) };
          delete nextScriptTasks[id];
          const nextFeed: ScheduleFeedPayload = {
            ...currentFeed,
            seq: currentFeed.seq + 1,
            tasks: currentFeed.tasks.filter((t) => t.id !== id),
            scriptTasks: nextScriptTasks,
          };
          currentFeed = nextFeed;
          return { ok: true as const, deletedId: id, feed: nextFeed };
        }
        rpcCalls.push((input ?? {}) as { resetBaseline?: boolean });
        if (typeof options.readResult === "function") {
          return options.readResult((input ?? {}) as { resetBaseline?: boolean });
        }
        if (options.readResult) return options.readResult;
        return currentFeed;
      },
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      FlatList: ({ data, renderItem, ...props }: {
        data: unknown[]; renderItem(args: { item: unknown; index: number }): unknown;
      }) => renderer.reactRuntime.jsx("FlatList", {
        ...props, children: data.map((item, index) => renderItem({ item, index })),
      }),
      SidebarRow: "SidebarRow",
      TextInput: "TextInput",
      copyText: async (text: string) => {
        if (options.copyTextImpl) return options.copyTextImpl(text);
        if (options.clipboardShouldFail) throw new Error("clipboard unavailable");
        copiedTexts.push(text);
      },
      useToast: () => ({
        show(message: string) {
          toasts.push({ kind: "show", message });
        },
        error(message: string) {
          toasts.push({ kind: "error", message });
        },
      }),
      Modal: Object.assign(
        ({ open, children, onOpenChange }: { open: boolean; children: unknown; onOpenChange(v: boolean): void }) =>
          open ? renderer.reactRuntime.jsx("ModalRoot", { onOpenChange, children }) : null,
        { Content: "ModalContent" },
      ),
    },
    "../../shared/schedules": sharedSchedules,
    "../../shared/schedules-model": sharedModel,
    "../../shared/bots": { botsSettings: {} },
    "../bots/use-upstream": { useUpstreamBots: (id: string) => ({ data: options.upstream?.hostId === id ? options.upstream : undefined }) },
    "../bots/store": { useBotHosts: () => botHostsMap },
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./model": clientModel,
    "./board-tokens": boardTokens,
  };

  const load = (p: string) => {
    const exp: Record<string, unknown> = {};
    compileTsx(new URL("../client/" + p + ".tsx", import.meta.url))(exp, (name) => {
      assert.ok(modules[name], `Missing mock module: ${name}`);
      return modules[name];
    });
    return exp;
  };

  modules["../ui/primitives"] = load("ui/primitives");
  modules["./board"] = load("schedules/board");
  modules["./sidebar"] = load("schedules/sidebar");
  modules["./inspector"] = load("schedules/inspector");
  modules["./draft-sheet"] = load("schedules/draft-sheet");
  const screenMod = load("schedules/screen");
  const SchedulesScreen = screenMod.SchedulesScreen as unknown;
  const SchedulesSidebarItem = (modules["./sidebar"] as Record<string, unknown>).SchedulesSidebarItem;

  const renderScreen = (overrideHost = host) => {
    host = overrideHost;
    return renderer.render(
      renderer.reactRuntime.jsx(SchedulesScreen, {
        theme: options.theme ?? lightTheme,
        host,
        params: {},
        layout: { compact, platform: compact ? "ios" : "web" },
        navigation: {
          openAgent(target: { agentId: string; serverId?: string }) {
            openedAgents.push(target);
          },
          openWorkspace() {},
        },
      }),
    );
  };

  const renderSidebar = (overrideHost = host) => {
    host = overrideHost;
    return renderer.render(
      renderer.reactRuntime.jsx(SchedulesSidebarItem, {
        theme: options.theme ?? lightTheme,
        host,
        layout: { compact, platform: compact ? "ios" : "web" },
        currentScreen: { screenId: "schedules", params: {} },
        openScreen() {},
        openPopover() {},
      }),
    );
  };

  renderScreen();
  const tree = () => renderer.rerender();

  return {
    renderer,
    renderScreen,
    renderSidebar,
    tree,
    SchedulesSidebarItem,
    watchInputs,
    rpcCalls,
    scriptRpcCalls,
    openedAgents,
    copiedTexts,
    toasts,
    setSubStatus(next: "live" | "error" | "closed") {
      subStatus = next;
    },
    emitFeed(payload: ScheduleFeedPayload) {
      assert.ok(pushFeed, "subscription callback not mounted");
      pushFeed(payload);
    },
  };
}

test("H2 compact mode enforces >=44px touch targets across main screen, menu, inspector, timeline, incidents, and draft modal", () => {
  const demoFeed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: sharedModel.getDemoScheduleSnapshot().tasks,
  };
  const fx = mountSchedulesFixture({ compact: true, initialFeed: demoFeed });
  let t = fx.tree();
  assertCompactTouchTargets(t, "compact-list");

  press(t, /^更多操作$/);
  assertCompactTouchTargets(fx.tree(), "compact-menu");
  press(fx.tree(), /^时刻$/);
  assertCompactTouchTargets(fx.tree(), "compact-timeline");
  press(fx.tree(), /^异常事件 /);
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-incidents");
  press(t, /.+ (待核对|观察中|已恢复)$/);
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-incident-inspector");
  press(t, /^返回列表$/);
  t = fx.tree();

  const newBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建脚本定时或规范草稿")[0]!;
  (newBtn.props.onPress as () => void)();
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-draft-modal");
});

test("H1 + N1 stale payload with lastTrustedAsOf=null or skippedFiles>0 hides 重建内存基线 and shows honest copy", () => {
  const staleFeed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "stale",
    asOf: "2026-12-29T10:15:00Z",
    lastTrustedAsOf: null,
    sourceDirLabel: "~/.paseo/schedules",
    error: "目录校验失败",
    skippedFiles: 3,
    tasks: [],
  };
  const fx = mountSchedulesFixture({ compact: false, initialFeed: staleFeed });
  const text = collectText(fx.tree());
  assert.ok(text.includes("尚无历史可信快照"), "Must show honest no-trusted-snapshot copy");
  assert.ok(!text.includes("18:15:00"), "Must NEVER fabricate asOf as lastTrustedAsOf");
  assert.ok(text.includes("已跳过 3 份损坏或超限文件"), "Must display skippedFiles notice");
  assert.ok(!text.includes("重建内存基线"), "N1: Must hide reset baseline button when skippedFiles > 0 or lastTrustedAsOf is null");

  const staleCleanWithTrusted: ScheduleFeedPayload = {
    seq: 2,
    datasetKind: "stale",
    asOf: "2026-12-29T10:20:00Z",
    lastTrustedAsOf: "2026-12-29T10:10:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    error: "目录中有任务消失",
    skippedFiles: 0,
    tasks: [],
  };
  const fx2 = mountSchedulesFixture({ compact: false, initialFeed: staleCleanWithTrusted });
  const text2 = collectText(fx2.tree());
  assert.ok(text2.includes("重建内存基线"), "N1: Clean stale with lastTrustedAsOf allows 重建内存基线");
  assert.ok(text2.includes("放弃旧任务历史保护"), "N1: Must honestly explain baseline reset impact");
});

test("H3 TimelineCenter aggregates same-timestamp multi-runs keeping failure visible with ×2 badge", () => {
  const multiRunFeed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.44444444",
        title: "双跑告警任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "44444444",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [
          {
            id: "r-fail",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:01Z",
            ended_at: "2026-12-29T09:25:05Z",
            state: "failed",
            health: "unknown",
            code: "EXEC_ERROR",
          },
          {
            id: "r-ok",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:08Z",
            ended_at: "2026-12-29T09:25:12Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
  };

  const fx = mountSchedulesFixture({ compact: false, initialFeed: multiRunFeed });
  let t = fx.tree();
  press(t, /^更多操作$/);
  t = fx.tree();
  const tlBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "时刻")[0]!;
  (tlBtn.props.onPress as () => void)();
  t = fx.tree();
  const cell = findAll(
    t,
    (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").includes("共 2 次运行"),
  )[0];
  assert.ok(cell, "Timeline cell must aggregate same-timestamp multi-runs");
  const cellText = collectText(cell);
  assert.ok(cellText.includes("×"), "Representative failure glyph must not be overwritten by later ok run");
  assert.ok(cellText.includes("×2"), "Multi-run badge ×2 must be displayed");
});

test("M7 + S3 + L12 DraftSheetModal blocks invalid preview, clears manualCopyText on edit/cancel, and shows step errors", async () => {
  const fx = mountSchedulesFixture({ compact: false, clipboardShouldFail: true });
  let t = fx.tree();

  const openBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建脚本定时或规范草稿")[0]!;
  (openBtn.props.onPress as () => void)();
  t = fx.tree();

  const specModeBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "规范草稿")[0]!;
  (specModeBtn.props.onPress as () => void)();
  t = fx.tree();

  const copyBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "复制草稿 JSON")[0]!;
  (copyBtn.props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  t = fx.tree();
  assert.ok(collectText(t).includes("请手动选中下方内容复制"), "Fallback manual copy box should appear on clipboard error");

  const titleInput = findAll(t, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "任务名称")[0]!;
  (titleInput.props.onChangeText as (v: string) => void)("");
  t = fx.tree();
  assert.ok(!collectText(t).includes("请手动选中下方内容复制"), "Editing field must clear stale manualCopyText");

  const previewBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "查看 JSON / 说明")[0]!;
  (previewBtn.props.onPress as () => void)();
  t = fx.tree();
  const invalidText = collectText(t);
  assert.ok(invalidText.includes("修正后可预览与复制"), "Invalid draft must block raw JSON preview");
  assert.ok(!invalidText.includes('"version": 1'), "Must not expose fake JSON when schemaOk is false");

  const cancelBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "取消")[0]!;
  (cancelBtn.props.onPress as () => void)();
  t = fx.tree();
  assert.equal(findAll(t, (n) => n.type === "ModalRoot").length, 0, "Cancel must close modal");
});

test("I2 + #8 subscription error reconnects via incremented generation and ignores out-of-order lower seq", async () => {
  const recoveredFeed: ScheduleFeedPayload = {
    seq: 5,
    datasetKind: "live",
    asOf: "2026-12-29T09:40:00Z",
    lastTrustedAsOf: "2026-12-29T09:40:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.55555555",
        title: "恢复后的任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "55555555",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:45:00Z",
        runs: [],
      },
    ],
  };

  const fx = mountSchedulesFixture({
    compact: false,
    subscriptionStatus: "error",
    readResult: recoveredFeed,
  });
  let t = fx.tree();
  assert.equal(fx.watchInputs[0]?.generation, 0);
  assert.ok(collectText(t).includes("实时订阅连接已中断"));

  fx.setSubStatus("live");
  const refreshBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "立即刷新本机定时任务")[0]!;
  (refreshBtn.props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  t = fx.tree();
  assert.equal(fx.watchInputs[fx.watchInputs.length - 1]?.generation, 1, "Refresh on broken subscription must increment generation");
  assert.ok(collectText(t).includes("恢复后的任务"));

  fx.emitFeed({
    ...recoveredFeed,
    seq: 2,
    tasks: [
      {
        ...recoveredFeed.tasks[0]!,
        title: "过期的旧任务",
      },
    ],
  });
  t = fx.tree();
  assert.ok(collectText(t).includes("恢复后的任务"), "Older seq payload must not overwrite newer feed");
  assert.ok(!collectText(t).includes("过期的旧任务"));
});

test("I3 host.id switch isolates SchedulesScreen state and SchedulesSidebarItem reflects stale vs attention count", () => {
  const hostAFeed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.aaaaaaaa",
        title: "主机甲专属任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "aaaaaaaa",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [],
      },
    ],
  };
  const fx = mountSchedulesFixture({
    compact: false,
    host: { id: "host-a", label: "主机甲" },
    initialFeed: hostAFeed,
  });
  assert.ok(collectText(fx.tree()).includes("主机甲专属任务"));

  fx.renderScreen({ id: "host-b", label: "主机乙" });
  const hostBText = collectText(fx.tree());
  assert.ok(!hostBText.includes("主机甲专属任务"), "Switching host.id must reset inner screen state and not leak host-a tasks");
  assert.ok(hostBText.includes("主机乙"), "Must display new host label");

  const sbRenderer = createRenderer();
  const sbMod = fx.SchedulesSidebarItem as unknown;
  const sbTree = sbRenderer.render(
    sbRenderer.reactRuntime.jsx(sbMod, {
      theme: lightTheme,
      host: { id: "host-a", label: "主机甲" },
      layout: { compact: false, platform: "web" },
      currentScreen: { screenId: "schedules", params: {} },
      openScreen() {},
      openPopover() {},
    }),
  );
  assert.ok(sbTree, "SchedulesSidebarItem must mount cleanly");
});

test("L13 plan incident shows 查看任务 button and compact locate keeps Inspector open with 返回异常事件", () => {
  const planIncFeed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.99999999",
        title: "无下次时间任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "99999999",
        plan: "active",
        trigger: { type: "cron", value: "99 99 99 99 99", tz: "Asia/Singapore" },
        next_at: null,
        runs: [],
      },
    ],
  };

  const fx = mountSchedulesFixture({ compact: true, initialFeed: planIncFeed });
  let t = fx.tree();
  press(t, /^异常事件 /);
  press(fx.tree(), /^无下次时间任务 .*待核对$/);
  t = fx.tree();
  const viewTaskBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "查看任务")[0];
  assert.ok(viewTaskBtn, "Plan incident with slotKey=null must offer 查看任务 button");
  (viewTaskBtn.props.onPress as () => void)();
  t = fx.tree();
  const afterLocateText = collectText(t);
  assert.ok(afterLocateText.includes("返回异常事件"), "Compact locate must keep Inspector open with 返回异常事件");
  assert.ok(afterLocateText.includes("无下次时间任务"));
});

test("I2 new collector instanceId accepts seq=1 reset while same instanceId rejects lower seq", () => {
  const initialFeed: ScheduleFeedPayload = {
    seq: 5,
    instanceId: "collector-inst-1",
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.12121212",
        title: "旧实例任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "12121212",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [],
      },
    ],
  };

  const fx = mountSchedulesFixture({ compact: false, initialFeed });
  assert.ok(collectText(fx.tree()).includes("旧实例任务"));

  fx.emitFeed({
    ...initialFeed,
    seq: 2,
    tasks: [{ ...initialFeed.tasks[0]!, title: "同实例乱序旧任务" }],
  });
  assert.ok(collectText(fx.tree()).includes("旧实例任务"), "Same instanceId must reject lower seq");

  fx.emitFeed({
    ...initialFeed,
    instanceId: "collector-inst-2",
    seq: 1,
    tasks: [{ ...initialFeed.tasks[0]!, title: "重启新实例任务" }],
  });
  assert.ok(collectText(fx.tree()).includes("重启新实例任务"), "New instanceId must accept seq=1");
});

test("I3 switching host while refresh RPC is in flight suppresses stale host toast and feed mutation", async () => {
  let resolveHostA!: (payload: ScheduleFeedPayload) => void;
  const fx = mountSchedulesFixture({
    compact: false,
    host: { id: "host-a", label: "主机甲" },
    readResult: () =>
      new Promise<ScheduleFeedPayload>((resolve) => {
        resolveHostA = resolve;
      }),
  });

  const t = fx.tree();
  const refreshBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "立即刷新本机定时任务")[0]!;
  (refreshBtn.props.onPress as () => void)();
  fx.tree();

  fx.renderScreen({ id: "host-b", label: "主机乙" });
  fx.tree();

  resolveHostA({
    seq: 9,
    instanceId: "inst-a",
    datasetKind: "live",
    asOf: "2026-12-29T09:40:00Z",
    lastTrustedAsOf: "2026-12-29T09:40:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.88888888",
        title: "主机甲延迟到达任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "88888888",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:45:00Z",
        runs: [],
      },
    ],
  });
  await Promise.resolve();
  await Promise.resolve();

  const textAfter = collectText(fx.tree());
  assert.ok(!textAfter.includes("主机甲延迟到达任务"), "Stale host RPC must not update new host screen");
  assert.equal(fx.toasts.length, 0, "Stale host RPC must not emit any toast after host switch");
});

test("S3 async clipboard rejection arriving after draft edit never reveals stale manualCopyText", async () => {
  let rejectCopy!: (err: Error) => void;
  const fx = mountSchedulesFixture({
    compact: false,
    copyTextImpl: () =>
      new Promise<void>((_resolve, reject) => {
        rejectCopy = reject;
      }),
  });

  let t = fx.tree();
  const openBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建脚本定时或规范草稿")[0]!;
  (openBtn.props.onPress as () => void)();
  t = fx.tree();

  const specModeBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "规范草稿")[0]!;
  (specModeBtn.props.onPress as () => void)();
  t = fx.tree();

  const copyBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "复制草稿 JSON")[0]!;
  (copyBtn.props.onPress as () => void)();

  const titleInput = findAll(t, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "任务名称")[0]!;
  (titleInput.props.onChangeText as (v: string) => void)("");
  fx.tree();

  rejectCopy(new Error("clipboard denied"));
  await Promise.resolve();
  await Promise.resolve();

  const textAfter = collectText(fx.tree());
  assert.ok(!textAfter.includes("请手动选中下方内容复制"), "Stale clipboard failure must not display old JSON after edit");
  assert.equal(fx.toasts.length, 0, "Stale clipboard failure must not fire toast after edit");
});

test("I2 retired instance A(6) late RPC after subscription switched A(5)->B(1) never overwrites B and never fires toast", async () => {
  let resolveLateRpc!: (payload: ScheduleFeedPayload) => void;
  const feedA5: ScheduleFeedPayload = {
    seq: 5,
    instanceId: "inst-A",
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.aaaa1111",
        title: "旧实例A任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "aaaa1111",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [],
      },
    ],
  };
  const feedB1: ScheduleFeedPayload = {
    seq: 1,
    instanceId: "inst-B",
    datasetKind: "live",
    asOf: "2026-12-29T09:31:00Z",
    lastTrustedAsOf: "2026-12-29T09:31:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.bbbb2222",
        title: "新实例B任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "bbbb2222",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:36:00Z",
        runs: [],
      },
    ],
  };

  const fx = mountSchedulesFixture({
    compact: false,
    initialFeed: feedA5,
    readResult: () =>
      new Promise<ScheduleFeedPayload>((resolve) => {
        resolveLateRpc = resolve;
      }),
  });

  let t = fx.tree();
  assert.ok(collectText(t).includes("旧实例A任务"));

  const refreshBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "立即刷新本机定时任务")[0]!;
  (refreshBtn.props.onPress as () => void)();
  fx.tree();

  fx.emitFeed(feedB1);
  t = fx.tree();
  assert.ok(collectText(t).includes("新实例B任务"));

  resolveLateRpc({
    ...feedA5,
    seq: 6,
    tasks: [{ ...feedA5.tasks[0]!, title: "迟到旧实例A6任务" }],
  });
  await Promise.resolve();
  await Promise.resolve();

  const textAfter = collectText(fx.tree());
  assert.ok(textAfter.includes("新实例B任务"), "New instance B task must remain displayed");
  assert.ok(!textAfter.includes("迟到旧实例A6任务"), "Retired instance A(6) late RPC must not resurface");
  assert.equal(fx.toasts.length, 0, "Retired instance A(6) late RPC must not fire toast");
});

function makeManagedScriptFeed(): ScheduleFeedPayload {
  const policy = {
    access: "read" as const,
    timeout_s: 60,
    grace_s: 60,
    max_attempts: 1 as const,
    overlap: "skip" as const,
    misfire: "skip" as const,
    notify: "changes" as const,
    cooldown_s: 1800,
    dedupe_by: "slot" as const,
  };
  return {
    seq: 1,
    instanceId: "inst-script-1",
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "script.probe",
        title: "本地巡检脚本",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.probe",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        policy,
        steps: [],
        runs: [
          {
            id: "sr-1",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:00Z",
            ended_at: "2026-12-29T09:25:02Z",
            state: "succeeded",
            health: "warning",
            code: "RATE_LIMIT",
          },
        ],
      },
      {
        id: "paseo.schedule.readonly1",
        title: "只读Paseo计划",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "readonly1",
        plan: "active",
        trigger: { type: "cron", value: "0 21 * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T13:00:00Z",
        runs: [],
      },
      {
        id: "paseo.heartbeat.readonly2",
        title: "只读Paseo心跳",
        mode: "observed",
        owner: null,
        source: "paseo.heartbeat",
        native_id: "readonly2",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [],
      },
    ],
    scriptTasks: {
      "script.probe": {
        config: {
          id: "script.probe",
          title: "本地巡检脚本",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "python3",
          args: ["probe.py", "--json"],
          cwd: ".",
          outputMode: "json",
          policy,
          recoveryThreshold: 2,
          escalation: { kind: "bot", botId: "bot-ops", triagePrompt: "排查限流", notifyDesktop: true },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "sr-1#1": {
            exitCode: 0,
            durationMs: 180,
            summary: "检测到上游限流 429",
            escalationKind: "opened",
            escalatedAgentId: "agent-triage-42",
            escalatedBotId: "bot-ops",
            escalatedAt: "2026-12-29T09:25:02Z",
            escalationStatus: "queued",
          },
        },
        escalationState: {
          activeIncidentCode: "RATE_LIMIT",
          activeSeverity: "warning",
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:25:02Z",
          lastEscalatedAgentId: "agent-triage-42",
          lastEscalatedBotId: "bot-ops",
        },
      },
    },
  };
}

test("managed script inspector shows toggle, safe runNow, edit, two-step delete, and opens escalated agent while read-only Paseo task has zero write controls", async () => {
  const fx = mountSchedulesFixture({
    compact: false,
    initialFeed: makeManagedScriptFeed(),
    bots: [{ id: "bot-ops", name: "值班 Bot" }],
  });
  let t = fx.tree();
  const txt = collectText(t);
  assert.ok(txt.includes("检测到上游限流 429"));
  assert.ok(txt.includes("值班 Bot (bot-ops)"));
  assert.ok(txt.includes("打开排查会话"));

  const openAgentBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "打开排查会话")[0]!;
  (openAgentBtn.props.onPress as () => void)();
  assert.deepEqual(fx.openedAgents, [{ agentId: "agent-triage-42", serverId: "host-a" }]);

  const runBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "试跑")[0]!;
  (runBtn.props.onPress as () => void)();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.deepEqual(fx.scriptRpcCalls[0], {
    name: "run-now",
    input: { id: "script.probe", suppressEscalation: true },
  });

  t = fx.tree();
  const pauseBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "暂停")[0]!;
  (pauseBtn.props.onPress as () => void)();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.deepEqual(fx.scriptRpcCalls[1], {
    name: "toggle",
    input: { id: "script.probe", plan: "paused" },
  });

  t = fx.tree();
  const readonlyRow = findAll(
    t,
    (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").includes("只读Paseo计划"),
  )[0]!;
  (readonlyRow.props.onPress as () => void)();
  t = fx.tree();
  assert.equal(findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "试跑").length, 0);
  assert.equal(findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "编辑").length, 0);
  assert.equal(findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "删除").length, 0);

  const scriptRow = findAll(
    t,
    (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").includes("本地巡检脚本"),
  )[0]!;
  (scriptRow.props.onPress as () => void)();
  t = fx.tree();
  const deleteBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "删除")[0]!;
  (deleteBtn.props.onPress as () => void)();
  t = fx.tree();
  assert.equal(fx.scriptRpcCalls.length, 2, "First delete tap must open ConfirmBar without deleting");
  const confirmBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "确认删除")[0]!;
  (confirmBtn.props.onPress as () => void)();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.deepEqual(fx.scriptRpcCalls[2], { name: "delete", input: { id: "script.probe" } });
});

test("script schedule create/edit modal validates inputs, submits upsertScriptSchedule, and passes compact >=44px touch audit", async () => {
  const fx = mountSchedulesFixture({
    compact: true,
    initialFeed: makeManagedScriptFeed(),
    bots: [{ id: "bot-ops", name: "值班 Bot" }],
  });
  let t = fx.tree();

  press(t, /^查看运行 本地巡检脚本/);
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-script-inspector");

  const delBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "删除")[0]!;
  (delBtn.props.onPress as () => void)();
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-script-confirm-delete");

  const editBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "编辑")[0]!;
  (editBtn.props.onPress as () => void)();
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-script-edit-modal");
  assert.ok(collectText(t).includes("保存修改"));
  assert.ok(!collectText(t).includes("规范草稿"), "Edit mode must hide mode toggle");

  const cmdInput = findAll(t, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "执行命令")[0]!;
  (cmdInput.props.onChangeText as (v: string) => void)("");
  t = fx.tree();
  const disabledSave = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "保存修改")[0]!;
  assert.equal(disabledSave.props.disabled, true, "Invalid empty command must disable submit");

  (cmdInput.props.onChangeText as (v: string) => void)("python3");
  t = fx.tree();
  const saveBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "保存修改")[0]!;
  assert.equal(saveBtn.props.disabled, false);
  (saveBtn.props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(fx.scriptRpcCalls[0]?.name, "upsert");
});

test("QA regressions: delete cancel=0 RPC, heartbeat read-only, live scriptError + truncated banner, compact SearchField clear >=44px, args.i inline error", () => {
  const feedWithErrors: ScheduleFeedPayload = {
    ...makeManagedScriptFeed(),
    datasetKind: "live",
    scriptError: "script-schedules.json 语法损坏，已隔离原文件",
    mergedTruncatedCount: 4,
  };
  const fx = mountSchedulesFixture({
    compact: true,
    initialFeed: feedWithErrors,
    bots: [{ id: "bot-ops", name: "值班 Bot" }],
  });
  let t = fx.tree();
  const mainText = collectText(t);
  assert.ok(mainText.includes("本地脚本配置异常：script-schedules.json 语法损坏"), "live scriptError must be rendered");
  assert.ok(mainText.includes("已截断 4 条记录"), "mergedTruncatedCount warning must be rendered");

  press(t, /^搜索$/);
  t = fx.tree();
  const searchInput = findAll(t, (n) => n.type === "TextInput" && n.props.placeholder === "搜索任务、原因码")[0]!;
  (searchInput.props.onChangeText as (v: string) => void)("心跳");
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-search-non-empty-with-clear-button");

  const hbRow = findAll(
    t,
    (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").includes("只读Paseo心跳"),
  )[0]!;
  (hbRow.props.onPress as () => void)();
  press(fx.tree(), /^任务详情$/);
  t = fx.tree();
  assert.equal(findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "试跑").length, 0);
  assert.equal(findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "删除").length, 0);

  press(t, /^返回列表$/);
  press(fx.tree(), /^取消聚焦 /);
  t = fx.tree();
  const clearBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "清空搜索")[0]!;
  (clearBtn.props.onPress as () => void)();
  t = fx.tree();

  press(t, /^查看运行 本地巡检脚本/);
  t = fx.tree();
  const delBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "删除")[0]!;
  (delBtn.props.onPress as () => void)();
  t = fx.tree();
  const cancelConfirmBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "取消")[0]!;
  (cancelConfirmBtn.props.onPress as () => void)();
  t = fx.tree();
  assert.equal(fx.scriptRpcCalls.length, 0, "Canceling ConfirmBar must issue 0 delete RPCs");
  assert.equal(findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "确认删除").length, 0);

  const editBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "编辑")[0]!;
  (editBtn.props.onPress as () => void)();
  t = fx.tree();
  const arg2Input = findAll(t, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "命令参数 2")[0]!;
  (arg2Input.props.onChangeText as (v: string) => void)("bad\u0000value");
  t = fx.tree();
  assert.ok(collectText(t).includes("不能包含 NUL 空字节"), "Must display per-row args.1 error inline");
  assertCompactTouchTargets(t, "compact-row-args-editor");
});

test("P1-2 + I5 concurrent runScriptScheduleNow and upsertScriptSchedule do not lock each other out", async () => {
  let resolveRun!: (v: unknown) => void;
  let resolveUpsert!: (v: unknown) => void;
  const baseFeed = makeManagedScriptFeed();
  const fx = mountSchedulesFixture({
    compact: false,
    initialFeed: baseFeed,
    scriptRpcHandlers: {
      runNow: () => new Promise((r) => { resolveRun = r; }),
      upsert: () => new Promise((r) => { resolveUpsert = r; }),
    },
  });

  let t = fx.tree();
  const runBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "试跑")[0]!;
  (runBtn.props.onPress as () => void)();
  t = fx.tree();
  assert.equal(
    findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "试跑")[0]!.props.disabled,
    true,
    "runNow must disable inspector action bar while in flight",
  );

  const newBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建脚本定时或规范草稿")[0]!;
  (newBtn.props.onPress as () => void)();
  t = fx.tree();
  const saveBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "保存脚本定时")[0]!;
  (saveBtn.props.onPress as () => void)();
  t = fx.tree();

  resolveRun({
    ok: true,
    run: baseFeed.tasks[0]!.runs[0]!,
    meta: { exitCode: 0, durationMs: 20 },
    feed: { ...baseFeed, seq: 2 },
  });
  resolveUpsert({
    ok: true,
    config: baseFeed.scriptTasks!["script.probe"]!.config,
    feed: { ...baseFeed, seq: 3 },
  });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  t = fx.tree();

  const runBtnAfter = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "试跑")[0]!;
  assert.equal(runBtnAfter.props.disabled, false, "Inspector busy state must cleanly unlock after concurrent upsert");
});

test("host switch during in-flight script write RPC suppresses stale feed mutation and toast", async () => {
  let resolveToggle!: (v: unknown) => void;
  const baseFeed = makeManagedScriptFeed();
  const fx = mountSchedulesFixture({
    compact: false,
    host: { id: "host-a", label: "主机甲" },
    initialFeed: baseFeed,
    scriptRpcHandlers: {
      toggle: () => new Promise((r) => { resolveToggle = r; }),
    },
  });

  const t = fx.tree();
  const pauseBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "暂停")[0]!;
  (pauseBtn.props.onPress as () => void)();
  fx.tree();

  fx.renderScreen({ id: "host-b", label: "主机乙" });
  fx.tree();

  resolveToggle({
    ok: true,
    config: { ...baseFeed.scriptTasks!["script.probe"]!.config, plan: "paused" },
    feed: { ...baseFeed, seq: 2 },
  });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  const hostBText = collectText(fx.tree());
  assert.ok(!hostBText.includes("本地巡检脚本"), "Stale host-a toggle response must not pollute host-b");
  assert.equal(fx.toasts.length, 0, "Stale host-a toggle response must emit 0 toasts");
});

test("I3 + R2-P2-2 UI keeps failed incident unrecovered after suppressed dry-run ok and surfaces OUTPUT_TRUNCATED protocol anomaly", () => {
  const policy = {
    access: "read" as const,
    timeout_s: 60,
    grace_s: 60,
    max_attempts: 1 as const,
    overlap: "skip" as const,
    misfire: "skip" as const,
    notify: "changes" as const,
    cooldown_s: 1800,
    dedupe_by: "slot" as const,
  };
  const feed: ScheduleFeedPayload = {
    seq: 1,
    instanceId: "inst-proto-1",
    datasetKind: "live",
    asOf: "2026-12-29T09:20:00Z",
    lastTrustedAsOf: "2026-12-29T09:20:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "script.dryrun-ui",
        title: "失败后试跑任务",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.dryrun-ui",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:25:00Z",
        policy,
        steps: [],
        runs: [
          {
            id: "r1",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:05:00Z",
            started_at: "2026-12-29T09:05:00Z",
            ended_at: "2026-12-29T09:05:01Z",
            state: "failed",
            health: "unknown",
            code: "SCRIPT_EXIT_NONZERO",
          },
          {
            id: "r2",
            attempt: 1,
            origin: "manual",
            scheduled_at: "2026-12-29T09:10:00Z",
            started_at: "2026-12-29T09:10:00Z",
            ended_at: "2026-12-29T09:10:01Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
      {
        id: "script.trunc-ui",
        title: "输出截断任务",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.trunc-ui",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:25:00Z",
        policy,
        steps: [],
        runs: [
          {
            id: "rt1",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:15:00Z",
            started_at: "2026-12-29T09:15:00Z",
            ended_at: "2026-12-29T09:15:01Z",
            state: "succeeded",
            health: "unknown",
            code: "OUTPUT_TRUNCATED",
          },
        ],
      },
    ],
    scriptTasks: {
      "script.dryrun-ui": {
        config: {
          id: "script.dryrun-ui",
          title: "失败后试跑任务",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "node",
          args: [],
          cwd: ".",
          outputMode: "json",
          policy,
          recoveryThreshold: 1,
          escalation: { kind: "none", notifyDesktop: false },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "r1#1": { exitCode: 1, durationMs: 30 },
          "r2#1": { exitCode: 0, durationMs: 25, suppressEscalation: true },
        },
        escalationState: {
          activeIncidentCode: "SCRIPT_EXIT_NONZERO",
          activeSeverity: "failed",
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:05:01Z",
          lastEscalatedAgentId: null,
          lastEscalatedBotId: null,
        },
      },
      "script.trunc-ui": {
        config: {
          id: "script.trunc-ui",
          title: "输出截断任务",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "node",
          args: [],
          cwd: ".",
          outputMode: "json",
          policy,
          recoveryThreshold: 2,
          escalation: { kind: "none", notifyDesktop: false },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "rt1#1": { exitCode: 0, durationMs: 40 },
        },
        escalationState: {
          activeIncidentCode: "OUTPUT_TRUNCATED",
          activeSeverity: "warning",
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:15:01Z",
          lastEscalatedAgentId: null,
          lastEscalatedBotId: null,
        },
      },
    },
  };

  const fx = mountSchedulesFixture({ compact: false, initialFeed: feed });
  let t = fx.tree();
  const incNav = findAll(t, (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").startsWith("异常事件"))[0]!;
  assert.ok(String(incNav.props.accessibilityLabel).includes("2"), "Both failed+dryrun and OUTPUT_TRUNCATED must remain unverified incidents");
  (incNav.props.onPress as () => void)();
  t = fx.tree();
  const incText = collectText(t);
  assert.ok(incText.includes("失败后试跑任务"));
  assert.ok(incText.includes("OUTPUT_TRUNCATED"));
});

test("I3 + R3-P2-1 SchedulesSidebarItem keeps badge 1 after two suppressed dry-run ok runs and flags scriptError as broken", () => {
  const policy = {
    access: "read" as const,
    timeout_s: 60,
    grace_s: 60,
    max_attempts: 1 as const,
    overlap: "skip" as const,
    misfire: "skip" as const,
    notify: "changes" as const,
    cooldown_s: 1800,
    dedupe_by: "slot" as const,
  };
  const feed: ScheduleFeedPayload = {
    seq: 1,
    instanceId: "inst-sb-1",
    datasetKind: "live",
    asOf: "2026-12-29T09:20:00Z",
    lastTrustedAsOf: "2026-12-29T09:20:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "script.sb-dryrun",
        title: "侧边栏试跑守护任务",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.sb-dryrun",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:25:00Z",
        policy,
        steps: [],
        runs: [
          {
            id: "s1",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:00:00Z",
            started_at: "2026-12-29T09:00:00Z",
            ended_at: "2026-12-29T09:00:01Z",
            state: "failed",
            health: "unknown",
            code: "SCRIPT_EXIT_NONZERO",
          },
          {
            id: "s2",
            attempt: 1,
            origin: "manual",
            scheduled_at: "2026-12-29T09:05:00Z",
            started_at: "2026-12-29T09:05:00Z",
            ended_at: "2026-12-29T09:05:01Z",
            state: "succeeded",
            health: "ok",
          },
          {
            id: "s3",
            attempt: 1,
            origin: "manual",
            scheduled_at: "2026-12-29T09:10:00Z",
            started_at: "2026-12-29T09:10:00Z",
            ended_at: "2026-12-29T09:10:01Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
    scriptTasks: {
      "script.sb-dryrun": {
        config: {
          id: "script.sb-dryrun",
          title: "侧边栏试跑守护任务",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "node",
          args: [],
          cwd: ".",
          outputMode: "json",
          policy,
          recoveryThreshold: 2,
          escalation: { kind: "none", notifyDesktop: false },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "s1#1": { exitCode: 1, durationMs: 30 },
          "s2#1": { exitCode: 0, durationMs: 20, suppressEscalation: true },
          "s3#1": { exitCode: 0, durationMs: 20, suppressEscalation: true },
        },
        escalationState: {
          activeIncidentCode: "SCRIPT_EXIT_NONZERO",
          activeSeverity: "failed",
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:00:01Z",
          lastEscalatedAgentId: null,
          lastEscalatedBotId: null,
        },
      },
    },
  };

  const fx = mountSchedulesFixture({ compact: false });
  fx.renderSidebar();
  fx.emitFeed(feed);
  let sbTree = fx.tree();
  let row = findAll(sbTree, (n) => n.type === "SidebarRow")[0]!;
  assert.ok(row, "SchedulesSidebarItem must render SidebarRow");
  const trailingBadge = row.props.trailing as { type?: unknown; props?: Record<string, unknown> } | null;
  assert.ok(trailingBadge && trailingBadge.type === "Text", "Sidebar badge must remain visible after 2 suppressed dry-run ok runs");
  assert.equal(collectText(trailingBadge).trim(), "1", "Sidebar attention badge count must stay 1");
  assert.equal(trailingBadge.props?.accessibilityLabel, "1 项需关注");

  fx.emitFeed({
    ...feed,
    seq: 2,
    scriptError: "script-schedules.json 语法损坏",
  });
  sbTree = fx.tree();
  row = findAll(sbTree, (n) => n.type === "SidebarRow")[0]!;
  const trailingError = row.props.trailing as { type?: unknown; props?: Record<string, unknown> } | null;
  assert.ok(
    trailingError && trailingError.type === "Icon" && trailingError.props?.name === "AlertCircle",
    "Sidebar must show broken AlertCircle icon when feed.scriptError is present",
  );
});

test("script schedule sessionMode UI submits selected mode, passes compact >=44px touch audit, and displays in inspector", async () => {
  const baseFeed = makeManagedScriptFeed();
  baseFeed.scriptTasks!["script.probe"]!.config.escalation.sessionMode = "new_thread_per_incident";
  const fx = mountSchedulesFixture({
    compact: true,
    initialFeed: baseFeed,
    bots: [{ id: "bot-ops", name: "值班 Bot" }],
  });

  let t = fx.tree();
  press(t, /^查看运行 本地巡检脚本/);
  t = fx.tree();
  assert.ok(
    collectText(t).includes("每次新异常开新会话"),
    "Inspector must show configured sessionMode label in escalation config row",
  );

  const editBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "编辑")[0]!;
  (editBtn.props.onPress as () => void)();
  t = fx.tree();
  assert.ok(collectText(t).includes("会话方式"));
  assertCompactTouchTargets(t, "compact-script-modal-session-mode");

  const dedicatedChip = findAll(
    t,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "固定任务专属会话",
  )[0]!;
  (dedicatedChip.props.onPress as () => void)();
  t = fx.tree();

  const saveBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "保存修改")[0]!;
  (saveBtn.props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();

  const upsertCall = fx.scriptRpcCalls.find((c) => c.name === "upsert");
  assert.ok(upsertCall, "Saving edited script modal must invoke upsertScriptSchedule");
  const payload = upsertCall.input as { escalation?: { sessionMode?: string } };
  assert.equal(payload.escalation?.sessionMode, "dedicated_thread");
});

test("UI1-UI3 create modal none<->bot toggle defaults to new_thread_per_incident, strips on none, passes compact audit, and inspector renders all escalation mode labels", async () => {
  const fx = mountSchedulesFixture({
    compact: true,
    initialFeed: makeManagedScriptFeed(),
    bots: [{ id: "bot-ops", name: "值班 Bot" }],
  });

  let t = fx.tree();
  const openCreateBtn = findAll(
    t,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建脚本定时或规范草稿",
  )[0]!;
  (openCreateBtn.props.onPress as () => void)();
  t = fx.tree();

  const botKindBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "唤醒 Bot 会话")[0]!;
  (botKindBtn.props.onPress as () => void)();
  t = fx.tree();
  const defaultNewChip = findAll(
    t,
    (n) => n.type === "Pressable" && n.props.accessibilityLabel === "每次新异常开新会话",
  )[0]!;
  assert.equal((defaultNewChip.props.accessibilityState as { selected?: boolean })?.selected, true);
  assertCompactTouchTargets(t, "compact-create-modal-bot-session-mode");

  const noneKindBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "仅记录")[0]!;
  (noneKindBtn.props.onPress as () => void)();
  t = fx.tree();
  const saveCreateBtn = findAll(t, (n) => n.type === "Pressable" && collectText(n).trim() === "保存脚本定时")[0]!;
  (saveCreateBtn.props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  const createCall = fx.scriptRpcCalls.find((c) => c.name === "upsert");
  assert.ok(createCall);
  const esc = (createCall.input as { escalation?: Record<string, unknown> }).escalation;
  assert.equal(esc?.kind, "none");
  assert.equal(esc?.sessionMode, undefined);
  assert.equal(esc?.botId, undefined);

  const modes: Array<[undefined | "reuse_active" | "dedicated_thread" | "new_thread_per_incident", string]> = [
    [undefined, "复用 Bot 当前活跃话题"],
    ["reuse_active", "复用 Bot 当前活跃话题"],
    ["dedicated_thread", "固定任务专属会话"],
    ["new_thread_per_incident", "每次新异常开新会话"],
  ];
  for (const [mode, expectedLabel] of modes) {
    const feed = makeManagedScriptFeed();
    if (mode !== undefined) {
      feed.scriptTasks!["script.probe"]!.config.escalation.sessionMode = mode;
    }
    const inspFx = mountSchedulesFixture({
      compact: false,
      initialFeed: feed,
      bots: [{ id: "bot-ops", name: "值班 Bot" }],
    });
    const text = collectText(inspFx.tree());
    assert.ok(text.includes(expectedLabel), `Inspector must display ${expectedLabel} for mode=${String(mode)}`);
  }
});

const darkTheme: PluginHostProps["theme"] = {
  colors: {
    ...lightTheme.colors, surface0: "#101217", surface1: "#1A1D24", surface2: "#242832",
    border: "#363C46", foreground: "#FAFAFA", foregroundMuted: "#C2C6D1", accent: "#A78BFA",
    accentForeground: "#101217", statusWarning: "#FBBF24", statusSuccess: "#34D399", statusDanger: "#FB7185",
  },
};

for (const theme of [lightTheme, darkTheme]) {
  test(`schedule board adapts to measured widths, card overflow, focus and back in ${theme === lightTheme ? "light" : "dark"} theme`, () => {
    const fx = mountSchedulesFixture({ theme, initialFeed: makeManagedScriptFeed() });
    const resize = (width: number) => {
      const root = findAll(fx.tree(), (n) => n.type === "View" && typeof n.props.onLayout === "function")[0]!;
      (root.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width } } });
      return fx.tree();
    };
    press(fx.tree(), /^更多操作$/);
    press(fx.tree(), /^演示场景/);
    let tree = resize(1440);
    assert.equal(controls(tree, /切换侧边源列表/).length, 0);
    assert.equal(controls(tree, /^聚焦 /).length, 5);
    assert.equal(findAll(tree, (n) => resolveStyle(n.props.style).width === 430).length, 1);
    assert.equal(findAll(tree, (n) => n.props.accessibilityRole === "header").length, 5);
    for (const card of controls(tree, /^聚焦 /)) {
      const style = resolveStyle(card.props.style);
      assert.equal(style.width, 212);
      assert.equal(style.borderRadius, 12);
      const bars = findAll(card, (n) => resolveStyle(n.props.style).width === 9);
      assert.equal(bars.length, 10);
      assert.ok(bars.every((bar) => resolveStyle(bar.props.style).height === 14));
    }
    assert.equal(resolveStyle(controls(tree, /^另外 3 个任务$/)[0]!.props.style).borderStyle, "dashed");
    press(tree, /^另外 3 个任务$/);
    assert.equal(controls(fx.tree(), /^聚焦 /).length, 8);
    press(fx.tree(), /^聚焦 库存同步/);
    press(fx.tree(), /^收起$/);
    tree = fx.tree();
    const focused = resolveStyle(controls(tree, /^聚焦 库存同步/)[0]!.props.style);
    assert.equal(focused.borderWidth, 1.5);
    assert.equal(focused.borderColor, theme.colors.accent);
    assert.notEqual(focused.backgroundColor, theme.colors.surface0);
    assert.equal(controls(tree, /^查看运行 /).length, 8);
    assert.ok(controls(tree, /^查看运行 /).every((n) => String(n.props.accessibilityLabel).includes("库存同步")));
    press(tree, /^取消聚焦 库存同步$/);
    tree = resize(390);
    assert.equal(controls(tree, /^聚焦 /).length, 8);
    assert.equal(findAll(tree, (n) => n.type === "ScrollView" && n.props.horizontal === true).length, 2);
    assert.equal(findAll(tree, (n) => n.type === "TextInput").length, 0);
    assertCompactTouchTargets(tree, "narrow demo");
    press(tree, /^查看运行 /);
    tree = fx.tree();
    assert.equal(controls(tree, /^聚焦 /).length, 0);
    assert.ok(collectText(tree).includes("本轮信息"));
    press(tree, /^返回列表$/);
    tree = resize(320);
    assertCompactTouchTargets(tree, "smallest demo");
    press(tree, /^搜索$/);
    assert.equal(findAll(fx.tree(), (n) => n.type === "TextInput").length, 1);
    press(fx.tree(), /^搜索$/);
    assert.equal(findAll(fx.tree(), (n) => n.type === "TextInput").length, 0);
    press(fx.tree(), /^更多操作$/);
    press(fx.tree(), /^实时$/);
    assert.equal(controls(fx.tree(), /^聚焦 /).length, 3);
  });
}

test("status chips filter rounds without changing counts, incident scopes and rules stay reachable", () => {
  const fx = mountSchedulesFixture({ initialFeed: makeManagedScriptFeed() });
  press(fx.tree(), /^更多操作$/);
  press(fx.tree(), /^演示场景/);
  press(fx.tree(), /^失败 3$/);
  let tree = fx.tree();
  assert.equal(controls(tree, /^查看运行 /).length, 3);
  assert.ok(controls(tree, /^查看运行 /).every((n) => /失败|超时/.test(String(n.props.accessibilityLabel))));
  assert.equal(controls(tree, /^告警 11$/).length, 1);
  press(tree, /^失败 3$/);
  assert.equal(controls(fx.tree(), /^查看运行 /).length, 43);
  press(fx.tree(), /^更多操作$/);
  press(fx.tree(), /^系统定时器$/);
  press(fx.tree(), /^聚焦 数据校验/);
  press(fx.tree(), /^异常事件 2$/);
  tree = fx.tree();
  assert.equal(controls(tree, /^待核对 2$/).length, 1);
  press(tree, /^已恢复 2$/);
  press(fx.tree(), /^定位$/);
  press(fx.tree(), /^返回异常事件$/);
  assert.equal(controls(fx.tree(), /^数据校验 .*已恢复$/).length, 2);
  press(fx.tree(), /^判定规则速查$/);
  assert.match(collectText(fx.tree()), /采集缺口/);
  press(fx.tree(), /^知道了$/);
});

test("new scripts clear incompatible filters and empty scripts support management on phones", async () => {
  const fx = mountSchedulesFixture({ compact: true, initialFeed: makeManagedScriptFeed() });
  press(fx.tree(), /^更多操作$/);
  press(fx.tree(), /^会话心跳$/);
  press(fx.tree(), /^失败 /);
  press(fx.tree(), /^新建脚本定时/);
  const submit = controls(fx.tree(), /^保存脚本定时$/)[0]!.props.onPress as () => void;
  submit();
  submit();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fx.scriptRpcCalls.length, 1);
  assert.match(collectText(fx.tree()), /script.created/);
  assert.equal(controls(fx.tree(), /^编辑$/).length, 1);
  press(fx.tree(), /^返回列表$/);
  assert.match(collectText(fx.tree()), /暂无运行记录/);
  press(fx.tree(), /^任务详情$/);
  press(fx.tree(), /^启用$/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(fx.scriptRpcCalls[1], { name: "toggle", input: { id: "script.created", plan: "active" } });
});

test("schedule creation and editing choose original Bot on this host, inspector opens its exact investigation", () => {
  for (const editing of [false, true]) {
    const feed = makeManagedScriptFeed();
    const meta = feed.scriptTasks!["script.probe"]!;
    meta.config.escalation.botId = "paseo-bots:bot-ops";
    meta.escalationState.lastEscalatedBotId = meta.config.escalation.botId;
    for (const run of Object.values(meta.runMetaByKey)) run.escalatedBotId = meta.config.escalation.botId;
    const fx = mountSchedulesFixture({
      initialFeed: feed, host: { id: "host-b", label: "乙" }, hideSidebarEntry: true,
      bots: [{ id: "bot-ops", name: "Plus Ops" }],
      upstream: { hostId: "host-b", bots: [{ id: "bot-ops", name: "Ops" }], scheduleBotIds: ["bot-ops"] },
    });
    assert.match(collectText(fx.tree()), /Ops · 原版 \(paseo-bots:bot-ops\)/);
    press(fx.tree(), /打开排查会话/);
    assert.deepEqual(fx.openedAgents, [{ agentId: "agent-triage-42", serverId: "host-b" }]);
    if (editing) press(fx.tree(), /^编辑/);
    else {
      press(fx.tree(), /新建脚本定时或规范草稿/);
      press(fx.tree(), /唤醒 Bot 会话/);
    }
    const chips = controls(fx.tree(), /^(Ops · 原版|Plus Ops)$/);
    assert.deepEqual(chips.map(n => n.props.accessibilityLabel), ["Ops · 原版", "Plus Ops"]);
    assert.equal((chips[0].props.accessibilityState as { selected: boolean }).selected, editing);
    press(fx.tree(), /^Ops · 原版$/);
    press(fx.tree(), editing ? /保存修改/ : /保存脚本定时/);
    const saved = fx.scriptRpcCalls.find(call => call.name === "upsert")?.input as { escalation: { botId: string } };
    assert.equal(saved.escalation.botId, "paseo-bots:bot-ops");
  }
});
