import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AutoReviewSettingsScreen } from "./client/auto-review-settings";
import { FingerprintAgentPanel } from "./client/fingerprint/panel";
import { mountFingerprintPills } from "./client/fingerprint/pills";
import { FingerprintSettingsScreen } from "./client/fingerprint/settings-screen";
import { connectFingerprintStore } from "./client/fingerprint/store";
import { LiveSpeedScreen } from "./client/live-speed/screen";
import { LiveSpeedSidebarItem } from "./client/live-speed/sidebar";
import { LocationSettings } from "./client/location-settings";
import { mountNextPromptPills } from "./client/next-prompt/pills";
import { NextPromptSettingsScreen } from "./client/next-prompt/settings-screen";
import { connectNextPromptStore } from "./client/next-prompt/store";
import { registerPromptBookmarkPills } from "./client/prompt-bookmark-popover";
import { PromptBookmarkSettings } from "./client/prompt-bookmark-settings";
import { RepositoryField, RepositoryIsolationField } from "./client/repository-field";
import {
  registerSecretInputPills,
  SecretInputAgentPanel,
} from "./client/secret-input/popover";
import { GroupedSidebarView } from "./client/sidebar-view/view";
import { autoReviewSettings } from "./shared/auto-review";
import {
  FINGERPRINT_PANEL_ID,
  FINGERPRINT_SETTINGS_ID,
} from "./shared/fingerprint";
import { LIVE_SPEED_SCREEN_ID } from "./shared/live-speed";
import { SETTINGS_ID as NEXT_PROMPT_SETTINGS_ID, refreshNextPromptRpc } from "./shared/next-prompt";
import { SECRET_INPUT_PANEL_ID } from "./shared/secret-input";
import { SIDEBAR_VIEW_ID } from "./shared/sidebar-view";

export default function contribute(client: PluginClientContext) {
  const removeRepository = client.addNewWorkspaceItem({ id: "repository", Component: RepositoryField });
  const removeIsolation = client.addNewWorkspaceItem({ id: "repository-isolation", Component: RepositoryIsolationField });
  const removeSettings = client.addSettingsScreen({
    id: "location",
    title: "Worktree 位置",
    icon: "Folder",
    Component: LocationSettings,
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
    Component: FingerprintAgentPanel,
  });
  const removeSecretInputPanel = client.addAgentPanel({
    id: SECRET_INPUT_PANEL_ID,
    title: "临时加密输入",
    icon: "KeyRound",
    Component: SecretInputAgentPanel,
  });
  const removeSecretInputCommand = client.addCommandCenterItem({
    id: "open-secret-input",
    title: "打开临时加密输入",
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
  const removeGroupedSidebarView = client.addSidebarView({
    id: SIDEBAR_VIEW_ID,
    title: "分组折叠项目视图",
    description: "按名称前缀或目录路径多级递归分组折叠，提供顶部未读/运行中/最近/置顶分区、空闲项目抽屉、快捷归档与实时搜索。",
    Component: GroupedSidebarView,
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
  const removeSecretInputPills = registerSecretInputPills(client);
  const unmountNextPromptPills = mountNextPromptPills(client);
  const stopNextPromptStore = connectNextPromptStore(client);
  const unmountFingerprintPills = mountFingerprintPills(client);
  const stopFingerprintStore = connectFingerprintStore(client);
  const removeSecretSlashCommand = client.addSlashCommand({
    name: "secret",
    description: "打开临时加密输入面板，安全暂存凭据并插入占位符",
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

  return () => {
    removeFingerprintOverviewCommand();
    removeLiveSpeedCommand();
    removeGroupedSidebarView();
    removeLiveSpeedSidebar();
    removeLiveSpeedScreen();
    removeNextSlashCommand();
    removeSecretSlashCommand();
    unmountFingerprintPills();
    stopFingerprintStore();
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
    removeAutoReviewSettings();
    removeBookmarkSettings();
    removeSettings();
    removeIsolation();
    removeRepository();
  };
}
