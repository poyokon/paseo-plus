import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  FACTORY_V2_PHASE_LABELS,
  FACTORY_V2_SLOT_LABELS,
  type FactoryRunV2,
  type FactoryV2CheckRun,
  type FactoryV2Diff,
  type FactoryV2EventActor,
} from "../../shared/factory-v2";
import { Badge, Button, row } from "../ui/primitives";
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import {
  HUMAN_EXECUTION_KIND_LABELS,
  formatCompactTimeV2,
  formatDurationMs,
  safeUrlV2,
} from "./model";
import { useFactoryV2Feed } from "./store";

type DrawerKey = "diff" | "checks" | "events";

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

const CHECK_KIND_LABELS: Record<FactoryV2CheckRun["kind"], string> = {
  check: "检查",
  test: "测试",
  build: "构建",
  preview: "预览",
};

function actorLabel(actor: FactoryV2EventActor): string {
  if (actor === "host") return "宿主";
  if (actor === "user") return "你";
  return FACTORY_V2_SLOT_LABELS[actor];
}

function diffFileTone(status: string): "success" | "danger" | "warning" | "info" | "muted" {
  const normalized = status.trim().toUpperCase();
  if (normalized.startsWith("A") || normalized === "??") return "success";
  if (normalized.startsWith("D")) return "danger";
  if (normalized.startsWith("R")) return "info";
  if (normalized.startsWith("M")) return "warning";
  return "muted";
}

function formatCheckMetrics(check: FactoryV2CheckRun): string {
  const parts: string[] = [];
  if (check.passed !== undefined) parts.push(`通过 ${check.passed}`);
  if (check.failed !== undefined && check.failed > 0) parts.push(`失败 ${check.failed}`);
  if (check.skipped !== undefined && check.skipped > 0) parts.push(`跳过 ${check.skipped}`);
  parts.push(formatDurationMs(check.durationMs));
  return parts.join(" · ");
}

function DrawerShell({
  theme,
  title,
  icon,
  count,
  open,
  onToggle,
  children,
}: {
  theme: PluginTheme;
  title: string;
  icon: string;
  count?: string;
  open: boolean;
  onToggle(): void;
  children?: React.ReactNode;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        backgroundColor: t.surface1,
        borderColor: t.border,
        borderWidth: stroke.thin,
        borderRadius: radius.medium,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          minHeight: 40,
          backgroundColor: pressed ? t.surface2 : t.surface1,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
          <Icon name={icon} size={14} color={t.muted} />
          <Text
            numberOfLines={1}
            style={{ color: t.foreground, fontSize: font.small, fontWeight: "600", flexShrink: 1 }}
          >
            {title}
          </Text>
          {count ? <Badge theme={theme} label={count} tone="muted" /> : null}
        </View>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={15} color={t.muted} />
      </Pressable>
      {open ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            padding: space.md,
            gap: space.md,
          }}
        >
          {children}
        </View>
      ) : null}
    </View>
  );
}

