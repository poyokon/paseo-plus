import type { PluginTheme } from "@getpaseo/plugin";
import { useHosts, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { BOTS_PREVIEW_SERVER_ID, botRecordSchema, type BotRecord } from "../../shared/bots";
import { Button, Notice } from "../ui/primitives";
import { font, radius } from "../ui/tokens";
import { BotsSection } from "./sidebar-section";
import { useBotList, type Bots } from "./store";
import { newBotDraft, type BotThreadSignal } from "./model";

type SampleTopic = {
  id: string;
  title: string;
  message: string;
  timestamp: string;
  unread: boolean;
  tone: BotThreadSignal["tone"];
};

type SampleBot = Pick<BotRecord, "id" | "name" | "avatar" | "pinned"> & { topics: SampleTopic[] };

function sampleBot(id: string, name: string, accent: string, topics: Array<[string, string, number, boolean, BotThreadSignal["tone"]?]>, pinned = false): SampleBot {
  return {
    id, name, avatar: { kind: "monogram", accent, value: name.slice(-1) }, pinned,
    topics: topics.map(([title, message, minutesAgo, unread, tone = "muted"], index) => ({
      id: `${id}-${index}`, title, message, timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(), unread, tone,
    })),
  };
}

const samples: SampleBot[] = [
  sampleBot("sample-1", "阿明", "#2563EB", [
    ["侧栏布局验收", "头像栏已经准备好，可以开始验收。", 2, false],
    ["带有长标题的侧栏适配检查：窄窗口下的话题标题、未读标记和活跃时间是否还能同时显示", "请把侧栏拖窄，再检查标题和时间。", 39, true],
    ["本周开发计划", "已更新本周的任务顺序。", 380, false],
  ], true),
  sampleBot("sample-2", "小安", "#7C3AED", [
    ["回归清单", "新增了键盘焦点和会话返回两项。", 7, true],
    ["边界用例", "已覆盖只有一个话题的会话。", 110, false],
  ]),
  { ...sampleBot("sample-3", "小星", "#B45309", [
    ["设计同步", "深色和浅色的选中样式已对齐。", 4, true],
    ["头像颜色", "正在核对头像的配色。", 90, false, "info"],
  ]), avatar: { kind: "icon", value: "Sparkles", accent: "#B45309" } },
  sampleBot("sample-4", "小源", "#0F766E", [
    ["数据整理", "示例数据已准备好。", 18, false, "warning"],
    ["多话题验证", "点击另一个头像可查看它的话题。", 28, true],
  ]),
  sampleBot("sample-5", "小禾", "#4D7C0F", [
    ["文案修订", "已更新头像的提示文案。", 21, false, "danger"],
    ["周报草稿", "周报还差预览验证结果。", 1520, true],
  ]),
  { ...sampleBot("sample-6", "小核 · 部署环境与构建记录助手", "#BE185D", []),
    avatar: { kind: "emoji", value: "🌱", accent: "#BE185D" } },

];

export function useBotsPreviewHost() {
  const hosts = useHosts();
  return hosts.length === 1 && hosts[0]?.serverId === BOTS_PREVIEW_SERVER_ID ? hosts[0] : undefined;
}

export function BotsPreviewSidebarItem({ theme, host: surfaceHost, layout }: PluginSidebarItemProps) {
  const host = useBotsPreviewHost();
  if (host?.status !== "online" || surfaceHost.id !== host.serverId) return null;
  return <BotsPreviewConnection theme={theme} compact={layout?.compact} />;
}

function BotsPreviewConnection({ theme, compact }: { theme: PluginTheme; compact?: boolean }) {
  const { snapshot, error } = useBotList();
  if (error) return <Notice theme={theme} tone="danger" message="无法连接 Bots 预览" />;
  return snapshot?.layoutPreview
    ? <BotsLayoutPreview theme={theme} compact={compact} />
    : snapshot ? <Notice theme={theme} tone="danger" message="未启用 Bots 隔离预览" /> : null;
}

const previewThemes: Record<"light" | "dark", PluginTheme> = {
  light: { colors: {
    surface0: "#ffffff", surface1: "#f6f7f9", surface2: "#e9edf4", border: "#cbd3df",
    foreground: "#172033", foregroundMuted: "#495770", accent: "#2459c3", accentForeground: "#ffffff",
    statusSuccess: "#217039", statusWarning: "#895100", statusDanger: "#aa2342",
  } },
  dark: { colors: {
    surface0: "#171b24", surface1: "#202633", surface2: "#2e394c", border: "#48566c",
    foreground: "#edf3ff", foregroundMuted: "#b6c2d8", accent: "#8db6ff", accentForeground: "#172033",
    statusSuccess: "#78d292", statusWarning: "#ffc069", statusDanger: "#ffa0af",
  } },
};

const unavailable = async () => { throw new Error("此操作不适用于 Bots 示例"); };

function BotsLayoutPreview({ theme: hostTheme, compact }: { theme: PluginTheme; compact?: boolean }) {
  const [bots, setBots] = useState(samples);
  const [collapsed, setCollapsed] = useState(false);
  const [topicId, setTopicId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ id: string; name: string } | null>(null);
  const [mode, setMode] = useState<keyof typeof previewThemes | null>(null);
  const theme = mode ? previewThemes[mode] : hostTheme;
  const { colors } = theme;
  const hostId = BOTS_PREVIEW_SERVER_ID;
  const currentTopic = bots.flatMap((bot) => bot.topics).find((topic) => topic.id === topicId);
  const signals = Object.fromEntries(bots.flatMap((bot) => bot.topics.map((topic) =>
    [topic.id, { tone: topic.tone, unread: topic.unread }] as const)));
  const store: Bots = {
    bots: bots.map(({ topics, ...bot }) => botRecordSchema.parse({
      ...newBotDraft(), ...bot, runtime: { provider: "fixture", model: "fixture" }, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
      threads: topics.map((topic) => ({
        agentId: topic.id, workspaceId: hostId, title: topic.title, createdAt: topic.timestamp,
      })),
    })),
    hostId, layoutPreview: true, loading: false, error: null,
    create: unavailable, remove: unavailable, adopt: unavailable, handoff: unavailable,
    readHandoff: unavailable, ensure: unavailable, selectThread: unavailable,
    closeThread: unavailable, renameThread: unavailable,
    async update({ id, patch }) {
      const record = store.bots.find((bot) => bot.id === id);
      if (!record) return unavailable();
      const pinned = patch.pinned ?? record.pinned;
      setBots((previous) => previous.map((bot) => bot.id === id ? { ...bot, pinned } : bot));
      return { ...record, pinned };
    },
    async createThread({ id }) {
      const bot = bots.find((entry) => entry.id === id);
      if (!bot) return unavailable();
      const topic: SampleTopic = {
        id: `${id}-${bot.topics.length}`, title: "新话题", message: "暂无消息",
        timestamp: new Date().toISOString(), unread: false, tone: "muted",
      };
      await new Promise((resolve) => setTimeout(resolve, 350));
      setBots((previous) => previous.map((entry) => entry.id === id
        ? { ...entry, topics: [topic, ...entry.topics] } : entry));
      const thread = { agentId: topic.id, workspaceId: hostId, title: topic.title, createdAt: topic.timestamp };
      return { agentId: topic.id, workspaceId: hostId, thread };
    },
  };

  return <View testID="bots-layout-preview" style={{ backgroundColor: colors.surface0 }}>
    <View style={{ flexDirection: "row", paddingHorizontal: 8, gap: 4 }}>
      <Button theme={theme} size="sm" label="浅色预览" selected={mode === "light"} onPress={() => setMode("light")} />
      <Button theme={theme} size="sm" label="深色预览" selected={mode === "dark"} onPress={() => setMode("dark")} />
    </View>
    <BotsSection theme={theme} compact={compact} store={store} collapsed={collapsed} activeAgentId={topicId}
      onToggleCollapsed={() => { setEditor(null); setCollapsed((value) => !value); }}
      open={(id) => {
        setTopicId(id);
        setEditor(null);
        setBots((previous) => previous.map((bot) => ({
          ...bot, topics: bot.topics.map((topic) => topic.id === id ? { ...topic, unread: false } : topic),
        })));
      }}
      fixture={{
        signals,
        createBot: () => {
          setEditor(null);
          setBots((previous) => [...previous, sampleBot(`sample-${previous.length + 1}`, `示例 Bot ${previous.length + 1}`, "#2563EB", [])]);
        },
        editBot: (bot) => setEditor({ id: bot.id, name: bot.name }),
      }} />
    {editor && <View style={{ padding: 8, gap: 4 }}>
      <TextInput accessibilityLabel="Bot 名称" value={editor.name} maxLength={80}
        onChangeText={(name) => setEditor({ ...editor, name })}
        style={{ color: colors.foreground, backgroundColor: colors.surface1, padding: 6, borderRadius: radius.small }} />
      <Button theme={theme} label="保存名称" size="sm" disabled={!editor.name.trim()} onPress={() => {
        setBots((previous) => previous.map((bot) => bot.id === editor.id ? { ...bot, name: editor.name.trim() } : bot));
        setEditor(null);
      }} />
    </View>}
    {currentTopic && <View accessibilityLabel="当前示例话题"
      style={{ padding: 8, borderTopWidth: 1, borderColor: colors.border, gap: 4 }}>
      <Text style={{ color: colors.foreground, fontSize: font.small, fontWeight: "700" }}>{currentTopic.title}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{currentTopic.message}</Text>
    </View>}
  </View>;
}
