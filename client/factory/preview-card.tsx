import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ENV_TARGET_LABELS,
  FactorySettingsSchema,
  factoryPreviewActionRpc,
  factorySettings,
  type FactoryPreviewActionInput,
  type FactoryReleaseStatus,
  type FactoryRun,
} from "../../shared/factory";
import { radius, space } from "../ui/tokens";
import { safeFactoryUrl, type FactoryTone } from "./model";
import {
  describePreviewEnv,
  describeTestReport,
  hasPreviewDecisionContent,
  hasRealPreviewData,
  safeVncEndpoint,
} from "./preview-model";
import { useFactoryFeed } from "./store";
import {
  FactoryButton,
  FactoryFormattedText,
  FactoryGhostButton,
  FactoryLink,
  FactoryTag,
  FactoryText,
  StatusDot,
  factoryReadOnly,
  factoryStyles,
  useFactoryToast,
  type FactoryTheme,
} from "./ui";

const defaultSettings = FactorySettingsSchema.parse({});

function describeStagingRelease(release: FactoryReleaseStatus): { label: string; tone: FactoryTone } {
  const sha = release.versionLabel || (release.deployedSha ? release.deployedSha.slice(0, 7) : "");
  const suffix = sha ? ` · ${sha}` : "";
  switch (release.status) {
    case "live":
      return { label: `测试机已上线${suffix}`, tone: "success" };
    case "promoting":
      return { label: "测试机上线中…", tone: "info" };
    case "failed":
      return { label: "测试机上线异常", tone: "danger" };
    default:
      return { label: "测试机状态待刷新", tone: "muted" };
  }
}

function inlinePreviewTone(run: FactoryRun): FactoryTone {
  const env = run.previewEnv;
  const report = run.testReport;
  const release = run.releaseStatus;
  if (
    env?.status === "failed" ||
    release?.status === "failed" ||
    (report && (report.status === "failed" || report.failed > 0))
  ) {
    return "danger";
  }
  if (report && (report.consoleErrors > 0 || report.http5xxCount > 0)) {
    return "warning";
  }
  if (env?.status === "ready" || release?.status === "live" || report?.status === "passed") {
    return "success";
  }
  if (
    env?.status === "syncing" ||
    env?.status === "building" ||
    report?.status === "running" ||
    release?.status === "promoting"
  ) {
    return "info";
  }
  return "muted";
}

export function FactoryPreviewInlineStrip({
  theme,
  run,
  onOpenPreviewTab,
}: {
  theme: FactoryTheme;
  run: FactoryRun;
  onOpenPreviewTab?: () => void;
}) {
  const toast = useFactoryToast();

  if (!hasRealPreviewData(run)) return null;

  const env = run.previewEnv;
  const report = run.testReport;
  const release = run.releaseStatus;
  const tone = inlinePreviewTone(run);
  const summaryParts = [
    env ? describePreviewEnv(env).label : null,
    report ? describeTestReport(report).label : null,
    release ? describeStagingRelease(release).label : null,
  ].filter((part): part is string => Boolean(part));
  const summary = summaryParts.join(" · ");

  const activePreviewUrl = env?.previewUrl && env.status !== "released" ? env.previewUrl : null;
  const previewVnc = activePreviewUrl ? safeVncEndpoint(activePreviewUrl) : null;
  const previewHttpUrl = activePreviewUrl && !previewVnc ? safeFactoryUrl(activePreviewUrl) : null;
  const releaseHttpUrl = release?.url ? safeFactoryUrl(release.url) : null;
  const reportHttpUrl = report?.reportUrl ? safeFactoryUrl(report.reportUrl) : null;

  async function copyVncAddress(address: string) {
    try {
      await copyText(address);
      toast.success("已复制远程桌面地址");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法复制远程桌面地址");
    }
  }

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: radius.medium,
        paddingHorizontal: 10,
        paddingVertical: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 140 }}>
        <StatusDot theme={theme} tone={tone} size={8} />
        <FactoryText theme={theme} kind="small" lines={1}>{summary}</FactoryText>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
        {previewVnc ? (
          <FactoryGhostButton
            theme={theme}
            icon="Copy"
            label="复制 VNC"
            onPress={() => void copyVncAddress(previewVnc)}
          />
        ) : previewHttpUrl ? (
          <FactoryLink
            theme={theme}
            label={env?.kind === "vnc" ? "打开远程桌面" : "打开预览"}
            url={previewHttpUrl}
          />
        ) : releaseHttpUrl ? (
          <FactoryLink
            theme={theme}
            label={release?.kind === "download-url" ? "下载最新包" : "打开测试机"}
            url={releaseHttpUrl}
          />
        ) : reportHttpUrl ? (
          <FactoryLink theme={theme} label="测试报告" url={reportHttpUrl} />
        ) : null}
        {onOpenPreviewTab && (
          <FactoryGhostButton theme={theme} label="管理 →" onPress={onOpenPreviewTab} />
        )}
      </View>
    </View>
  );
}