export function FactoryV2Drawers({
  theme,
  run,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const [techOpen, setTechOpen] = useState(false);
  const [openDrawers, setOpenDrawers] = useState<Record<DrawerKey, boolean>>({
    diff: false,
    checks: false,
    events: false,
  });
  const [diffState, setDiffState] = useState<{
    runId: string;
    revision: number;
    loading: boolean;
    error: string | null;
    data: FactoryV2Diff | null;
  }>({
    runId: "",
    revision: -1,
    loading: false,
    error: null,
    data: null,
  });

  const activeDiff = diffState.runId === run.id ? diffState.data : null;
  const diffLoading = diffState.runId === run.id && diffState.loading;
  const diffError = diffState.runId === run.id ? diffState.error : null;
  const diffStale = Boolean(activeDiff && diffState.revision !== run.revision);
  const branchLabel = run.branch ?? (run.executionKind === "ops-local" ? "未建分支（本地目录）" : "待按需建分支");

  async function loadDiff() {
    const targetRunId = run.id;
    const targetRevision = run.revision;
    setDiffState((current) => ({
      runId: targetRunId,
      revision: targetRevision,
      loading: true,
      error: null,
      data: current.runId === targetRunId ? current.data : null,
    }));
    try {
      const next = await feed.getDiff({ runId: targetRunId });
      setDiffState((current) =>
        current.runId === targetRunId
          ? { runId: targetRunId, revision: targetRevision, loading: false, error: null, data: next }
          : current,
      );
    } catch (error) {
      const message = error instanceof Error && error.message.trim() ? error.message : "加载 Diff 失败";
      setDiffState((current) =>
        current.runId === targetRunId
          ? { runId: targetRunId, revision: targetRevision, loading: false, error: message, data: current.data }
          : current,
      );
    }
  }

  function toggleDrawer(key: DrawerKey) {
    const nextOpen = !openDrawers[key];
    setOpenDrawers((current) => ({ ...current, [key]: nextOpen }));
    if (key === "diff" && nextOpen && (!activeDiff || diffStale) && !diffLoading) {
      void loadDiff();
    }
  }

  async function openUrl(url: string) {
    const safe = safeUrlV2(url);
    if (!safe) {
      toast.error("链接无效，仅支持不含认证信息的 HTTP/HTTPS 地址");
      return;
    }
    try {
      await openExternalUrl(safe);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开外部链接");
    }
  }

  const changedFilesHint = run.build?.changedFiles.length
    ? `${run.build.changedFiles.length} 文件`
    : activeDiff
      ? `${activeDiff.files.length} 文件`
      : undefined;
  const checksDescending = [...run.checkRuns].reverse();
  const eventsDescending = [...run.events].reverse();

  return (
    <View style={{ gap: space.sm }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: techOpen }}
        onPress={() => setTechOpen((open) => !open)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          minHeight: 40,
          borderRadius: radius.medium,
          borderWidth: stroke.thin,
          borderColor: t.border,
          backgroundColor: pressed ? t.surface2 : t.surface1,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
          <Icon name="SlidersHorizontal" size={14} color={t.muted} />
          <Text
            numberOfLines={1}
            style={{ color: t.muted, fontSize: font.small, fontWeight: "600", flexShrink: 1 }}
          >
            技术细节（Diff · 日志 · 时间线）
          </Text>
        </View>
        <Icon name={techOpen ? "ChevronUp" : "ChevronDown"} size={15} color={t.muted} />
      </Pressable>

      {techOpen ? (
        <View style={{ gap: space.sm }}>
          <View
            style={{
              backgroundColor: t.surface1,
              borderColor: t.border,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              gap: space.xs,
            }}
          >
            <View style={row}>
              <Badge theme={theme} label={HUMAN_EXECUTION_KIND_LABELS[run.executionKind]} tone="muted" />
              <Badge theme={theme} label={branchLabel} icon="GitBranch" tone="muted" />
              {run.baseSha ? (
                <Badge theme={theme} label={`基线 ${run.baseSha.slice(0, 8)}`} icon="GitCommit" tone="muted" />
              ) : null}
              <Badge
                theme={theme}
                label={run.worktreeIsolated ? "独立 Worktree" : "原工作区只读/本地"}
                tone="muted"
              />
            </View>
            <Text selectable numberOfLines={1} style={{ color: t.muted, fontFamily: MONO_FONT, fontSize: 11 }}>
              {run.cwd}
            </Text>
          </View>

          <DrawerShell
            theme={theme}
            title="变更 Diff"
            icon="FileDiff"
            count={changedFilesHint}
            open={openDrawers.diff}
            onToggle={() => toggleDrawer("diff")}
          >
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
                {branchLabel}
                {run.baseSha ? ` · 基线 ${run.baseSha.slice(0, 8)}` : ""}
              </Text>
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon="RefreshCw"
                label={diffLoading ? "加载中…" : diffStale ? "刷新最新 Diff" : "刷新"}
                disabled={diffLoading}
                onPress={() => void loadDiff()}
              />
            </View>

            {diffError ? (
              <View
                style={{
                  backgroundColor: t.surface0,
                  borderColor: t.border,
                  borderWidth: stroke.thin,
                  borderRadius: radius.medium,
                  padding: space.md,
                  gap: space.sm,
                }}
              >
                <Text selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 19 }}>
                  暂时无法加载改动详情（{diffError}），不影响上方验收或交付操作。
                </Text>
                <View style={row}>
                  <Button theme={theme} size="sm" variant="secondary" label="重试加载 Diff" onPress={() => void loadDiff()} />
                </View>
              </View>
            ) : null}

            {diffLoading && !activeDiff ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>正在读取工作区差异…</Text>
            ) : null}

            {activeDiff ? (
              <View style={{ gap: space.md }}>
                {activeDiff.files.length === 0 ? (
                  <Text style={{ color: t.muted, fontSize: font.small }}>当前暂无代码文件变更。</Text>
                ) : (
                  <View style={{ gap: space.xs }}>
                    {activeDiff.files.map((file) => (
                      <View
                        key={`${file.status}:${file.path}`}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: space.sm,
                          paddingVertical: space.xs,
                          borderBottomWidth: stroke.thin,
                          borderBottomColor: t.border,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
                          <Badge theme={theme} label={file.status} tone={diffFileTone(file.status)} />
                          <Text
                            selectable
                            numberOfLines={1}
                            style={{
                              color: t.foreground,
                              fontFamily: MONO_FONT,
                              fontSize: font.small,
                              flexShrink: 1,
                            }}
                          >
                            {file.path}
                          </Text>
                        </View>
                        <Text style={{ fontFamily: MONO_FONT, fontSize: font.small, color: t.muted }}>
                          <Text style={{ color: t.success }}>+{file.insertions}</Text>{" "}
                          <Text style={{ color: t.danger }}>-{file.deletions}</Text>
                        </Text>
                      </View>
                    ))}
                  </View>
                )}

                {activeDiff.stat.trim().length > 0 ? (
                  <View
                    style={{
                      backgroundColor: t.surface0,
                      borderColor: t.border,
                      borderWidth: stroke.thin,
                      borderRadius: radius.medium,
                      padding: space.sm,
                    }}
                  >
                    <Text selectable style={{ color: t.muted, fontFamily: MONO_FONT, fontSize: 11, lineHeight: 16 }}>
                      {activeDiff.stat.trim()}
                    </Text>
                  </View>
                ) : null}

                {activeDiff.patch.trim().length > 0 ? (
                  <View style={{ gap: space.xs }}>
                    {activeDiff.truncated ? (
                      <Text style={{ color: t.warning, fontSize: font.small }}>
                        Diff 内容较长，已截断展示前段补丁。
                      </Text>
                    ) : null}
                    <ScrollView
                      horizontal
                      style={{
                        maxHeight: 360,
                        backgroundColor: t.surface0,
                        borderColor: t.border,
                        borderWidth: stroke.thin,
                        borderRadius: radius.medium,
                      }}
                      contentContainerStyle={{ padding: space.sm }}
                    >
                      <Text selectable style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: 11, lineHeight: 17 }}>
                        {activeDiff.patch}
                      </Text>
                    </ScrollView>
                  </View>
                ) : null}
              </View>
            ) : null}
          </DrawerShell>

          <DrawerShell
            theme={theme}
            title="检查日志与预览"
            icon="Terminal"
            count={run.checkRuns.length > 0 ? String(run.checkRuns.length) : undefined}
            open={openDrawers.checks}
            onToggle={() => toggleDrawer("checks")}
          >
            {run.preview ? (
              <View
                style={{
                  backgroundColor: t.surface0,
                  borderColor: t.border,
                  borderWidth: stroke.thin,
                  borderRadius: radius.medium,
                  padding: space.sm,
                  gap: space.xs,
                }}
              >
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <View style={row}>
                    <Badge
                      theme={theme}
                      label={
                        run.preview.status === "ready"
                          ? "预览就绪"
                          : run.preview.status === "failed"
                            ? "预览未启动"
                            : "无预览服务"
                      }
                      tone={run.preview.status === "ready" ? "success" : "muted"}
                    />
                    <Badge
                      theme={theme}
                      label={run.preview.source === "remote-docker" ? "远端 Docker" : "本机宿主"}
                      tone="muted"
                    />
                  </View>
                  {run.preview.status === "ready" && safeUrlV2(run.preview.url) ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="ghost"
                      icon="ExternalLink"
                      label="打开预览"
                      onPress={() => void openUrl(run.preview!.url!)}
                    />
                  ) : null}
                </View>
                {run.preview.url ? (
                  <Text selectable style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: font.small }}>
                    {run.preview.url}
                  </Text>
                ) : null}
                {run.preview.note ? (
                  <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>{run.preview.note}</Text>
                ) : null}
              </View>
            ) : null}

            {checksDescending.length === 0 ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>暂无自动验证命令记录。</Text>
            ) : (
              <View style={{ gap: space.sm }}>
                {checksDescending.map((check) => {
                  const ok = check.exitCode === 0;
                  const safeLog = safeUrlV2(check.logUrl);
                  return (
                    <View
                      key={check.id}
                      style={{
                        backgroundColor: t.surface0,
                        borderColor: t.border,
                        borderWidth: stroke.thin,
                        borderRadius: radius.medium,
                        padding: space.sm,
                        gap: space.xs,
                      }}
                    >
                      <View style={{ ...row, justifyContent: "space-between" }}>
                        <View style={row}>
                          <Badge
                            theme={theme}
                            label={ok ? "通过" : `退出码 ${check.exitCode}`}
                            icon={ok ? "Check" : "X"}
                            tone={ok ? "success" : "danger"}
                          />
                          <Badge theme={theme} label={CHECK_KIND_LABELS[check.kind]} tone="muted" />
                          <Badge
                            theme={theme}
                            label={check.source === "remote-docker" ? "远端 Docker" : "本机宿主"}
                            tone="muted"
                          />
                        </View>
                        <View style={row}>
                          <Text style={{ color: t.muted, fontSize: font.small }}>
                            {formatCompactTimeV2(check.at)}
                          </Text>
                          {safeLog ? (
                            <Button
                              theme={theme}
                              size="sm"
                              variant="ghost"
                              icon="ExternalLink"
                              label="日志"
                              onPress={() => void openUrl(safeLog)}
                            />
                          ) : null}
                        </View>
                      </View>
                      <Text
                        selectable
                        style={{
                          color: t.foreground,
                          fontFamily: MONO_FONT,
                          fontSize: font.small,
                        }}
                      >
                        {check.command}
                      </Text>
                      <Text style={{ color: t.muted, fontSize: font.small }}>
                        {formatCheckMetrics(check)}
                        {check.summary ? ` · ${check.summary}` : ""}
                      </Text>
                    </View>
                  );
                })}
              </View>
            )}
          </DrawerShell>

          <DrawerShell
            theme={theme}
            title="事件时间线"
            icon="Clock"
            count={run.events.length > 0 ? String(run.events.length) : undefined}
            open={openDrawers.events}
            onToggle={() => toggleDrawer("events")}
          >
            {eventsDescending.length === 0 ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>暂无事件记录。</Text>
            ) : (
              <View style={{ gap: space.sm }}>
                {eventsDescending.map((event) => (
                  <View
                    key={event.id}
                    style={{
                      gap: space.xs,
                      paddingBottom: space.sm,
                      borderBottomWidth: stroke.thin,
                      borderBottomColor: t.border,
                    }}
                  >
                    <View style={{ ...row, justifyContent: "space-between" }}>
                      <View style={row}>
                        <Badge theme={theme} label={actorLabel(event.slot)} tone="muted" />
                        <Text style={{ color: t.muted, fontSize: font.small }}>
                          {FACTORY_V2_PHASE_LABELS[event.phase]} · {event.kind}
                        </Text>
                      </View>
                      <Text style={{ color: t.muted, fontSize: font.small }}>
                        {formatCompactTimeV2(event.at)}
                      </Text>
                    </View>
                    {event.detail ? (
                      <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
                        {event.detail}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </View>
            )}
          </DrawerShell>
        </View>
      ) : null}
    </View>
  );
}
