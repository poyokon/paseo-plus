import { registerCredentialFooter } from "./client/secret-input/footer";
import { registerOutlineFooter } from "./client/outline/footer";
import { OutlineSettings } from "./client/outline/settings";
import { OutlineAgentPanel } from "./client/outline/panel";
import { OUTLINE_ID } from "./shared/outline";
import type { PluginAgentCommandContext, PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { providerGlyphs } from "./shared/providers";
import { ProviderSettings } from "./client/provider-settings";
import { Platform } from "react-native";
import { installDeepSeekPickerIcon } from "./client/web";
import { BOTS_SCREEN_ID, createBotLauncher } from "./client/bots/launch";
import { BotProjectPickerFilter } from "./client/bots/project-picker-filter";
import { BotComposer, BotShortcuts } from "./client/bots/quick-start";
import { BotAgentPanel } from "./client/bots/agent-panel";
import { BotsSettingsScreen } from "./client/bots/settings-screen";
import { BotsSidebarItem } from "./client/bots/panel-header";
import { createBotListScope } from "./client/bots/store";
import { BotsScreen } from "./client/bots/screen";
import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
  PluginWorkspaceCommandContext,
} from "@getpaseo/plugin/client";
import { AutoReviewSettingsScreen } from "./client/auto-review-settings";
import { AutoTitleSettingsScreen } from "./client/auto-title/settings-screen";
import { ConversationCard } from "./client/factory/conversation-card";
import { conversationRuns, conversationSummary } from "./client/factory/conversation-model";
import { registerConversationPill } from "./client/factory/conversation-pill";
import { registerConversationTimeline } from "./client/factory/conversation-timeline";
import { FactoryPanel } from "./client/factory/panel";
import { FactoryQuickPanel } from "./client/factory/quick-panel";
import { FactoryScreen, FactorySidebarItem } from "./client/factory/screen";
import { FactorySettingsScreen } from "./client/factory/settings";
import { connectFactoryStore, openFactoryPanel, withFactoryStore } from "./client/factory/store";
import { FactoryWorkspaceBadge } from "./client/factory/workspace-badge";
import { FingerprintAgentPanel } from "./client/fingerprint/panel";
import { mountFingerprintPills } from "./client/fingerprint/pills";
import { FingerprintSettingsScreen } from "./client/fingerprint/settings-screen";
import { connectFingerprintStore, withFingerprintStore } from "./client/fingerprint/store";
import { connectLiveSpeedHost } from "./client/live-speed/host-registry";
import { LiveSpeedScreen } from "./client/live-speed/screen";
import { LiveSpeedSidebarItem } from "./client/live-speed/sidebar";
import { mountNextPromptPills } from "./client/next-prompt/pills";
import { NextPromptSettingsScreen } from "./client/next-prompt/settings-screen";
import { connectNextPromptStore } from "./client/next-prompt/store";
import { registerPromptBookmarkPills } from "./client/prompt-bookmark-popover";
import { PromptBookmarkSettings } from "./client/prompt-bookmark-settings";
import { QuickChoicesBlockItem, QuickChoicesTextItem } from "./client/quick-choices/card";
import { QuickChoicesSettingsScreen } from "./client/quick-choices/settings-screen";
import { RichReplyBlockItem } from "./client/rich-reply/card";
import { RichReplySettingsScreen } from "./client/rich-reply/settings-screen";
import {
  registerSecretInputPills,
  SecretInputAgentPanel,
} from "./client/secret-input/popover";
import { WorktreesScreen } from "./client/worktrees/screen";
import { SupervisorSettingsScreen } from "./client/supervisor-settings";
import { supervisorSettings } from "./shared/supervisor-workspaces";
import { WORKTREES_SCREEN_ID } from "./shared/worktrees";
import { connectSidebarPending } from "./client/sidebar-view/use-pending";
import { GroupedSidebarView } from "./client/sidebar-view/view";
import { connectTodoHost } from "./client/todos/host-registry";
import { TodosScreen, TodosSidebarItem } from "./client/todos/screen";
import { CaptureAnchor, type CaptureOpeners, type CaptureTarget } from "./client/todos/dialogs";
import { TODOS_SCREEN_ID } from "./shared/todos";
import { SchedulesScreen, SchedulesSidebarItem } from "./client/schedules/screen";
import { SCHEDULES_SCREEN_ID } from "./shared/schedules";
import { DesignInboxScreen, DesignInboxSidebarItem } from "./client/design-inbox/screen";
import { DESIGN_INBOX_SCREEN_ID } from "./shared/design-inbox";
import { autoReviewSettings } from "./shared/auto-review";
import { AUTO_TITLE_SETTINGS_ID, renameAgentTitleRpc } from "./shared/auto-title";
import {
  FACTORY_PANEL_ID,
  FACTORY_SCREEN_ID,
  FACTORY_SETTINGS_ID,
  factoryStartRunRpc,
} from "./shared/factory";
import { parseFactoryCard } from "./shared/factory-card";
import { parseFactoryPanel } from "./shared/factory-panel";
import {
  FINGERPRINT_PANEL_ID,
  FINGERPRINT_SETTINGS_ID,
} from "./shared/fingerprint";
import { LIVE_SPEED_SCREEN_ID } from "./shared/live-speed";
import { SETTINGS_ID as NEXT_PROMPT_SETTINGS_ID, refreshNextPromptRpc } from "./shared/next-prompt";
import {
  QUICK_CHOICES_BLOCK_KIND,
  QUICK_CHOICES_SETTINGS_ID,
  QUICK_CHOICES_SYSTEM_PROMPT,
  QUICK_CHOICES_TEXT_KIND,
  QUICK_CHOICES_TIMELINE_VERSION,
  quickChoicesBlockDataSchema,
  quickChoicesTextDataSchema,
} from "./shared/quick-choices";
import {
  RICH_REPLY_BLOCK_KIND,
  RICH_REPLY_SETTINGS_ID,
  RICH_REPLY_SYSTEM_PROMPT,
  RICH_REPLY_TIMELINE_VERSION,
  richReplyBlockDataSchema,
  splitRichReplyAndChoicesTimelineMessage,
} from "./shared/rich-reply";
import { SECRET_INPUT_PANEL_ID } from "./shared/secret-input";
import { SIDEBAR_VIEW_ID } from "./shared/sidebar-view";

