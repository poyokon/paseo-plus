import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type {
  FactoryRun,
  FactorySessionTimelineEntry,
} from "../../shared/factory";
import { StatusDot, row } from "../ui/primitives";
import { alphaHex, createUiTokens, readableTextColor, font, radius, space, stroke } from "../ui/tokens";
import {
  applyLiveAgentToSession,
  buildRunProgress,
  formatCompactTime,
  type FactoryTone,
  type RunProgressStage,
  type RunSessionItem,
} from "./model";
import { useFactorySessionDetail } from "./store";

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "monospace";

export function useLiveSession(session: RunSessionItem, hostId?: string): RunSessionItem {
  const liveAgent = useAgent(
    hostId && session.agentId
      ? { kind: "agent", id: session.agentId, hostId, key: JSON.stringify([hostId, session.agentId]) }
      : session.agentId,
  );
  return useMemo(() => applyLiveAgentToSession(session, liveAgent), [session, liveAgent]);
}

function toneColor(t: ReturnType<typeof createUiTokens>, tone: FactoryTone): string {
  return t.statusTones[tone];
}

export function CompactProgressBar({
  theme,
  percent,
  tone,
  height = 4,
}: {
  theme: PluginTheme;
  percent: number;
  tone: FactoryTone;
  height?: number;
}) {
  const t = createUiTokens(theme);
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <View
      style={{
        height,
        borderRadius: height / 2,
        backgroundColor: t.surface2,
        overflow: "hidden",
        width: "100%",
      }}
    >
      <View
        style={{
          height,
          width: `${clamped}%`,
          borderRadius: height / 2,
          backgroundColor: toneColor(t, tone),
        }}
      />
    </View>
  );
}

function stageIconName(stage: RunProgressStage): string {
  if (stage.status === "done") return "CheckCircle2";
  if (stage.status === "active") return "Loader";
  if (stage.status === "waiting") return "Clock";
  if (stage.status === "error") return "AlertTriangle";
  if (stage.status === "canceled") return "XCircle";
  return "Circle";
}

export function RunProgressTrack({
  theme,
  run,
  activeAgentId = null,
  onSelectOverview,
  onSelectSession,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  activeAgentId?: string | null;
  onSelectOverview?: () => void;
  onSelectSession?: (agentId: string) => void;
}) {
  const t = createUiTokens(theme);
  const progress = useMemo(() => buildRunProgress(run), [run]);
  const accentColor = readableTextColor(toneColor(t, progress.tone), t.surface0);

  return (
    <View
      style={{
        backgroundColor: t.surface0,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: 10,
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          <Text style={{ color: t.foreground, fontSize: 12, fontWeight: "700" }}>
            流水线进度
          </Text>
          <Text style={{ color: accentColor, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {progress.label}
          </Text>
        </View>
        <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {progress.percent}%
        </Text>
      </View>

      <CompactProgressBar theme={theme} percent={progress.percent} tone={progress.tone} height={5} />

      <View style={{ flexDirection: "row", alignItems: "stretch", gap: 6, flexWrap: "wrap" }}>
        {progress.stages.map((stage) => {
          const isSelected = Boolean(
            activeAgentId && (
              activeAgentId === stage.agentId ||
              (stage.key === "review" && run.reviewShards?.some((shard) => shard.agentId === activeAgentId))
            ),
          );
          const agentId = stage.agentId;
          const onPress = agentId && onSelectSession ? () => onSelectSession(agentId)
            : stage.key === "deliver" ? onSelectOverview : undefined;
          const color = toneColor(t, stage.tone);
          const tileStyle = {
            flex: 1,
            minWidth: 110,
            minHeight: 44,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: radius.small,
            borderWidth: stroke.thin,
            borderColor: isSelected
              ? t.foreground
              : stage.status === "active" || stage.status === "waiting" || stage.status === "error"
                ? alphaHex(color, 0.45)
                : t.border,
            backgroundColor: isSelected ? t.surface2 : t.surface1,
            gap: 3,
          };
          const content = (
            <>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Icon name={stageIconName(stage)} size={12} color={color} />
                  <Text style={{ color: t.foreground, fontSize: 12, fontWeight: "600" }}>
                    {stage.index}. {stage.label}
                  </Text>
                </View>
                {onPress ? (
                  <Icon name="ChevronRight" size={11} color={t.muted} />
                ) : null}
              </View>
              <Text numberOfLines={1} style={{ color: readableTextColor(color, t.surface1, t.surface2), fontSize: 11 }}>
                {stage.detailLabel}
              </Text>
            </>
          );
          return onPress ? (
            <Pressable key={stage.key} accessibilityRole="button" onPress={onPress}
              style={({ pressed }) => [tileStyle, pressed && { backgroundColor: t.surface2 }]}>
              {content}
            </Pressable>
          ) : (
            <View key={stage.key} style={tileStyle}>{content}</View>
          );
        })}
      </View>
    </View>
  );
}

function LiveSessionPill({
  theme,
  session,
  hostId,
  selected,
  onPress,
}: {
  theme: PluginTheme;
  session: RunSessionItem;
  hostId?: string;
  selected: boolean;
  onPress(): void;
}) {
  const t = createUiTokens(theme);
  const live = useLiveSession(session, hostId);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: radius.small,
        borderWidth: stroke.thin,
        borderColor: selected ? t.foreground : t.border,
        backgroundColor: selected ? t.foreground : pressed ? t.surface2 : t.surface0,
      })}
    >
      <StatusDot theme={theme} tone={live.tone} size={6} />
      <Text
        style={{
          color: selected ? t.surface0 : t.foreground,
          fontSize: 12,
          fontWeight: selected ? "600" : "500",
        }}
      >
        {live.roleLabel}
      </Text>
      <Text
        style={{
          color: selected ? alphaHex(t.surface0, 0.78) : t.muted,
          fontSize: 11,
        }}
      >
        {live.statusLabel}
      </Text>
    </Pressable>
  );
}

