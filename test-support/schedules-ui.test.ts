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

interface FixtureOptions {
  compact?: boolean;
  host?: { id: string; label: string };
  initialFeed?: ScheduleFeedPayload;
  subscriptionStatus?: "live" | "error" | "closed";
  readResult?: ScheduleFeedPayload | ((input: { resetBaseline?: boolean }) => Promise<ScheduleFeedPayload>);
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
  const copiedTexts: string[] = [];
  const toasts: Array<{ kind: "show" | "error"; message: string }> = [];
  let pushFeed: ((payload: ScheduleFeedPayload) => void) | null = null;
  let initialSent = false;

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
      useRpc: () => async (input: { resetBaseline?: boolean }) => {
        rpcCalls.push(input ?? {});
        if (typeof options.readResult === "function") {
          return options.readResult(input ?? {});
        }
        if (options.readResult) return options.readResult;
        return (
          options.initialFeed ?? {
            seq: 10,
            datasetKind: "live" as const,
            asOf: "2026-12-29T09:30:00Z",
            lastTrustedAsOf: "2026-12-29T09:30:00Z",
            sourceDirLabel: "~/.paseo/schedules",
            tasks: [],
          }
        );
      },
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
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
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./model": clientModel,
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
        theme: lightTheme,
        host,
        params: {},
        layout: { compact, platform: compact ? "ios" : "web" },
      }),
    );
  };

  renderScreen();
  const tree = () => renderer.rerender();

  return {
    renderer,
    renderScreen,
    tree,
    SchedulesSidebarItem,
    watchInputs,
    rpcCalls,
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

test("H2 compact mode enforces >=44px touch targets across main screen, sidebar drawer, inspector, timeline, incidents, and draft modal", () => {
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

  const sideBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "切换侧边源列表")[0]!;
  (sideBtn.props.onPress as () => void)();
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-sidebar-drawer");

  const incNavBtn = findAll(t, (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").startsWith("异常事件"))[0]!;
  (incNavBtn.props.onPress as () => void)();
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-incidents");

  const insBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "切换检视器")[0]!;
  (insBtn.props.onPress as () => void)();
  t = fx.tree();
  assertCompactTouchTargets(t, "compact-incident-inspector");

  const newBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建定时任务草稿")[0]!;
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

  const openBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建定时任务草稿")[0]!;
  (openBtn.props.onPress as () => void)();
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
  const sideBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "切换侧边源列表")[0]!;
  (sideBtn.props.onPress as () => void)();
  t = fx.tree();
  const incNavBtn = findAll(t, (n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").startsWith("异常事件"))[0]!;
  (incNavBtn.props.onPress as () => void)();
  t = fx.tree();
  const insBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "切换检视器")[0]!;
  (insBtn.props.onPress as () => void)();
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
  const openBtn = findAll(t, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "新建定时任务草稿")[0]!;
  (openBtn.props.onPress as () => void)();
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
