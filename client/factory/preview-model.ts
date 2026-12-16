import type {
  FactoryPreviewEnv,
  FactoryReleaseStatus,
  FactoryRun,
  FactoryTestReport,
} from "../../shared/factory";
import type { FactoryTone } from "./model";

export function formatDurationCompact(durationMs: number | null | undefined): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}

export function describePreviewEnv(env: FactoryPreviewEnv): { label: string; tone: FactoryTone } {
  const elapsed = formatDurationCompact(env.durationMs);
  const suffix = elapsed ? ` · ${elapsed}` : "";
  switch (env.status) {
    case "ready":
      return {
        label: (env.hotReload ? "热预览就绪" : "预览就绪") + suffix,
        tone: "success",
      };
    case "syncing":
      return { label: "同步预览中…", tone: "info" };
    case "building":
      return { label: "构建预览中…", tone: "info" };
    case "failed":
      return { label: "预览异常", tone: "danger" };
    case "released":
      return { label: "预览已释放", tone: "muted" };
    default:
      return { label: "未启动预览", tone: "muted" };
  }
}

export function describeTestReport(report: FactoryTestReport): { label: string; tone: FactoryTone } {
  const elapsed = formatDurationCompact(report.durationMs);
  const suffix = elapsed ? ` · ${elapsed}` : "";
  if (report.status === "running") return { label: "验证中…", tone: "info" };
  if (report.status === "skipped") return { label: "未执行验证", tone: "muted" };
  if (report.status === "failed" || report.failed > 0) {
    return {
      label: `测试失败 ${report.failed} / 通过 ${report.passed}${suffix}`,
      tone: "danger",
    };
  }
  const warnNet = report.consoleErrors > 0 || report.http5xxCount > 0;
  return {
    label: `测试通过 ${report.passed}${suffix}`,
    tone: warnNet ? "warning" : "success",
  };
}

export function describeReleaseStatus(release: FactoryReleaseStatus): { label: string; tone: FactoryTone } {
  const sha = release.versionLabel || (release.deployedSha ? release.deployedSha.slice(0, 7) : "");
  const suffix = sha ? ` · ${sha}` : "";
  switch (release.status) {
    case "live":
      return { label: `main 已上线${suffix}`, tone: "success" };
    case "promoting":
      return { label: "main 上线中…", tone: "info" };
    case "failed":
      return { label: "main 上线异常", tone: "danger" };
    default:
      return { label: "main 状态待刷新", tone: "muted" };
  }
}

export function safeVncEndpoint(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (!/^vnc:\/\/[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(trimmed)) return null;
  return trimmed;
}

export function hasRealPreviewData(run: FactoryRun): boolean {
  return Boolean(run.previewEnv || run.testReport || run.releaseStatus);
}

export function isPreviewReady(run: FactoryRun): boolean {
  return Boolean(
    run.previewEnv &&
    run.previewEnv.status === "ready" &&
    (run.previewEnv.previewUrl?.trim() || run.previewEnv.localLaunchTarget?.trim()),
  );
}

export function isReleasePromoting(run: FactoryRun): boolean {
  return run.releaseStatus?.status === "promoting";
}

export function hasPreviewDecisionContent(run: FactoryRun, previewEnabled: boolean): boolean {
  return Boolean(
    run.previewEnv ||
    run.testReport ||
    run.releaseStatus ||
    (previewEnabled && run.status !== "canceled"),
  );
}