export function RunSessionSwitcherBar({
  theme,
  sessions,
  hostId,
  selectedAgentId,
  onSelectOverview,
  onSelectSession,
}: {
  theme: PluginTheme;
  sessions: readonly RunSessionItem[];
  hostId?: string;
  selectedAgentId: string | null;
  onSelectOverview(): void;
  onSelectSession(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const overviewSelected = selectedAgentId === null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: overviewSelected }}
        onPress={onSelectOverview}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: radius.small,
          borderWidth: stroke.thin,
          borderColor: overviewSelected ? t.foreground : t.border,
          backgroundColor: overviewSelected ? t.foreground : pressed ? t.surface2 : t.surface0,
        })}
      >
        <Icon name="Layers" size={12} color={overviewSelected ? t.surface0 : t.muted} />
        <Text
          style={{
            color: overviewSelected ? t.surface0 : t.foreground,
            fontSize: 12,
            fontWeight: overviewSelected ? "600" : "500",
          }}
        >
          任务总览
        </Text>
      </Pressable>

      {sessions.map((session) => (
        <LiveSessionPill
          key={session.agentId}
          theme={theme}
          session={session}
          hostId={hostId}
          selected={selectedAgentId === session.agentId}
          onPress={() => onSelectSession(session.agentId)}
        />
      ))}
    </View>
  );
}

type TimelineFilter = "all" | "changes" | "messages";

function entryIconName(kind: FactorySessionTimelineEntry["kind"]): string {
  switch (kind) {
    case "shell":
      return "Terminal";
    case "edit":
    case "write":
      return "FilePen";
    case "read":
      return "FileText";
    case "search":
      return "Search";
    case "assistant":
      return "Bot";
    case "user":
      return "User";
    case "todo":
      return "ListChecks";
    case "error":
      return "AlertTriangle";
    case "notice":
      return "Info";
    default:
      return "Wrench";
  }
}

function entryKindLabel(kind: FactorySessionTimelineEntry["kind"]): string {
  switch (kind) {
    case "shell":
      return "命令";
    case "edit":
      return "编辑";
    case "write":
      return "写入";
    case "read":
      return "读取";
    case "search":
      return "搜索";
    case "assistant":
      return "回复";
    case "user":
      return "指令";
    case "todo":
      return "清单";
    case "error":
      return "错误";
    case "notice":
      return "提示";
    default:
      return "工具";
  }
}

function matchesTimelineFilter(entry: FactorySessionTimelineEntry, filter: TimelineFilter): boolean {
  if (filter === "all") return true;
  if (filter === "changes") {
    return (
      entry.kind === "shell" ||
      entry.kind === "edit" ||
      entry.kind === "write" ||
      entry.kind === "tool" ||
      entry.kind === "error"
    );
  }
  return entry.kind === "assistant" || entry.kind === "user" || entry.kind === "todo" || entry.kind === "error";
}

