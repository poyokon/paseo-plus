import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ENV_TARGET_LABELS,
  FactorySettingsSchema,
  factoryPreviewActionRpc,
  factorySettings,
  type FactoryPreviewActionInput,
  type FactoryRun,
} from "../../shared/factory";
import {
  describePreviewEnv,
  describeReleaseStatus,
  describeTestReport,
  hasPreviewDecisionContent,
  safeVncEndpoint,
} from "./preview-model";
import { useFactoryFeed } from "./store";
import {
  FactoryButton,
  FactoryCard,
  FactoryFormattedText,
  FactoryGhostButton,
  FactoryLink,
  FactoryTag,
  FactoryText,
  factoryReadOnly,
  factoryStyles,
  useFactoryToast,
  type FactoryTheme,
} from "./ui";

const defaultSettings = FactorySettingsSchema.parse({});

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
  const releaseBadge = release ? describeReleaseStatus(release) : null;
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

  const previewVnc = env?.previewUrl && env.status !== "released" ? safeVncEndpoint(env.previewUrl) : null;
  const cleanVnc = safeVncEndpoint(env?.cleanVncUrl);
  const body = (
    <View style={factoryStyles.stack}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="small" tone="muted">
          预览与验证决策 · {FACTORY_ENV_TARGET_LABELS[env?.target ?? run.envTarget]}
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

      <View style={factoryStyles.row}>
        {env?.previewUrl && env.status !== "released" && (
          previewVnc
            ? <FactoryTag theme={theme} label={`远程桌面 ${previewVnc}`} tone="info" icon="Laptop" />
            : (
              <FactoryLink
                theme={theme}
                label={env.kind === "vnc" ? "打开远程桌面预览" : "打开开发预览"}
                url={env.previewUrl}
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
          cleanVnc
            ? <FactoryTag theme={theme} label={`Lume VNC ${cleanVnc}`} tone="info" icon="Laptop" />
            : <FactoryLink theme={theme} label="Lume 干净画面" url={env.cleanVncUrl} />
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
            label={release.kind === "download-url" ? "下载 main 最新包" : "打开 main 演示"}
            url={release.url}
          />
        )}
      </View>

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
            label={busyAction === "clean_verify" ? "克隆启动中…" : "Lume 干净验收"}
            onPress={() => void trigger("clean_verify", "Lume 干净环境验收已启动")}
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
            label={busyAction === "refresh_release" ? "核验中…" : "刷新 main 状态"}
            onPress={() => void trigger("refresh_release", "已刷新 main 上线状态")}
          />
        )}
        {hasProblems && (
          <FactoryGhostButton
            theme={theme}
            icon={showFailures ? "ChevronUp" : "ChevronDown"}
            active={showFailures}
            label={showFailures ? "收起异常细节" : "查看异常细节"}
            onPress={() => setShowFailures(!showFailures)}
          />
        )}
      </View>

      {hasProblems && (showFailures || !compact) && (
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

  if (compact) {
    return (
      <View
        style={{
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
        }}
      >
        {body}
      </View>
    );
  }

  return <FactoryCard theme={theme}>{body}</FactoryCard>;
}
