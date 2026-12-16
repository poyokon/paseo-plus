import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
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
import {
  FactoryProjectConfigSchema,
  loadFactoryProjectConfig,
  type ResolvedPreviewPlan,
} from "./preview-config";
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

function isHostEnvFile(relPath: string): boolean {
  const base = relPath.split("/").at(-1) ?? "";
  if (base === ".env") return true;
  if (!base.startsWith(".env.")) return false;
  return !/^\.env\.(?:example|sample|template|defaults)$/i.test(base);
}

export async function resolveContainedPath(cwd: string, candidate: string): Promise<string> {
  const rootReal = await realpath(cwd);
  const resolvedPath = resolve(rootReal, candidate);
  const targetReal = await realpath(resolvedPath);
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
    throw new Error("路径超出当前项目工作区范围");
  }
  return targetReal;
}

export async function collectCommitBundle(
  cwd: string,
  commitRef: string,
  extraExcludes: readonly string[] = [],
  runExec: RemoteExecFn = defaultRemoteExec,
): Promise<WorkspaceSyncBundle> {
  const ref = commitRef.trim();
  if (!/^(?:[a-fA-F0-9]{7,40}|HEAD)$/.test(ref)) {
    throw new Error("无效的发布提交引用");
  }
  const excludes = [...new Set([...DEFAULT_SYNC_EXCLUDES, ...extraExcludes])];
  const listed = await runExec("git", ["ls-tree", "-r", "--name-only", "-z", ref], {
    cwd,
    timeout: 15_000,
  });
  const files = listed.stdout
    .split("\0")
    .filter(item => item.length > 0 && !isExcludedPath(item, excludes) && !isHostEnvFile(item))
    .sort();
  if (files.length === 0) {
    throw new Error("目标提交中没有可发布的文件");
  }
  const stageDir = await mkdtemp(join(tmpdir(), "paseo-release-sync-"));
  try {
    const archivePath = join(stageDir, "release.tar.gz");
    await runExec("git", ["archive", "--format=tar.gz", "--output", archivePath, ref, "--", ...files], {
      cwd,
      timeout: 60_000,
    });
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
      fetch: deps.fetch ?? (deps.execFile ? undefined : this.fetchImpl),
      now: this.now,
    });
  }

  async resolvePlan(
    run: Pick<FactoryRun, "cwd" | "envTarget">,
    preferredMode: FactoryPreviewMode = "local",
  ): Promise<ResolvedPreviewPlan> {
    return loadFactoryProjectConfig(run.cwd, run.envTarget, preferredMode);
  }

  async resolveCommitPlan(
    cwd: string,
    commitRef: string,
    preferredMode: FactoryPreviewMode = "local",
  ): Promise<ResolvedPreviewPlan> {
    const ref = commitRef.trim();
    if (!/^(?:[a-fA-F0-9]{7,40}|HEAD)$/.test(ref)) {
      throw new Error("无效的发布提交引用");
    }
    const listed = await this.execImpl("git", ["ls-tree", "-r", "--name-only", "-z", ref], {
      cwd,
      timeout: 15_000,
    });
    const fileSet = new Set(listed.stdout.split("\0").filter(Boolean));
    const hasComposeYml = fileSet.has("compose.yml");
    const hasDockerCompose = fileSet.has("docker-compose.yml");
    const defaultCompose = hasComposeYml ? "compose.yml" : "docker-compose.yml";
    if (fileSet.has(".paseo-factory.json")) {
      const cfgOut = await this.execImpl("git", ["show", `${ref}:.paseo-factory.json`], {
        cwd,
        timeout: 15_000,
      });
      const parsed = FactoryProjectConfigSchema.parse(JSON.parse(cfgOut.stdout));
      const explicitCompose = parsed.release?.composeFile ?? parsed.preview?.composeFile;
      const hasComposeFile = explicitCompose ? fileSet.has(explicitCompose) : (hasComposeYml || hasDockerCompose);
      const target = parsed.target === "auto"
        ? (preferredMode === "remote-docker" && hasComposeFile ? "remote-docker" : "local")
        : parsed.target;
      const mergedConfig = !parsed.preview && (hasComposeYml || hasDockerCompose)
        ? FactoryProjectConfigSchema.parse({
            ...parsed,
            preview: { mode: "compose", composeFile: defaultCompose },
          })
        : parsed;
      return {
        source: "config",
        target,
        hasPreviewServer: Boolean(
          mergedConfig.preview?.devCommand ||
          mergedConfig.preview?.mode === "compose" ||
          mergedConfig.preview?.appBundlePath ||
          (target === "remote-docker" && hasComposeFile),
        ),
        hasComposeFile,
        config: mergedConfig,
      };
    }
    const hasComposeFile = hasComposeYml || hasDockerCompose;
    const target = preferredMode === "remote-docker" && hasComposeFile ? "remote-docker" : "local";
    return {
      source: hasComposeFile ? "detected" : "none",
      target,
      hasPreviewServer: hasComposeFile,
      hasComposeFile,
      config: FactoryProjectConfigSchema.parse({
        target,
        ...(hasComposeFile ? { preview: { mode: "compose", composeFile: defaultCompose } } : {}),
      }),
    };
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
      ? await resolveContainedPath(run.cwd, plan.config.preview.appBundlePath)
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
    const safeTarget = await resolveContainedPath(run.cwd, target);
    await this.execImpl("open", [safeTarget], { cwd: run.cwd, timeout: 15_000 });
  }

  async runVerify(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "envTarget" | "previewEnv">,
    tier: FactoryTestReport["tier"] = "fast",
    plan?: ResolvedPreviewPlan,
  ): Promise<FactoryTestReport> {
    const started = Date.now();
    const resolved = plan ?? await this.resolvePlan(run, settings.previewRuntimeMode);
    if (tier === "clean-vm") {
      const outcome = await this.runLumeCleanVerify(settings, run, resolved);
      return outcome.testReport;
    }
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
    const hostShare = artifactRel ? await resolveContainedPath(run.cwd, artifactRel) : await realpath(run.cwd);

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
    const existingActive = run.previewEnv && run.previewEnv.status !== "released" ? run.previewEnv : null;
    const previewEnv = FactoryPreviewEnvSchema.parse({
      ...(existingActive ?? { target: "mac-local", kind: "local-app", status: "ready" }),
      target: existingActive ? existingActive.target : "mac-local",
      status: existingActive ? existingActive.status : "ready",
      leaseId: existingActive?.leaseId ?? run.id,
      cleanVmId: vmName,
      cleanVncUrl: vncUrl,
      durationMs,
      syncedAt: this.now(),
      lastError: null,
    });
    const testReport = FactoryTestReportSchema.parse({
      status: "running",
      tier: "clean-vm",
      passed: 0,
      failed: 0,
      durationMs,
      summary: `Lume 干净环境 ${vmName} 已启动并挂载只读产物，待人工验收`,
      reportUrl: null,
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
      const logsTail = await this.remoteDocker.getLogsTail(settings, run);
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
    const cleanupErrors: string[] = [];
    let remainingCleanVmId = env.cleanVmId;
    let remainingCleanVncUrl = env.cleanVncUrl;
    if (env.cleanVmId) {
      const lumeBase = trimBaseUrl(settings.lumeApiUrl);
      if (lumeBase) {
        try {
          await requestJson(this.fetchImpl, `${lumeBase}/lume/vms/${encodeURIComponent(env.cleanVmId)}/stop`, {
            method: "POST",
            timeoutMs: 20_000,
          });
          await requestJson(this.fetchImpl, `${lumeBase}/lume/vms/${encodeURIComponent(env.cleanVmId)}`, {
            method: "DELETE",
            timeoutMs: 20_000,
          });
          remainingCleanVmId = null;
          remainingCleanVncUrl = null;
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    if (env.target === "remote-docker") {
      try {
        await this.remoteDocker.release(settings, run);
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (cleanupErrors.length > 0) {
      return FactoryPreviewEnvSchema.parse({
        ...env,
        status: "failed",
        cleanVmId: remainingCleanVmId,
        cleanVncUrl: remainingCleanVncUrl,
        lastError: ("释放预览环境失败：" + cleanupErrors.join("；")).slice(0, 300),
      });
    }
    return FactoryPreviewEnvSchema.parse({
      ...env,
      status: "released",
      cleanVmId: null,
      cleanVncUrl: null,
      expiresAt: null,
      lastError: null,
    });
  }

  async promoteRelease(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "projectName" | "envTarget" | "previewEnv">,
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
      const bundle = await collectCommitBundle(
        run.cwd,
        targetSha ?? "HEAD",
        resolved.config.preview?.syncExclude ?? [],
        this.execImpl,
      );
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
      const bundle = releaseCfg.promoteImage
        ? await collectCommitBundle(
            run.cwd,
            targetSha ?? "HEAD",
            resolved.config.preview?.syncExclude ?? [],
            this.execImpl,
          )
        : undefined;
      return this.remoteDocker.promote(
        settings,
        run,
        targetSha,
        resolved,
        this.fetchImpl,
        bundle ? { files: bundle.files, archiveBytes: bundle.archiveBytes } : undefined,
      );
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
        status: releaseCfg.healthUrl ? "promoting" : "live",
        deployedSha: releaseCfg.healthUrl ? null : targetSha,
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
    run: Pick<FactoryRun, "cwd" | "envTarget"> & { releaseStatus?: FactoryReleaseStatus | null },
    targetSha: string | null,
    plan?: ResolvedPreviewPlan,
    preferredMode: FactoryPreviewMode = "local",
  ): Promise<FactoryReleaseStatus> {
    const started = Date.now();
    const resolved = plan ?? await this.resolvePlan(run, preferredMode);
    const releaseCfg = resolved.config.release;
    const prev = run.releaseStatus ?? null;
    const effectiveTarget = targetSha ?? prev?.targetSha ?? null;
    const effectiveHealthUrl = releaseCfg?.healthUrl?.trim() || prev?.healthUrl?.trim() || null;
    const effectiveShaField = releaseCfg?.healthUrl?.trim()
      ? releaseCfg.shaField
      : (prev?.shaField || releaseCfg?.shaField || "commitSha");
    const preservePending = prev && prev.pendingReleaseId && (!effectiveTarget || prev.targetSha === effectiveTarget)
      ? {
          pendingReleaseId: prev.pendingReleaseId,
          releaseHost: prev.releaseHost,
          releaseBaseDir: prev.releaseBaseDir,
          releaseProjectSlug: prev.releaseProjectSlug,
        }
      : {
          pendingReleaseId: null,
          releaseHost: null,
          releaseBaseDir: null,
          releaseProjectSlug: null,
        };
    if (!effectiveHealthUrl) {
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg?.kind ?? prev?.kind ?? "demo-url",
        url: releaseCfg?.url ?? prev?.url ?? null,
        status: prev?.status ?? "unknown",
        deployedSha: prev?.deployedSha ?? null,
        targetSha: effectiveTarget,
        versionLabel: prev?.versionLabel ?? null,
        ...preservePending,
        healthUrl: null,
        shaField: null,
        checkedAt: this.now(),
        lastError: prev?.lastError ?? null,
      });
    }
    try {
      const payload = await requestJson(this.fetchImpl, effectiveHealthUrl, {
        method: "GET",
        timeoutMs: 10_000,
      });
      const deployedSha = readNestedField(payload, effectiveShaField);
      const matched = Boolean(effectiveTarget && deployedSha && (deployedSha === effectiveTarget || effectiveTarget.startsWith(deployedSha)));
      const nowLive = !effectiveTarget || matched;
      if (nowLive && prev?.pendingReleaseId && preservePending.pendingReleaseId) {
        await this.remoteDocker.activatePendingRelease(prev);
      }
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg?.kind ?? prev?.kind ?? "demo-url",
        url: releaseCfg?.url ?? prev?.url ?? null,
        status: nowLive ? "live" : "promoting",
        deployedSha,
        targetSha: effectiveTarget,
        versionLabel: deployedSha ? deployedSha.slice(0, 7) : null,
        ...(nowLive
          ? { pendingReleaseId: null, releaseHost: null, releaseBaseDir: null, releaseProjectSlug: null }
          : preservePending),
        healthUrl: effectiveHealthUrl,
        shaField: effectiveShaField,
        durationMs: safeDuration(started),
        checkedAt: this.now(),
        lastError: null,
      });
    } catch (error) {
      return FactoryReleaseStatusSchema.parse({
        kind: releaseCfg?.kind ?? prev?.kind ?? "demo-url",
        url: releaseCfg?.url ?? prev?.url ?? null,
        status: "failed",
        deployedSha: null,
        targetSha: effectiveTarget,
        ...preservePending,
        healthUrl: effectiveHealthUrl,
        shaField: effectiveShaField,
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