export function FactoryPreviewDecisionCard({
  theme,
  compact = false,
  run,
  readOnly,
  workspaceArchived = false,
}: {
  theme: FactoryTheme;
  compact?: boolean;
  run: FactoryRun;
  readOnly: boolean;
  workspaceArchived?: boolean;
}) {
  const settings = useSettings(factorySettings);
  const values = settings.status === "ready" ? settings.values : defaultSettings;
  const invoke = useRpc(factoryPreviewActionRpc);
  const feed = useFactoryFeed();
  const toast = useFactoryToast();
  const lock = useRef(false);
  const [busyAction, setBusyAction] = useState<FactoryPreviewActionInput["action"] | null>(null);
  const [showFailures, setShowFailures] = useState(false);

  if (!hasPreviewDecisionContent(run, values.previewEnabled)) return null;

  const disabled = Boolean(readOnly || busyAction || factoryReadOnly(feed));
  const env = run.previewEnv;
  const report = run.testReport;
  const release = run.releaseStatus;
  const previewBadge = env ? describePreviewEnv(env) : null;
  const reportBadge = report ? describeTestReport(report) : null;
  const releaseBadge = release ? describeStagingRelease(release) : null;
  const canOperatePreview = !workspaceArchived && run.status !== "completed" && run.status !== "canceled";
  const isMacTrack = env?.target === "mac-local" || run.envTarget === "mac-local";
  const hasProblems = Boolean(
    env?.lastError ||
    release?.lastError ||
    (report && (report.failedCases.length > 0 || report.status === "failed")),
  );

  async function trigger(
    action: FactoryPreviewActionInput["action"],
    successMessage: string,
    tier?: FactoryPreviewActionInput["tier"],
  ) {
    if (disabled || lock.current) return;
    lock.current = true;
    setBusyAction(action);
    try {
      const result = await invoke({ runId: run.id, action, tier });
      feed.applyRun(result.run);
      toast.success(successMessage);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      lock.current = false;
      setBusyAction(null);
    }
  }

  async function copyEndpoint(endpoint: string, successMessage: string) {
    try {
      await copyText(endpoint);
      toast.success(successMessage);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法复制到剪贴板");
    }
  }

  const activePreviewUrl = env?.previewUrl && env.status !== "released" ? env.previewUrl : null;
  const previewVnc = activePreviewUrl ? safeVncEndpoint(activePreviewUrl) : null;
  const cleanVnc = safeVncEndpoint(env?.cleanVncUrl);
  const hasLinks = Boolean(
    activePreviewUrl ||
    (env?.localLaunchTarget && !workspaceArchived) ||
    env?.cleanVncUrl ||
    report?.reportUrl ||
    report?.videoUrl ||
    release?.url,
  );
  const hasActions = Boolean(
    (canOperatePreview && values.previewEnabled) ||
    (env && env.status !== "released" && canOperatePreview) ||
    (!workspaceArchived && values.releaseDockerHost.trim()) ||
    release ||
    hasProblems,
  );

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: radius.medium,
        padding: compact ? space.sm : space.md,
        gap: space.md,
      }}
    >
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="small" tone="muted">
          预览与验证 · {FACTORY_ENV_TARGET_LABELS[env?.target ?? run.envTarget]}
        </FactoryText>
        {previewBadge && <FactoryTag theme={theme} label={previewBadge.label} tone={previewBadge.tone} icon="Globe" />}
        {reportBadge && <FactoryTag theme={theme} label={reportBadge.label} tone={reportBadge.tone} icon="CheckCircle2" />}
        {report && report.consoleErrors > 0 && (
          <FactoryTag theme={theme} label={`Console ${report.consoleErrors}`} tone="warning" icon="AlertTriangle" />
        )}
        {report && report.http5xxCount > 0 && (
          <FactoryTag theme={theme} label={`5xx ${report.http5xxCount}`} tone="danger" icon="AlertTriangle" />
        )}
        {releaseBadge && <FactoryTag theme={theme} label={releaseBadge.label} tone={releaseBadge.tone} icon="Rocket" />}
      </View>

      {report?.summary ? <FactoryText theme={theme} kind="small" lines={2}>{report.summary}</FactoryText> : null}

      {hasLinks && (
        <View style={factoryStyles.row}>
          {activePreviewUrl && (
            previewVnc ? (
              <FactoryGhostButton
                theme={theme}
                icon="Copy"
                label={`复制远程桌面 ${previewVnc}`}
                onPress={() => void copyEndpoint(previewVnc, "已复制远程桌面地址")}
              />
            ) : (
              <FactoryLink
                theme={theme}
                label={env?.kind === "vnc" ? "打开远程桌面预览" : "打开开发预览"}
                url={activePreviewUrl}
              />
            )
          )}
          {env?.localLaunchTarget && !workspaceArchived && (
            <FactoryButton
              theme={theme}
              size="sm"
              variant="primary"
              icon="Play"
              disabled={disabled}
              label={busyAction === "open_local" ? "正在打开…" : "本机打开预览"}
              onPress={() => void trigger("open_local", "已在本机拉起预览应用")}
            />
          )}
          {env?.cleanVncUrl && (
            cleanVnc ? (
              <FactoryGhostButton
                theme={theme}
                icon="Copy"
                label={`复制 macOS 干净环境 VNC`}
                onPress={() => void copyEndpoint(cleanVnc, "已复制 macOS 干净环境 VNC 地址")}
              />
            ) : (
              <FactoryLink theme={theme} label="macOS 干净环境 VNC" url={env.cleanVncUrl} />
            )
          )}
          {report?.reportUrl && (
            <FactoryLink theme={theme} label="测试报告 / 回放" url={report.reportUrl} />
          )}
          {report?.videoUrl && (
            <FactoryLink theme={theme} label="验证录屏" url={report.videoUrl} />
          )}
          {release?.url && (
            <FactoryLink
              theme={theme}
              label={release.kind === "download-url" ? "下载最新包" : "打开长期测试机"}
              url={release.url}
            />
          )}
        </View>
      )}

      {hasActions && (
        <View style={factoryStyles.row}>
          {canOperatePreview && values.previewEnabled && (
            <FactoryGhostButton
              theme={theme}
              icon="RefreshCw"
              disabled={disabled}
              label={busyAction === "sync" ? "同步中…" : env?.previewUrl ? "刷新预览" : "同步预览"}
              onPress={() => void trigger("sync", "开发预览已刷新")}
            />
          )}
          {canOperatePreview && values.previewEnabled && (
            <FactoryGhostButton
              theme={theme}
              icon="CheckCircle2"
              disabled={disabled}
              label={busyAction === "verify" ? "验证中…" : "跑快速验证"}
              onPress={() => void trigger("verify", "快速验证已完成", "fast")}
            />
          )}
          {canOperatePreview && values.previewEnabled && isMacTrack && (
            <FactoryGhostButton
              theme={theme}
              icon="Laptop"
              disabled={disabled}
              label={busyAction === "clean_verify" ? "克隆启动中…" : "macOS 干净环境验收"}
              onPress={() => void trigger("clean_verify", "macOS 干净环境验收已启动")}
            />
          )}
          {env && env.status !== "released" && canOperatePreview && (
            <FactoryGhostButton
              theme={theme}
              icon="Trash2"
              disabled={disabled}
              label={busyAction === "release" ? "释放中…" : "释放预览"}
              onPress={() => void trigger("release", "临时预览环境已释放")}
            />
          )}
          {!workspaceArchived && values.releaseDockerHost.trim() && (
            <FactoryGhostButton
              theme={theme}
              icon="Rocket"
              disabled={disabled}
              label={busyAction === "promote_demo" ? "发布中…" : "发布到长期测试机"}
              onPress={() => void trigger("promote_demo", "已更新长期测试 / 演示环境")}
            />
          )}
          {release && (
            <FactoryGhostButton
              theme={theme}
              icon="RefreshCw"
              disabled={disabled}
              label={busyAction === "refresh_release" ? "核验中…" : "刷新测试机状态"}
              onPress={() => void trigger("refresh_release", "已刷新测试机上线状态")}
            />
          )}
          {hasProblems && (
            <FactoryGhostButton
              theme={theme}
              icon={showFailures ? "ChevronUp" : "ChevronDown"}
              active={showFailures}
              expanded={showFailures}
              label={showFailures ? "收起异常细节" : "查看异常细节"}
              onPress={() => setShowFailures(!showFailures)}
            />
          )}
        </View>
      )}

      {hasProblems && showFailures && (
        <View style={factoryStyles.stack}>
          {env?.lastError && <FactoryFormattedText theme={theme} text={`预览错误：${env.lastError}`} tone="danger" kind="small" boxed />}
          {release?.lastError && <FactoryFormattedText theme={theme} text={`上线核验：${release.lastError}`} tone="danger" kind="small" boxed />}
          {report && report.failedCases.length > 0 && (
            <FactoryFormattedText
              theme={theme}
              text={report.failedCases.map(item => `• ${item}`).join("\n")}
              tone="danger"
              kind="small"
              boxed
            />
          )}
        </View>
      )}
    </View>
  );
}
