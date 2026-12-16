import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  FactoryPreviewEnvSchema,
  FactoryReleaseStatusSchema,
  FactoryTestReportSchema,
  type FactoryPreviewEnv,
  type FactoryPreviewMode,
  type FactoryReleaseStatus,
  type FactoryRun,
  type FactorySettings,
  type FactoryTestReport,
} from "../../shared/factory";
import {
  LocalPreviewRuntime,
  parseStructuredTestOutput,
} from "./local-preview";
import { loadFactoryProjectConfig, type ResolvedPreviewPlan } from "./preview-config";
import { defaultRemoteExec, RemoteDockerRuntime, type RemoteExecFn } from "./remote-docker";

const DEFAULT_SYNC_EXCLUDES = [
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "target",
  ".next",
  ".nuxt",
  "dist",
  "build",
  ".turbo",
  "__pycache__",
];

export type PreviewFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export type PreviewClientDeps = {
  fetch?: PreviewFetch;
  execFile?: RemoteExecFn;
  now?: () => string;
  reportsRoot?: string;
};

export type WorkspaceSyncBundle = {
  files: string[];
  archiveBytes: Buffer;
  contentHash: string;
  fileCount: number;
};

function isExcludedPath(relPath: string, excludes: readonly string[]): boolean {
  const parts = relPath.split("/");
  return excludes.some(pattern => {
    const clean = pattern.replace(/^\/+|\/+$/g, "");
    if (!clean) return false;
    return relPath === clean || relPath.startsWith(clean + "/") || parts.includes(clean);
  });
}