function StageDeliverableBox({
  theme,
  run,
  session,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  session: RunSessionItem;
}) {
  const t = createUiTokens(theme);

  if (session.slot === "planner" && run.plan) {
    return (
      <View
        style={{
          backgroundColor: t.surface0,
          borderWidth: stroke.thin,
          borderColor: t.border,
          borderRadius: 10,
          padding: 14,
          gap: 10,
        }}
      >
        <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
          规划阶段产出
        </Text>
        <Text selectable style={{ color: t.foreground, fontSize: 13, lineHeight: 20 }}>
          {run.plan.summary}
        </Text>
        {run.plan.steps.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>执行步骤</Text>
            {run.plan.steps.map((step, idx) => (
              <Text key={`${idx}:${step}`} selectable style={{ color: t.foreground, fontSize: 12, lineHeight: 18 }}>
                {idx + 1}. {step}
              </Text>
            ))}
          </View>
        ) : null}
        {run.plan.acceptance.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>验收标准</Text>
            {run.plan.acceptance.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  if (session.slot === "builder" && (run.build || run.diffStats)) {
    const fileCount = run.diffStats?.fileCount ?? run.build?.changedFiles.length ?? 0;
    return (
      <View
        style={{
          backgroundColor: t.surface0,
          borderWidth: stroke.thin,
          borderColor: t.border,
          borderRadius: 10,
          padding: 14,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
            编码阶段产出
          </Text>
          <Text style={{ color: t.muted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            {fileCount > 0 ? `${fileCount} 个 Git 文件变动` : "0 个 Git 文件变动"}
          </Text>
        </View>
        {run.build?.summary ? (
          <Text selectable style={{ color: t.foreground, fontSize: 13, lineHeight: 20 }}>
            {run.build.summary}
          </Text>
        ) : null}
        {fileCount === 0 ? (
          <Text style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
            本次编码未产生 Git 跟踪文件变更；实际宿主机 / 环境操作见下方会话执行记录。
          </Text>
        ) : null}
        {run.build && run.build.changedFiles.length > 0 ? (
          <View style={{ gap: 2 }}>
            {run.build.changedFiles.slice(0, 10).map((file) => (
              <Text key={file} selectable style={{ color: t.muted, fontFamily: MONO_FONT, fontSize: 11 }}>
                · {file}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  if (session.slot === "reviewer" && session.shard) {
    const shard = session.shard;
    const scopeLabel = shard.itemIds.join(", ");
    const approved = shard.status === "approved" && shard.blockers.length === 0;
    const hasProblem = shard.status === "rework" || shard.status === "failed" || shard.blockers.length > 0;
    const statusText = shard.status === "running"
      ? "复核中"
      : shard.status === "queued"
        ? "排队中"
        : shard.status === "canceled"
          ? "已取消"
          : shard.status === "failed"
            ? "执行出错"
            : approved
              ? "已通过"
              : `需返工 · ${shard.blockers.length || 1} 项阻塞`;
    const statusColor = approved
      ? t.success
      : hasProblem
        ? t.danger
        : shard.status === "running"
          ? t.statusInfo
          : t.muted;
    const borderColor = approved
      ? alphaHex(t.success, 0.38)
      : hasProblem
        ? alphaHex(t.danger, 0.42)
        : t.border;
    return (
      <View
        style={{
          backgroundColor: t.surface0,
          borderWidth: stroke.thin,
          borderColor,
          borderRadius: 10,
          padding: 14,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
            {`独立复核分片 · ${scopeLabel}`}
          </Text>
          <Text style={{ color: statusColor, fontSize: 12, fontWeight: "600" }}>
            {statusText}
          </Text>
        </View>
        {shard.summary ? (
          <Text selectable style={{ color: t.foreground, fontSize: 13, lineHeight: 20 }}>
            {shard.summary}
          </Text>
        ) : shard.status === "running" || shard.status === "queued" ? (
          <Text style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
            正在只读核验负责验收项与共享检查证据，完成后自动汇总。
          </Text>
        ) : null}
        {shard.error ? (
          <Text selectable style={{ color: t.danger, fontSize: 12, lineHeight: 18 }}>
            {shard.error}
          </Text>
        ) : null}
        {shard.blockers.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.danger, fontSize: 12, fontWeight: "600" }}>阻断项</Text>
            {shard.blockers.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.foreground, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
        {shard.advisories.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.warning, fontSize: 12, fontWeight: "600" }}>注意事项 / 建议</Text>
            {shard.advisories.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
        {shard.unverified.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.warning, fontSize: 12, fontWeight: "600" }}>未验证项</Text>
            {shard.unverified.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
        {shard.scopeNotes?.length ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>后续与范围说明</Text>
            {shard.scopeNotes.map((note, idx) => (
              <Text key={idx} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                {note.kind === "later-stage" ? "后续核验" : "约定范围外"} · {note.detail}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  if (session.slot === "reviewer" && run.review) {
    const approved = run.review.verdict === "approved" && run.review.blockers.length === 0;
    return (
      <View
        style={{
          backgroundColor: t.surface0,
          borderWidth: stroke.thin,
          borderColor: approved ? alphaHex(t.success, 0.38) : alphaHex(t.danger, 0.42),
          borderRadius: 10,
          padding: 14,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
            独立复核结论
          </Text>
          <Text style={{ color: approved ? t.success : t.danger, fontSize: 12, fontWeight: "600" }}>
            {approved ? "已通过" : `需返工 · ${run.review.blockers.length} 项阻塞`}
          </Text>
        </View>
        <Text selectable style={{ color: t.foreground, fontSize: 13, lineHeight: 20 }}>
          {run.review.summary}
        </Text>
        {run.review.blockers.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.danger, fontSize: 12, fontWeight: "600" }}>阻断项</Text>
            {run.review.blockers.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.foreground, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
        {run.review.advisories.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.warning, fontSize: 12, fontWeight: "600" }}>注意事项 / 建议</Text>
            {run.review.advisories.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
        {run.review.unverified.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.warning, fontSize: 12, fontWeight: "600" }}>未验证项</Text>
            {run.review.unverified.map((item, idx) => (
              <Text key={`${idx}:${item}`} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                · {item}
              </Text>
            ))}
          </View>
        ) : null}
        {run.review.scopeNotes?.length ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>后续与范围说明</Text>
            {run.review.scopeNotes.map((note, idx) => (
              <Text key={idx} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                {note.kind === "later-stage" ? "后续核验" : "约定范围外"} · {note.detail}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  return null;
}

export function FactorySessionDetailView({
  theme,
  run,
  session: baseSession,
  allSessions,
  hostId,
  readOnly,
  onBackToRun,
  onSelectSession,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  session: RunSessionItem;
  allSessions: readonly RunSessionItem[];
  hostId?: string;
  readOnly: boolean;
  onBackToRun(): void;
  onSelectSession(agentId: string): void;
  onOpenAgent(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const session = useLiveSession(baseSession, hostId);

  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [newestFirst, setNewestFirst] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const sessionKey = `${run.id}:${session.agentId}`;
  const [lastKey, setLastKey] = useState(sessionKey);
  if (sessionKey !== lastKey) {
    setLastKey(sessionKey);
    setExpandedIds({});
  }

  const sessionDetail = useFactorySessionDetail(run.id, session.agentId, {
    enabled: !readOnly,
    poll: session.isActive,
  });
  const detail = sessionDetail.detail;
  const loading = sessionDetail.loading;
  const loadError = sessionDetail.error;
  const isRunning = session.isActive || detail?.status === "running" || detail?.status === "initializing";

  const filteredEntries = useMemo(() => {
    const list = (detail?.entries ?? []).filter((entry) => matchesTimelineFilter(entry, filter));
    return newestFirst ? [...list].reverse() : list;
  }, [detail?.entries, filter, newestFirst]);

  const slotFallbackEvents = useMemo(() => {
    if (!session.slot) return [];
    return run.events.filter((ev) => ev.slot === session.slot).slice(-20).reverse();
  }, [run.events, session.slot]);

  const effectiveModel = detail?.model || session.modelLabel;
  const effectiveUpdatedAt = detail?.lastActivityAt || detail?.updatedAt || session.updatedAt;

  return (
    <View
      style={{
        backgroundColor: t.surface1,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: radius.large,
        padding: 20,
        gap: 16,
      }}
    >
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, flexWrap: "wrap" }}>
          <RunSessionSwitcherBar
            theme={theme}
            sessions={allSessions}
            hostId={hostId}
            selectedAgentId={session.agentId}
            onSelectOverview={onBackToRun}
            onSelectSession={onSelectSession}
          />
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Pressable
              accessibilityRole="button"
              disabled={readOnly || loading}
              onPress={() => void sessionDetail.refresh()}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                minHeight: 32,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: radius.small,
                borderWidth: stroke.thin,
                borderColor: t.border,
                backgroundColor: pressed ? t.surface2 : t.surface0,
                opacity: readOnly || loading ? 0.45 : 1,
              })}
            >
              <Icon name="RefreshCw" size={13} color={t.foreground} />
              <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "500" }}>
                {loading ? "加载中…" : "刷新"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenAgent(session.agentId)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                minHeight: 32,
                paddingHorizontal: 12,
                paddingVertical: 5,
                borderRadius: radius.small,
                backgroundColor: t.foreground,
                opacity: pressed ? 0.82 : 1,
              })}
            >
              <Icon name="MessageSquare" size={13} color={t.surface0} />
              <Text style={{ color: t.surface0, fontSize: font.small, fontWeight: "600" }}>
                打开原对话 ↗
              </Text>
            </Pressable>
          </View>
        </View>

        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
            <StatusDot theme={theme} tone={session.tone} size={8} />
            <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
              {session.roleLabel}会话
            </Text>
            <Text style={{ color: toneColor(t, session.tone), fontSize: 12, fontWeight: "600" }}>
              · {session.statusLabel}
            </Text>
            {isRunning ? (
              <Text style={{ color: t.statusInfo, fontSize: 11 }}>
                （实时自动刷新）
              </Text>
            ) : null}
          </View>
          <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, fontVariant: ["tabular-nums"] }}>
            {[
              detail?.title || session.title,
              effectiveModel,
              effectiveUpdatedAt ? `更新 ${formatCompactTime(effectiveUpdatedAt)}` : null,
              session.agentId.slice(0, 8),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
      </View>

      <RunProgressTrack
        theme={theme}
        run={run}
        activeAgentId={session.agentId}
        onSelectOverview={onBackToRun}
        onSelectSession={onSelectSession}
      />

      {detail?.lastError || loadError ? (
        <View
          style={{
            backgroundColor: alphaHex(t.danger, t.dark ? 0.1 : 0.06),
            borderWidth: stroke.thin,
            borderColor: alphaHex(t.danger, 0.4),
            borderRadius: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
          }}
        >
          <Icon name="AlertTriangle" size={14} color={t.danger} />
          <Text selectable style={{ color: t.foreground, fontSize: 12, lineHeight: 18, flex: 1 }}>
            {detail?.lastError || loadError}
          </Text>
        </View>
      ) : null}

      <StageDeliverableBox theme={theme} run={run} session={session} />

      <View
        style={{
          backgroundColor: t.surface0,
          borderWidth: stroke.thin,
          borderColor: t.border,
          borderRadius: 10,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: stroke.thin,
            borderBottomColor: t.border,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            flexWrap: "wrap",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
              会话执行记录
            </Text>
            {detail ? (
              <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {[
                  `命令 ${detail.stats.shellCommands}`,
                  `编辑 ${detail.stats.fileEdits}`,
                  `工具 ${detail.stats.toolCalls}`,
                  `回复 ${detail.stats.assistantMessages}`,
                  detail.stats.errors > 0 ? `异常 ${detail.stats.errors}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {([
              ["all", "全部"],
              ["changes", "改动与命令"],
              ["messages", "回复"],
            ] as const).map(([key, label]) => {
              const active = filter === key;
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setFilter(key)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.small,
                    borderWidth: stroke.thin,
                    borderColor: active ? t.foreground : t.border,
                    backgroundColor: active ? t.foreground : pressed ? t.surface2 : t.surface1,
                  })}
                >
                  <Text
                    style={{
                      color: active ? t.surface0 : t.muted,
                      fontSize: 11,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
            <Pressable
              accessibilityRole="button"
              onPress={() => setNewestFirst((v) => !v)}
              style={({ pressed }) => ({
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: radius.small,
                borderWidth: stroke.thin,
                borderColor: t.border,
                backgroundColor: pressed ? t.surface2 : t.surface1,
              })}
            >
              <Text style={{ color: t.muted, fontSize: 11 }}>
                {newestFirst ? "最新在前" : "时间正序"}
              </Text>
            </Pressable>
          </View>
        </View>

        {loading && !detail ? (
          <View style={{ padding: 16 }}>
            <Text style={{ color: t.muted, fontSize: font.small }}>正在读取会话时间线…</Text>
          </View>
        ) : filteredEntries.length > 0 ? (
          <View>
            {filteredEntries.map((entry, idx) => {
              const autoExpand =
                idx < 3 && (entry.kind === "assistant" || entry.kind === "error" || entry.kind === "todo");
              const isExpanded = expandedIds[entry.id] ?? autoExpand;
              const hasDetail = Boolean(entry.detail && entry.detail.trim().length > 0);
              const isEntryError =
                entry.kind === "error" ||
                entry.status === "failed" ||
                (entry.exitCode !== null && entry.exitCode !== 0);
              return (
                <Pressable
                  key={entry.id}
                  accessibilityRole={hasDetail ? "button" : undefined}
                  disabled={!hasDetail}
                  onPress={() => {
                    if (!hasDetail) return;
                    setExpandedIds((prev) => ({ ...prev, [entry.id]: !isExpanded }));
                  }}
                  style={({ pressed }) => ({
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    borderTopWidth: idx > 0 ? stroke.thin : 0,
                    borderTopColor: t.border,
                    backgroundColor: pressed && hasDetail ? t.surface1 : "transparent",
                    gap: 6,
                  })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
                      <Icon
                        name={entryIconName(entry.kind)}
                        size={13}
                        color={isEntryError ? t.danger : entry.kind === "assistant" ? t.accent : t.muted}
                      />
                      <Text
                        style={{
                          color: isEntryError ? t.danger : t.muted,
                          fontSize: 11,
                          fontWeight: "600",
                          flexShrink: 0,
                        }}
                      >
                        [{entryKindLabel(entry.kind)}]
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={{
                          color: t.foreground,
                          fontSize: 12,
                          fontFamily:
                            entry.kind === "shell" || entry.kind === "edit" || entry.kind === "write" || entry.kind === "read"
                              ? MONO_FONT
                              : undefined,
                          fontWeight: entry.kind === "assistant" || entry.kind === "error" ? "600" : "400",
                          flex: 1,
                        }}
                      >
                        {entry.title}
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {entry.exitCode !== null ? (
                        <Text
                          style={{
                            color: entry.exitCode === 0 ? t.success : t.danger,
                            fontSize: 11,
                            fontFamily: MONO_FONT,
                            fontWeight: "600",
                          }}
                        >
                          exit {entry.exitCode}
                        </Text>
                      ) : entry.status === "running" ? (
                        <Text style={{ color: t.statusInfo, fontSize: 11, fontWeight: "600" }}>运行中</Text>
                      ) : entry.status === "failed" ? (
                        <Text style={{ color: t.danger, fontSize: 11, fontWeight: "600" }}>失败</Text>
                      ) : null}
                      {entry.timestamp ? (
                        <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                          {formatCompactTime(entry.timestamp)}
                        </Text>
                      ) : null}
                      {hasDetail ? (
                        <Icon name={isExpanded ? "ChevronUp" : "ChevronDown"} size={12} color={t.muted} />
                      ) : null}
                    </View>
                  </View>

                  {hasDetail && isExpanded ? (
                    <Text
                      selectable
                      style={{
                        color: isEntryError ? t.danger : t.muted,
                        fontSize: 12,
                        lineHeight: 18,
                        fontFamily:
                          entry.kind === "shell" || entry.kind === "edit" || entry.kind === "write"
                            ? MONO_FONT
                            : undefined,
                        paddingLeft: 20,
                      }}
                    >
                      {entry.detail}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
            {detail?.hasOlder ? (
              <View
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderTopWidth: stroke.thin,
                  borderTopColor: t.border,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text style={{ color: t.muted, fontSize: 11 }}>
                  仅展示最近 80 条记录，完整历史可在原生对话查看
                </Text>
                <Pressable accessibilityRole="button" onPress={() => onOpenAgent(session.agentId)}>
                  <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                    打开原对话 ↗
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : slotFallbackEvents.length > 0 ? (
          <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 6 }}>
            <Text style={{ color: t.muted, fontSize: 11 }}>
              暂无时间线明细，以下为工厂记录的阶段事件：
            </Text>
            {slotFallbackEvents.map((ev) => (
              <Text key={ev.id} selectable style={{ color: t.foreground, fontSize: 12, fontFamily: MONO_FONT }}>
                {formatCompactTime(ev.at)} · {ev.detail}
              </Text>
            ))}
          </View>
        ) : (
          <View style={{ padding: 16, gap: 6 }}>
            <Text style={{ color: t.muted, fontSize: font.small }}>
              {filter === "all" ? "该会话暂时没有可展示的执行记录。" : "当前筛选条件下没有匹配记录。"}
            </Text>
            {filter !== "all" ? (
              <View style={row}>
                <Pressable accessibilityRole="button" onPress={() => setFilter("all")}>
                  <Text style={{ color: t.foreground, fontSize: 12, fontWeight: "600" }}>查看全部记录</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}