type FactorySlashOrigin = {
  originAgentId: string;
  originWorkspaceId: string;
};

function normalizeNonEmptyId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveFactorySlashOrigin(
  commandContext: PluginWorkspaceCommandContext,
): FactorySlashOrigin | null {
  const workspaceId = normalizeNonEmptyId(commandContext.workspace?.id);
  if (!workspaceId || !("agent" in commandContext)) return null;
  const candidate = (commandContext as { agent?: unknown }).agent;
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  const record = candidate as Record<string, unknown>;
  const agentId = normalizeNonEmptyId(record.id);
  const agentWorkspaceId = normalizeNonEmptyId(record.workspaceId);
  if (!agentId || !agentWorkspaceId || agentWorkspaceId !== workspaceId) {
    return null;
  }
  return {
    originAgentId: agentId,
    originWorkspaceId: workspaceId,
  };
}

function openOutlineBeside(layout: PluginAgentCommandContext["workspaceLayout"], agentId: string) {
  layout.open({ panelId: OUTLINE_ID, params: { agentId } }, { placement: { type: "beside" } });
}

function openWorkspaceOutline(client: PluginClientContext, workspaceId: string) {
  const layout = client.workspaceLayout(workspaceId);
  const { tabs, panes, focusedTabId } = layout.get();
  const agents = new Map<string, string>();
  for (const tab of tabs) {
    if (tab.panelId !== "paseo/agent") continue;
    const id = normalizeNonEmptyId(tab.params.agentId);
    if (id) agents.set(tab.id, id);
  }
  const agentId = (focusedTabId && agents.get(focusedTabId))
    || panes.map(pane => pane.activeTabId && agents.get(pane.activeTabId)).find(Boolean)
    || agents.values().next().value;
  if (agentId) openOutlineBeside(layout, agentId);
  else console.info("[session-outline] 请先在当前工作区打开会话");
}