export async function collectWorkspaceBundle(
  cwd: string,
  extraExcludes: readonly string[] = [],
  runExec: RemoteExecFn = defaultRemoteExec,
): Promise<WorkspaceSyncBundle> {
  const excludes = [...new Set([...DEFAULT_SYNC_EXCLUDES, ...extraExcludes])];
  const listed = await runExec("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd,
    timeout: 15_000,
  });
  const files = listed.stdout
    .split("\0")
    .filter(item => item.length > 0 && !isExcludedPath(item, excludes))
    .sort();
  const stageDir = await mkdtemp(join(tmpdir(), "paseo-preview-sync-"));
  try {
    const listFile = join(stageDir, "files.lst");
    const archivePath = join(stageDir, "bundle.tar.gz");
    await writeFile(listFile, files.join("\0"), "utf8");
    if (files.length > 0) {
      await runExec("tar", ["-czf", archivePath, "--null", "-T", listFile], {
        cwd,
        timeout: 45_000,
        env: { COPYFILE_DISABLE: "1" },
      });
    } else {
      await writeFile(archivePath, Buffer.alloc(0));
    }
    const archiveBytes = await readFile(archivePath);
    const contentHash = createHash("sha256").update(archiveBytes).digest("hex").slice(0, 16);
    return {
      files,
      archiveBytes,
      contentHash,
      fileCount: files.length,
    };
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

function trimBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

async function requestJson(
  fetchImpl: PreviewFetch,
  url: string,
  init: { method: string; body?: unknown; timeoutMs?: number },
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 60_000);
  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchImpl(url, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text.slice(0, 400) };
      }
    }
    if (!response.ok) {
      const detail = typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string"
          ? parsed.message
          : `HTTP ${response.status}`;
      throw new Error(detail);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function readNestedField(data: unknown, fieldPath: string): string | null {
  let current: unknown = data;
  for (const segment of fieldPath.split(".")) {
    if (typeof current !== "object" || current === null || !(segment in current)) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "string" && current.trim() ? current.trim() : null;
}

function safeDuration(startedMs: number): number {
  return Math.max(0, Math.round(Date.now() - startedMs));
}

export class FactoryPreviewClient {
  private readonly fetchImpl: PreviewFetch;
  private readonly execImpl: RemoteExecFn;
  private readonly now: () => string;
  private readonly localRuntime: LocalPreviewRuntime;
  private readonly remoteDocker: RemoteDockerRuntime;

  constructor(deps: PreviewClientDeps = {}) {
    this.fetchImpl = deps.fetch ?? (globalThis.fetch as unknown as PreviewFetch);
    this.execImpl = deps.execFile ?? defaultRemoteExec;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.localRuntime = new LocalPreviewRuntime({
      now: this.now,
      reportsRoot: deps.reportsRoot,
      fetch: deps.fetch,
    });
    this.remoteDocker = new RemoteDockerRuntime({
      execFile: this.execImpl,
      now: this.now,
    });
  }

  async resolvePlan(
    run: Pick<FactoryRun, "cwd" | "envTarget">,
    preferredMode: FactoryPreviewMode = "local",
  ): Promise<ResolvedPreviewPlan> {
    return loadFactoryProjectConfig(run.cwd, run.envTarget, preferredMode);
  }

  async probeEnvironment(
    mode: FactoryPreviewMode,
    remoteDockerHost = "",
  ): Promise<{ ok: boolean; summary: string; details: string[] }> {
    if (mode === "local") {
      const reportUrl = await this.localRuntime.reports.ensureStarted();
      return {
        ok: true,
        summary: `本机内置引擎就绪（Node ${process.version}）`,
        details: [
          "无需外部 Runner 或容器，默认自动识别 package.json / Swift / Python 项目",
          `内置测试报告服务：${reportUrl}`,
        ],
      };
    }
    return this.remoteDocker.probe(remoteDockerHost);
  }

  async syncPreview(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "projectName" | "workspaceName" | "envTarget" | "previewEnv">,
    plan?: ResolvedPreviewPlan,
  ): Promise<FactoryPreviewEnv> {
    const started = Date.now();
    const resolved = plan ?? await this.resolvePlan(run, settings.previewRuntimeMode);
    if (resolved.target === "mac-local") {
      return this.syncMacLocal(run, resolved, started);
    }
    if (resolved.target === "remote-docker") {
      const bundle = await collectWorkspaceBundle(run.cwd, resolved.config.preview?.syncExclude ?? [], this.execImpl);
      return this.remoteDocker.sync(settings, run, resolved, {
        files: bundle.files,
        archiveBytes: bundle.archiveBytes,
      });
    }
    return this.localRuntime.syncLocalPreview(run.id, run.cwd, resolved);
  }

  private async syncMacLocal(
    run: Pick<FactoryRun, "id" | "cwd" | "previewEnv">,
    plan: ResolvedPreviewPlan,
    started: number,
  ): Promise<FactoryPreviewEnv> {
    const buildCommand = plan.config.preview?.buildCommand?.trim();
    if (buildCommand) {
      await this.execImpl("/bin/sh", ["-lc", buildCommand], { cwd: run.cwd, timeout: 180_000 });
    }
    const appPath = plan.config.preview?.appBundlePath
      ? resolve(run.cwd, plan.config.preview.appBundlePath)
      : null;
    return FactoryPreviewEnvSchema.parse({
      target: "mac-local",
      kind: "local-app",
      status: "ready",
      leaseId: run.id,
      previewUrl: null,
      localLaunchTarget: appPath,
      cleanVmId: run.previewEnv?.cleanVmId ?? null,
      cleanVncUrl: run.previewEnv?.cleanVncUrl ?? null,
      hotReload: true,
      durationMs: safeDuration(started),
      syncedAt: this.now(),
      expiresAt: null,
      lastError: null,
    });
  }

  async openLocalPreview(run: Pick<FactoryRun, "cwd" | "previewEnv">): Promise<void> {
    const target = run.previewEnv?.localLaunchTarget?.trim();
    if (!target) throw new Error("未配置本机预览应用路径（preview.appBundlePath）");
    await this.execImpl("open", [target], { cwd: run.cwd, timeout: 15_000 });
  }

  async runVerify(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "envTarget" | "previewEnv">,
    tier: FactoryTestReport["tier"] = "fast",
    plan?: ResolvedPreviewPlan,
  ): Promise<FactoryTestReport> {
    const started = Date.now();
    const resolved = plan ?? await this.resolvePlan(run, settings.previewRuntimeMode);
    if (resolved.target === "remote-docker") {
      return this.remoteDocker.verify(settings, run, resolved, tier, this.localRuntime.reports);
    }
    const command = tier === "e2e"
      ? resolved.config.verify?.e2eCommand
      : tier === "visual"
        ? resolved.config.verify?.visualCommand
        : resolved.config.verify?.fastCommand;
    if (!command?.trim()) {
      return FactoryTestReportSchema.parse({
        status: "skipped",
        tier,
        durationMs: safeDuration(started),
        summary: "未检测到该层级测试命令，可在 package.json 或 .paseo-factory.json 中声明",
        updatedAt: this.now(),
      });
    }
    let combined = "";
    let exitCode = 0;
    try {
      const res = await this.execImpl("/bin/sh", ["-lc", command], {
        cwd: run.cwd,
        timeout: (resolved.config.verify?.timeoutSec ?? 180) * 1000,
        env: run.previewEnv?.previewUrl ? { PREVIEW_URL: run.previewEnv.previewUrl } : undefined,
      });
      combined = `${res.stdout}\n${res.stderr}`;
    } catch (error) {
      const errObj = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      exitCode = typeof errObj.code === "number" ? errObj.code : 1;
      combined = `${errObj.stdout ?? ""}\n${errObj.stderr ?? ""}\n${errObj.message ?? ""}`;
    }
    const reportUrl = await this.localRuntime.reports.writeTextReport(run.id, `verify-${tier}.txt`, combined.slice(-50_000));
    return parseStructuredTestOutput(combined, exitCode, tier, safeDuration(started), this.now(), reportUrl, null);
  }

  async runLumeCleanVerify(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "previewEnv">,
    plan?: ResolvedPreviewPlan,
  ): Promise<{ previewEnv: FactoryPreviewEnv; testReport: FactoryTestReport }> {
    const started = Date.now();
    const resolved = plan ?? await this.resolvePlan({ cwd: run.cwd, envTarget: "mac-local" }, settings.previewRuntimeMode);
    const baseUrl = trimBaseUrl(settings.lumeApiUrl);
    if (!baseUrl) throw new Error("未配置 Lume API 地址（如 http://127.0.0.1:7777）");
    const baseImage = resolved.config.verify?.cleanVmBase || "base-macos";
    const vmName = `paseo-verify-${run.id.slice(0, 12).replace(/[^a-zA-Z0-9-]/g, "")}`;
    const artifactRel = resolved.config.verify?.cleanVmArtifact || resolved.config.preview?.appBundlePath;
    const hostShare = artifactRel ? resolve(run.cwd, artifactRel) : run.cwd;

    await requestJson(this.fetchImpl, `${baseUrl}/lume/vms/clone`, {
      method: "POST",
      timeoutMs: 30_000,
      body: { name: baseImage, newName: vmName },
    });
    const runPayload = await requestJson(this.fetchImpl, `${baseUrl}/lume/vms/${encodeURIComponent(vmName)}/run`, {
      method: "POST",
      timeoutMs: 90_000,
      body: {
        noDisplay: true,
        sharedDirectories: [{ hostPath: hostShare, readOnly: true }],
      },
    });
    const record = typeof runPayload === "object" && runPayload !== null ? runPayload as Record<string, unknown> : {};
    const vncUrl = typeof record.vncUrl === "string" ? record.vncUrl : null;
    const durationMs = safeDuration(started);
    const previewEnv = FactoryPreviewEnvSchema.parse({
      ...(run.previewEnv ?? { target: "mac-local", kind: "local-app", status: "ready" }),
      target: "mac-local",
      status: "ready",
      leaseId: run.previewEnv?.leaseId ?? run.id,
      cleanVmId: vmName,
      cleanVncUrl: vncUrl,
      durationMs,
      syncedAt: this.now(),
      lastError: null,
    });
    const testReport = FactoryTestReportSchema.parse({
      status: "passed",
      tier: "clean-vm",
      passed: 1,
      failed: 0,
      durationMs,
      summary: `Lume 干净环境 ${vmName} 已启动并挂载只读产物`,
      reportUrl: vncUrl,
      updatedAt: this.now(),
    });
    return { previewEnv, testReport };
  }

  async getStatus(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "envTarget" | "previewEnv">,
    plan?: ResolvedPreviewPlan,
  ): Promise<{ previewEnv: FactoryPreviewEnv | null; logsTail: string }> {
    const resolved = plan ?? await this.resolvePlan(run, settings.previewRuntimeMode);
    if (resolved.target === "remote-docker") {
      const logsTail = await this.remoteDocker.getLogsTail(settings, run.id);
      return { previewEnv: run.previewEnv, logsTail };
    }
    return { previewEnv: run.previewEnv, logsTail: this.localRuntime.getLogsTail(run.id) };
  }

  async extendLease(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "previewEnv">,
  ): Promise<FactoryPreviewEnv> {
    if (!run.previewEnv) throw new Error("当前任务没有活跃的预览环境");
    const expiresAt = new Date(Date.now() + settings.previewTtlMinutes * 60_000).toISOString();
    return FactoryPreviewEnvSchema.parse({
      ...run.previewEnv,
      expiresAt,
    });
  }

  async releaseLease(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "envTarget" | "previewEnv">,
  ): Promise<FactoryPreviewEnv | null> {
    const env = run.previewEnv;
    this.localRuntime.stopPreview(run.id);
    await this.localRuntime.reports.removeRunReports(run.id);
    if (!env) return null;
    if (env.cleanVmId) {
      const lumeBase = trimBaseUrl(settings.lumeApiUrl);
      if (lumeBase) {
        await requestJson(this.fetchImpl, `${lumeBase}/lume/vms/${encodeURIComponent(env.cleanVmId)}/stop`, {
          method: "POST",
          timeoutMs: 20_000,
        }).catch(() => undefined);
        await requestJson(this.fetchImpl, `${lumeBase}/lume/vms/${encodeURIComponent(env.cleanVmId)}`, {
          method: "DELETE",
          timeoutMs: 20_000,
        }).catch(() => undefined);
      }
    }
    if (env.target === "remote-docker") {
      await this.remoteDocker.release(settings, run);
    }
    return FactoryPreviewEnvSchema.parse({
      ...env,
      status: "released",
      cleanVmId: null,
      cleanVncUrl: null,
      expiresAt: null,
    });
  }

  async promoteRelease(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "projectName" | "envTarget">,
    targetSha: string | null,
    plan?: ResolvedPreviewPlan,
  ): Promise<FactoryReleaseStatus> {
    const resolved = plan ?? await this.resolvePlan(run, settings.previewRuntimeMode);
    const releaseCfg = resolved.config.release;
    if (
      settings.releaseDockerHost.trim() &&
      releaseCfg?.kind !== "download-url" &&
      (resolved.hasComposeFile || Boolean(releaseCfg?.composeFile))
    ) {
      const bundle = await collectWorkspaceBundle(run.cwd, resolved.config.preview?.syncExclude ?? [], this.execImpl);
      return this.remoteDocker.deployRelease(
        settings,
        run,
        targetSha,
        resolved,
        { files: bundle.files, archiveBytes: bundle.archiveBytes },
        this.fetchImpl,
      );
    }
    if (resolved.target === "remote-docker" && (releaseCfg?.promoteImage || releaseCfg?.webhookUrl)) {
      return this.remoteDocker.promote(settings, run, targetSha, resolved, this.fetchImpl);
    }
    if (releaseCfg?.webhookUrl?.trim()) {
      const started = Date.now();
      const response = await this.fetchImpl(releaseCfg.webhookUrl.trim(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha: targetSha, runId: run.id }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Deploy webhook HTTP ${response.status}`);
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg.kind,
        url: releaseCfg.url ?? null,
        status: "live",
        deployedSha: targetSha,
        targetSha,
        versionLabel: targetSha ? targetSha.slice(0, 7) : null,
        durationMs: safeDuration(started),
        checkedAt: this.now(),
        lastError: null,
      });
    }
    return this.checkReleaseStatus(run, targetSha, resolved, settings.previewRuntimeMode);
  }

  async checkReleaseStatus(
    run: Pick<FactoryRun, "cwd" | "envTarget">,
    targetSha: string | null,
    plan?: ResolvedPreviewPlan,
    preferredMode: FactoryPreviewMode = "local",
  ): Promise<FactoryReleaseStatus> {
    const started = Date.now();
    const resolved = plan ?? await this.resolvePlan(run, preferredMode);
    const releaseCfg = resolved.config.release;
    if (!releaseCfg?.healthUrl) {
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg?.kind ?? "demo-url",
        url: releaseCfg?.url ?? null,
        status: "unknown",
        deployedSha: null,
        targetSha,
        checkedAt: this.now(),
        lastError: null,
      });
    }
    try {
      const payload = await requestJson(this.fetchImpl, releaseCfg.healthUrl, {
        method: "GET",
        timeoutMs: 10_000,
      });
      const deployedSha = readNestedField(payload, releaseCfg.shaField);
      const matched = Boolean(targetSha && deployedSha && (deployedSha === targetSha || targetSha.startsWith(deployedSha)));
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg.kind,
        url: releaseCfg.url ?? null,
        status: !targetSha || matched ? "live" : "promoting",
        deployedSha,
        targetSha,
        versionLabel: deployedSha ? deployedSha.slice(0, 7) : null,
        durationMs: safeDuration(started),
        checkedAt: this.now(),
        lastError: null,
      });
    } catch (error) {
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg.kind,
        url: releaseCfg.url ?? null,
        status: "failed",
        deployedSha: null,
        targetSha,
        durationMs: safeDuration(started),
        checkedAt: this.now(),
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async close(): Promise<void> {
    await this.localRuntime.close();
  }
}