function registerWorkspaceHeaderButtons(client: PluginClientContext) {
  type Button = PluginButtonRegistration<PluginText>;
  const buttons = new Map<string, { factory: Button; outline?: Button }>();
  let disposed = false;
  let release: (() => void) | undefined;

  function add(workspaceId: string) {
    if (disposed) return;
    let pair = buttons.get(workspaceId);
    if (!pair) {
      const factory = client.addHeaderButton({
        id: "open-software-factory",
        workspaceId,
        button: {
          title: "打开软件工厂看板", icon: "Factory",
          behavior: { kind: "action", onPress: () => openFactoryPanel(client.workspaceLayout(workspaceId)) },
        },
      });
      pair = { factory };
      buttons.set(workspaceId, pair);
    }
    pair.outline ??= client.addHeaderButton({
      id: "open-session-outline",
      workspaceId,
      button: {
        title: "打开会话大纲", icon: "ListTree",
        behavior: { kind: "action", onPress: () => openWorkspaceOutline(client, workspaceId) },
      },
    });
  }

  function remove(workspaceId: string) {
    const pair = buttons.get(workspaceId);
    pair?.factory.remove();
    pair?.outline?.remove();
    buttons.delete(workspaceId);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  async function connect() {
    if (disposed) return;
    let failed = false;
    function retry(error: unknown) {
      if (disposed || failed) return;
      failed = true;
      console.warn("[software-factory] workspace buttons unavailable, retrying:", error);
      timer = setTimeout(connect, Math.min(30_000, 500 * 2 ** failures));
      failures = Math.min(failures + 1, 6);
      release?.();
      release = undefined;
    }
    function attempt(action: () => void) {
      if (disposed || failed) return;
      try {
        action();
      } catch (error) {
        retry(error);
      }
    }
    try {
      const { subscription } = await client.paseo.workspaces.list({ subscribe: {} });
      const stop = () => { void subscription.release().catch(error => console.warn("[software-factory] release failed", error)); };
      if (disposed) {
        stop();
        return;
      }
      release = stop;
      void subscription.ready.catch(retry);
      const unsubscribe = subscription.subscribe({
        error: retry,
        snapshot({ entries }) {
          attempt(() => {
            const visible = new Set(entries.map(workspace => workspace.id));
            for (const id of buttons.keys()) if (!visible.has(id)) remove(id);
            for (const id of visible) add(id);
            failures = 0;
          });
        },
        update(message) {
          if (message.type !== "workspace_update") return;
          const event = message.payload;
          attempt(() => {
            if (event.kind === "upsert") add(event.workspace.id);
            else remove(event.id);
          });
        },
      });
      if (failed || disposed) unsubscribe();
      else release = () => { unsubscribe(); stop(); };
    } catch (error) {
      retry(error);
    }
  }
  void connect();

  return () => {
    disposed = true;
    clearTimeout(timer);
    release?.();
    for (const id of buttons.keys()) remove(id);
  };
}

export default function contribute(client: PluginClientContext) {
  const removeFactoryPanel = client.addWorkspacePanel({
    id: FACTORY_PANEL_ID, title: "软件工厂", icon: "Factory", locations: ["workspace", "explorer"],
    Component: withFactoryStore(client, FactoryPanel),
  });
  const removeFactoryScreen = client.addScreen({
    id: FACTORY_SCREEN_ID, title: "软件工厂总览", Component: withFactoryStore(client, FactoryScreen),
  });
  const removeFactorySidebar = client.addSidebarHeaderItem({
    id: FACTORY_SCREEN_ID, title: "软件工厂", Component: withFactoryStore(client, FactorySidebarItem),
  });
  const removeFactoryBadge = client.addWorkspaceRowBadgeItem({
    id: FACTORY_PANEL_ID, title: "软件工厂", icon: "Factory", Component: withFactoryStore(client, FactoryWorkspaceBadge),
  });
  const removeFactorySettings = client.addSettingsScreen({
    id: FACTORY_SETTINGS_ID, title: "软件工厂", icon: "Factory", Component: withFactoryStore(client, FactorySettingsScreen),
  });
  const removeFactoryWorkspaceCommand = client.addCommandCenterItem({
    id: "open-software-factory-panel", title: "打开软件工厂看板", icon: "Factory", context: "workspace",
    onSelect: ({ workspaceLayout }) => openFactoryPanel(workspaceLayout),
  });
  const removeFactoryOverviewCommand = client.addCommandCenterItem({
    id: "open-software-factory-overview", title: "打开软件工厂总览", icon: "Factory", context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: FACTORY_SCREEN_ID }),
  });
  const removeFactorySlashCommand = client.addSlashCommand({
    name: "factory",
    description: "在当前工作区启动软件工厂负责人调查并打开成果单",
    argumentHint: "[需求描述，留空则打开成果单]",
    context: "workspace",
    async onSubmit(commandContext) {
      const { workspace, workspaceLayout, rpc, args } = commandContext;
      const requirement = args.trim();
      if (!requirement) {
        openFactoryPanel(workspaceLayout);
        return;
      }
      const origin = resolveFactorySlashOrigin(commandContext);
      const { run } = await rpc(factoryStartRunRpc, {
        workspaceId: workspace.id,
        requirement,
        ...(origin
          ? {
              originAgentId: origin.originAgentId,
              originWorkspaceId: origin.originWorkspaceId,
              stopAt: "preview" as const,
            }
          : {}),
      });
      openFactoryPanel(workspaceLayout, run.id);
    },
  });
  const removeWorkspaceHeaderButtons = registerWorkspaceHeaderButtons(client);
  const stopFactoryStore = connectFactoryStore(client);
  const removeConversationTimeline = registerConversationTimeline(
    client,
    ConversationCard,
    parseFactoryCard,
    FactoryQuickPanel,
    parseFactoryPanel,
  );
  const removeConversationPill = registerConversationPill(client, ConversationCard, {
    conversationRuns,
    conversationSummary,
  });
  const removeBookmarkSettings = client.addSettingsScreen({
    id: "prompt-bookmarks",
    title: "常用提示词",
    icon: "Bookmark",
    Component: PromptBookmarkSettings,
  });
  const removeNextPromptSettings = client.addSettingsScreen({
    id: NEXT_PROMPT_SETTINGS_ID,
    title: "Next Prompt",
    icon: "Sparkles",
    Component: NextPromptSettingsScreen,
  });
  const removeProviderSettings = client.addSettingsScreen({
    id: "acp-providers", title: "ACP 提供商", icon: "Plug", Component: ProviderSettings,
  });
  const removeAutoTitleSettings = client.addSettingsScreen({
    id: AUTO_TITLE_SETTINGS_ID,
    title: "会话自动命名",
    icon: "Tag",
    Component: AutoTitleSettingsScreen,
  });
  const removeAutoReviewSettings = client.addSettingsScreen({
    id: autoReviewSettings.id,
    title: "自动审批",
    icon: "ShieldCheck",
    Component: AutoReviewSettingsScreen,
  });
  const removeFingerprintSettings = client.addSettingsScreen({
    id: FINGERPRINT_SETTINGS_ID,
    title: "会话指纹",
    icon: "Fingerprint",
    Component: FingerprintSettingsScreen,
  });
  const removeFingerprintPanel = client.addAgentPanel({
    id: FINGERPRINT_PANEL_ID,
    title: "会话指纹",
    icon: "Fingerprint",
    Component: withFingerprintStore(client, FingerprintAgentPanel),
  });
  const removeSecretInputPanel = client.addAgentPanel({
    id: SECRET_INPUT_PANEL_ID,
    title: "凭据",
    icon: "KeyRound",
    Component: SecretInputAgentPanel,
  });
  const removeSecretInputCommand = client.addCommandCenterItem({
    id: "open-secret-input",
    title: "打开凭据",
    icon: "KeyRound",
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: SECRET_INPUT_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });
  const removeFingerprintCommand = client.addCommandCenterItem({
    id: "open-session-fingerprint",
    title: "打开当前会话指纹面板",
    icon: "Fingerprint",
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: FINGERPRINT_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });
  const stopLiveSpeedHost = connectLiveSpeedHost(client);
  const removeLiveSpeedScreen = client.addScreen({
    id: LIVE_SPEED_SCREEN_ID,
    title: "Token 与速度",
    Component: LiveSpeedScreen,
  });
  const removeLiveSpeedSidebar = client.addSidebarHeaderItem({
    id: LIVE_SPEED_SCREEN_ID,
    title: "Token 与速度",
    Component: LiveSpeedSidebarItem,
  });
  const { Provider: BotList, dispose: disposeBotList } = createBotListScope(client);
  const launcher = createBotLauncher(input => client.openScreen(input));
  const removeBotsSidebar = client.addSidebarHeaderItem({
    id: BOTS_SCREEN_ID, title: "Bots", Component: props => <BotList><BotsSidebarItem {...props} launcher={launcher} /></BotList>,
  });
  const removeSupervisorSettings = client.addSettingsScreen({
    id: supervisorSettings.id, title: "工作区管理", icon: "GitBranch", Component: props => <BotList><SupervisorSettingsScreen {...props} /></BotList>,
  });
  const removeWorktreesScreen = client.addScreen({
    id: WORKTREES_SCREEN_ID, title: "Worktree 管理", Component: WorktreesScreen,
  });
  const removeWorktreesCommand = client.addCommandCenterItem({
    id: "open-worktrees",
    title: "Worktree 管理",
    icon: "GitBranch",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: WORKTREES_SCREEN_ID });
    },
  });
  const stopTodoHost = connectTodoHost(client, { openDraft: launcher.openDraft });
  const captureOpeners: CaptureOpeners = new Map();
  let pendingCapture: CaptureTarget | undefined;
  let request = 0;
  const removeTodos = [
    client.addComposerItem({ id: "todo-capture", Component: props =>
      <CaptureAnchor theme={props.theme} openers={captureOpeners} /> }),
    client.addSidebarHeaderItem({ id: TODOS_SCREEN_ID, title: "待办", Component: TodosSidebarItem }),
    client.addScreen({ id: TODOS_SCREEN_ID, title: "待办事项", Component: props =>
      <BotList><TodosScreen key={JSON.stringify([props.host.id, props.params.agentId, props.params.capture])} {...props} launcher={launcher}
        initialCapture={props.params.capture === String(request) && pendingCapture?.hostId === props.host.id ? pendingCapture : undefined}
        clearCapture={() => { if (props.params.capture === String(request)) pendingCapture = undefined; }} /></BotList> }),
    client.addCommandCenterItem({
      id: "todos-open", title: "打开待办事项", context: "global", icon: "ListChecks",
      onSelect: ({ openScreen }) => openScreen({ screenId: TODOS_SCREEN_ID }),
    }),
    client.addCommandCenterItem({
      id: "todos-capture", title: "将当前会话转入待办", context: "agent", icon: "ListChecks",
      onSelect: ({ agent, workspace, openScreen }) => openScreen({
        screenId: TODOS_SCREEN_ID, params: { agentId: agent.id, workspaceId: workspace.id },
      }),
    }),
    client.addSlashCommand({
      name: "todo", context: "agent", description: "保存会话断点到待办", argumentHint: "[备注]",
      onSubmit({ agent, workspace, args, openScreen, composers }) {
        const target = { agentId: agent.id, workspaceId: workspace.id, hostId: agent.hostId,
          title: agent.title || workspace.title || "未命名会话", note: args.trim() };
        for (const composer of composers({ agentId: agent.id })) {
          const open = captureOpeners.get(composer);
          if (open) return open(target);
        }
        pendingCapture = target;
        openScreen({ screenId: TODOS_SCREEN_ID, params: { capture: String(++request) } });
      },
    }),
  ];
  const removeSchedules = [
    client.addSidebarHeaderItem({
      id: SCHEDULES_SCREEN_ID,
      title: "定时任务",
      Component: SchedulesSidebarItem,
    }),
    client.addScreen({
      id: SCHEDULES_SCREEN_ID,
      title: "定时任务",
      Component: SchedulesScreen,
    }),
    client.addCommandCenterItem({
      id: "schedules-open",
      title: "打开定时任务中心",
      context: "global",
      icon: "CalendarClock",
      onSelect: ({ openScreen }) => openScreen({ screenId: SCHEDULES_SCREEN_ID }),
    }),
  ];
  const removeDesignInbox = [
    client.addSidebarHeaderItem({
      id: DESIGN_INBOX_SCREEN_ID,
      title: "设计学习",
      Component: DesignInboxSidebarItem,
    }),
    client.addScreen({
      id: DESIGN_INBOX_SCREEN_ID,
      title: "设计学习",
      Component: DesignInboxScreen,
    }),
    client.addCommandCenterItem({
      id: "open-design-inbox",
      title: "打开设计学习收件箱",
      context: "global",
      icon: "BookOpen",
      onSelect: ({ openScreen }) => openScreen({ screenId: DESIGN_INBOX_SCREEN_ID }),
    }),
  ];
  const openBotsScreen = launcher.openScreen;
  const removeBotShortcuts = client.addNewWorkspaceItem({
    id: "bot-shortcuts", Component: props => <BotList><BotShortcuts {...props} launcher={launcher} /></BotList>,
  });
  const removeBotProjectPickerFilter = client.addNewWorkspaceItem({
    id: "bot-project-filter", Component: props => <BotList><BotProjectPickerFilter {...props} /></BotList>,
  });
  const removeBotComposer = client.addComposerItem({
    id: "bot-composer", Component: props => <BotList><BotComposer {...props} launcher={launcher} /></BotList>,
  });
  const botWorkspaceLayout: typeof client.workspaceLayout = (workspaceId) => client.workspaceLayout(workspaceId);
  const removeBotsSettings = client.addSettingsScreen({
    id: "bots", title: "Bots", icon: "Bot", Component: BotsSettingsScreen,
  });
  const removeBotsScreen = client.addScreen({ id: BOTS_SCREEN_ID, title: "Bots",
    Component: withFactoryStore(client, (props: Omit<Parameters<typeof BotsScreen>[0], "launcher" | "openScreen" | "openSettings" | "workspaceLayout" | "composers">) =>
      <BotList><BotsScreen {...props} composers={selector => client.composers(selector)} launcher={launcher} openScreen={openBotsScreen} openSettings={(id) => client.openSettings(id)}
        workspaceLayout={botWorkspaceLayout} /></BotList>) });
  function openOutline({ agent, workspaceLayout }: PluginAgentCommandContext) {
    openOutlineBeside(workspaceLayout, agent.id);
  }
  const removeOutline = [
    registerOutlineFooter(client),
    client.addSettingsScreen({ id: OUTLINE_ID, title: "会话大纲", icon: "ListTree", Component: OutlineSettings }),
    client.addAgentPanel({ id: OUTLINE_ID, title: "会话大纲", icon: "ListTree",
      locations: ["explorer", "workspace"], Component: withFactoryStore(client, (props: PluginAgentPanelProps) =>
        <BotList><OutlineAgentPanel {...props} /></BotList>) }),
    client.addCommandCenterItem({ id: "open-outline", title: "并排打开会话大纲", icon: "ListTree",
      context: "agent", onSelect: openOutline }),
    client.addSlashCommand({ name: "outline", description: "并排打开会话大纲", argumentHint: "",
      context: "agent", onSubmit: openOutline }),
  ];
  const removeBotProfile = client.addAgentPanel({
    id: "bots-profile", title: "Bot 档案", icon: "Bot",
    Component: withFactoryStore(client, (props: Omit<Parameters<typeof BotAgentPanel>[0], "openScreen" | "workspaceLayout" | "openDraft">) =>
      <BotList><BotAgentPanel {...props} openDraft={launcher.openDraft} openScreen={openBotsScreen} workspaceLayout={botWorkspaceLayout} /></BotList>),
  });
  const removeCreateBotCommand = client.addCommandCenterItem({
    id: "bots-create", title: "新建 Bot", icon: "Plus", context: "global",
    onSelect: () => openBotsScreen({ screenId: BOTS_SCREEN_ID, params: { action: "create" } }),
  });
  const removeAdoptBotCommand = client.addCommandCenterItem({
    id: "bots-adopt-current", title: "收编当前会话为 Bot", icon: "Sparkles", context: "agent",
    onSelect: ({ agent }) => openBotsScreen({ screenId: BOTS_SCREEN_ID, params: { action: "adopt", agentId: agent.id } }),
  });
  const removeManageBotsCommand = client.addCommandCenterItem({
    id: "bots-manage", title: "管理 Bots", icon: "ListChecks", context: "global",
    onSelect: () => openBotsScreen({ screenId: BOTS_SCREEN_ID }),
  });
  const stopSidebarPending = connectSidebarPending(client);
  const FactoryGroupedSidebarView = withFactoryStore(client, GroupedSidebarView);
  const removeGroupedSidebarView = client.addSidebarView({
    id: SIDEBAR_VIEW_ID,
    title: "分组折叠项目视图",
    description: "按名称前缀或目录路径多级递归分组折叠，提供未读、待处理、运行中、工厂任务、工厂执行中、最近与置顶分区，支持快捷归档与实时搜索。",
    Component: props => <BotList><FactoryGroupedSidebarView {...props} openUpstream={launcher.openUpstream} /></BotList>,
  });
  const removeLiveSpeedCommand = client.addCommandCenterItem({
    id: "open-live-speed",
    title: "打开 Token 与速度大盘",
    icon: "Gauge",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: LIVE_SPEED_SCREEN_ID });
    },
  });
  const removeInsightsCommand = client.addCommandCenterItem({
    id: "open-insights", title: "打开智能分析", icon: "Sparkles", context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: LIVE_SPEED_SCREEN_ID, params: { tab: "insights" } });
    },
  });
  const removeFingerprintOverviewCommand = client.addCommandCenterItem({
    id: "open-fingerprint-overview",
    title: "打开会话指纹总览",
    icon: "Fingerprint",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: LIVE_SPEED_SCREEN_ID, params: { tab: "fingerprint" } });
    },
  });
  const removeBookmarkPills = registerPromptBookmarkPills(client);
  const removeCredentialFooter = registerCredentialFooter(client);
  const removeSecretInputPills = registerSecretInputPills(client);
  const unmountNextPromptPills = mountNextPromptPills(client);
  const stopNextPromptStore = connectNextPromptStore(client);
  const unmountFingerprintPills = mountFingerprintPills(client);
  const stopFingerprintStore = connectFingerprintStore(client);
  const removeSecretSlashCommand = client.addSlashCommand({
    name: "secret",
    description: "打开密码库和临时凭据",
    argumentHint: "",
    context: "agent",
    onSubmit({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: SECRET_INPUT_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });
  const removeNextSlashCommand = client.addSlashCommand({
    name: "next",
    description: "手动预测当前会话的下一步提示词建议",
    argumentHint: "",
    context: "agent",
    async onSubmit({ agent, workspace, rpc }) {
      const result = await rpc(refreshNextPromptRpc, {
        agentId: agent.id,
        workspaceId: workspace.id,
      });
      if (!result.ok && result.error) {
        throw new Error(result.error);
      }
    },
  });
  const removeTitleSlashCommand = client.addSlashCommand({
    name: "title",
    description: "按规则自动生成当前会话规范标题，或直接传入自定义标题改名",
    argumentHint: "[自定义标题，留空则自动生成]",
    context: "agent",
    async onSubmit({ agent, rpc, args }) {
      const custom = args.trim();
      const result = await rpc(renameAgentTitleRpc, {
        agentId: agent.id,
        ...(custom ? { title: custom } : {}),
      });
      if (!result.ok && result.error) {
        throw new Error(result.error);
      }
    },
  });
  const removeQuickChoicesTransformer = client.addTimelineTransformer({
    id: "paseo-plus-quick-choices",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      return splitRichReplyAndChoicesTimelineMessage(item.text, phase, item.messageId);
    },
  });
  const removeRichReplyBlockRenderer = client.addTimelineRenderer({
    kind: RICH_REPLY_BLOCK_KIND,
    version: RICH_REPLY_TIMELINE_VERSION,
    schema: richReplyBlockDataSchema,
    Component: RichReplyBlockItem,
  });
  const removeQuickChoicesBlockRenderer = client.addTimelineRenderer({
    kind: QUICK_CHOICES_BLOCK_KIND,
    version: QUICK_CHOICES_TIMELINE_VERSION,
    schema: quickChoicesBlockDataSchema,
    Component: QuickChoicesBlockItem,
  });
  const removeQuickChoicesTextRenderer = client.addTimelineRenderer({
    kind: QUICK_CHOICES_TEXT_KIND,
    version: QUICK_CHOICES_TIMELINE_VERSION,
    schema: quickChoicesTextDataSchema,
    Component: QuickChoicesTextItem,
  });
  const removeQuickChoicesSettings = client.addSettingsScreen({
    id: QUICK_CHOICES_SETTINGS_ID,
    title: "快捷选项",
    icon: "ListChecks",
    Component: QuickChoicesSettingsScreen,
  });
  const removeRichReplySettings = client.addSettingsScreen({
    id: RICH_REPLY_SETTINGS_ID,
    title: "结构化回复",
    icon: "LayoutList",
    Component: RichReplySettingsScreen,
  });
  const removeReplySlashCommand = client.addSlashCommand({
    name: "reply",
    description: "在当前会话启用结构化回复，长回复分区默认展开，可手动折叠",
    argumentHint: "[补充说明]",
    context: "agent",
    async onSubmit({ args, paseo, agent }) {
      const trimmed = args.trim();
      const prompt = trimmed
        ? `${RICH_REPLY_SYSTEM_PROMPT}\n\n请从现在起遵循上述结构化回复规则。\n\n${trimmed}`
        : `${RICH_REPLY_SYSTEM_PROMPT}\n\n请简短确认，并从现在起遵循上述结构化回复规则。`;
      await paseo.agents.ref(agent.id).send(prompt);
    },
  });
  const removeChoicesSlashCommand = client.addSlashCommand({
    name: "choices",
    description: "在当前会话启用快捷选项，待选项集中在消息末尾的可点击卡片",
    argumentHint: "[补充说明]",
    context: "agent",
    async onSubmit({ args, paseo, agent }) {
      const trimmed = args.trim();
      const prompt = trimmed
        ? `${QUICK_CHOICES_SYSTEM_PROMPT}\n\n请从现在起遵循上述快捷选项规则。\n\n${trimmed}`
        : `${QUICK_CHOICES_SYSTEM_PROMPT}\n\n请简短确认，并从现在起遵循上述快捷选项规则。`;
      await paseo.agents.ref(agent.id).send(prompt);
    },
  });

  const removeDeepSeekIcon = installDeepSeekPickerIcon(Platform.OS, () => client.rpc(providerGlyphs, {}));
  return () => {
    removeDeepSeekIcon?.();
    removeChoicesSlashCommand();
    for (const remove of removeSchedules) remove();
    for (const remove of removeTodos) remove();
    stopTodoHost();
    removeReplySlashCommand();
    removeRichReplySettings();
    removeQuickChoicesSettings();
    removeQuickChoicesTextRenderer();
    removeQuickChoicesBlockRenderer();
    removeRichReplyBlockRenderer();
    removeQuickChoicesTransformer();
    removeConversationPill();
    removeConversationTimeline();
    stopFactoryStore();
    removeWorkspaceHeaderButtons();
    removeFactorySlashCommand();
    for (const remove of removeDesignInbox) remove();
    removeFactoryOverviewCommand();
    removeFactoryWorkspaceCommand();
    removeFactorySettings();
    removeFactoryBadge();
    removeFactorySidebar();
    removeFactoryScreen();
    removeFactoryPanel();
    removeInsightsCommand();
    removeFingerprintOverviewCommand();
    removeLiveSpeedCommand();
    removeManageBotsCommand();
    removeAdoptBotCommand();
    removeCreateBotCommand();
    for (const remove of removeOutline) remove();
    removeBotProfile();
    removeBotComposer();
    removeBotProjectPickerFilter();
    removeBotShortcuts();
    removeBotsSidebar();
    removeBotsScreen();
    removeBotsSettings();
    disposeBotList();
    removeGroupedSidebarView();
    stopSidebarPending();
    removeWorktreesCommand();
    removeWorktreesScreen();
    removeSupervisorSettings();
    removeLiveSpeedSidebar();
    removeLiveSpeedScreen();
    stopLiveSpeedHost();
    removeNextSlashCommand();
    removeTitleSlashCommand();
    removeSecretSlashCommand();
    unmountFingerprintPills();
    stopFingerprintStore();
    removeCredentialFooter();
    removeSecretInputPills();
    removeSecretInputCommand();
    removeSecretInputPanel();
    removeFingerprintCommand();
    removeFingerprintPanel();
    removeFingerprintSettings();
    unmountNextPromptPills();
    stopNextPromptStore();
    removeBookmarkPills();
    removeNextPromptSettings();
    removeProviderSettings();
    removeAutoTitleSettings();
    removeAutoReviewSettings();
    removeBookmarkSettings();
  };
}
