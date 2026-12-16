import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  FactoryPreviewEnvSchema,
  FactoryReleaseStatusSchema,
  type FactoryPreviewEnv,
  type FactoryReleaseStatus,
  type FactoryRun,
  type FactorySettings,
  type FactoryTestReport,
} from "../../shared/factory";
import {
  parseStructuredTestOutput,
  sanitizeSlug,
  type LocalReportServer,
} from "./local-preview";
import type { ResolvedPreviewPlan } from "./preview-config";

const execFileAsync = promisify(execFile);

const REBUILD_TRIGGER_BASENAMES = new Set([
  "Dockerfile",
  "docker-compose.yml",
  "compose.yml",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pyproject.toml",
  "requirements.txt",
  "uv.lock",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
]);

export type RemoteDockerTarget = {
  sshUri: string;
  sshDestination: string;
  sshPort: string | null;
  hostname: string;
};

export type RemoteExecFn = (
  file: string,
  args: readonly string[],
  options?: { cwd?: string; timeout?: number; env?: Record<string, string | undefined>; input?: Buffer },
) => Promise<{ stdout: string; stderr: string }>;

export function defaultRemoteExec(
  file: string,
  args: readonly string[],
  options?: { cwd?: string; timeout?: number; env?: Record<string, string | undefined>; input?: Buffer },
): Promise<{ stdout: string; stderr: string }> {
  if (options?.input !== undefined) {
    return new Promise((resolveRun, rejectRun) => {
      const child = spawn(file, [...args], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        rejectRun(new Error(`Command timed out: ${file}`));
      }, options.timeout ?? 120_000);
      child.stdout.on("data", chunk => out.push(Buffer.from(chunk)));
      child.stderr.on("data", chunk => err.push(Buffer.from(chunk)));
      child.once("error", error => {
        clearTimeout(timer);
        rejectRun(error);
      });
      child.once("close", code => {
        clearTimeout(timer);
        const stdout = Buffer.concat(out).toString("utf8");
        const stderr = Buffer.concat(err).toString("utf8");
        if (code === 0) resolveRun({ stdout, stderr });
        else rejectRun(Object.assign(new Error(stderr.trim() || `${file} exited with ${code}`), { code, stdout, stderr }));
      });
      child.stdin.end(options.input);
    });
  }
  return execFileAsync(file, [...args], {
    cwd: options?.cwd,
    timeout: options?.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...options?.env },
  });
}

export function parseRemoteDockerTarget(raw: string): RemoteDockerTarget {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("未配置远端 Docker SSH 地址（例如 ssh://dev@preview-vm）");
  const normalized = trimmed.startsWith("ssh://") ? trimmed : `ssh://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("远端 Docker 地址格式无效，应为 ssh://user@host 或 ssh://host");
  }
  if (parsed.protocol !== "ssh:" || !parsed.hostname || parsed.password || (parsed.pathname !== "" && parsed.pathname !== "/")) {
    throw new Error("远端 Docker 地址仅支持 ssh://[user@]host[:port]，禁止包含密码或路径");
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(parsed.hostname) || (parsed.username && !/^[a-zA-Z0-9._-]+$/.test(parsed.username))) {
    throw new Error("远端 Docker 主机名或用户名包含非法字符");
  }
  const sshDestination = parsed.username ? `${parsed.username}@${parsed.hostname}` : parsed.hostname;
  const sshPort = parsed.port || null;
  const sshUri = `ssh://${sshDestination}${sshPort ? `:${sshPort}` : ""}`;
  return { sshUri, sshDestination, sshPort, hostname: parsed.hostname };
}

function sshArgs(target: RemoteDockerTarget, remoteCommand: string): string[] {
  return [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    ...(target.sshPort ? ["-p", target.sshPort] : []),
    target.sshDestination,
    remoteCommand,
  ];
}

export async function computeDependencyHash(cwd: string, files: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  const relevant = files.filter(rel => REBUILD_TRIGGER_BASENAMES.has(rel.split("/").at(-1) ?? "")).sort();
  for (const rel of relevant) {
    hash.update(rel);
    hash.update("\0");
    try {
      hash.update(await readFile(join(cwd, rel)));
    } catch {
      hash.update("missing");
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

export function buildRemoteComposeOverride(options: {
  slug: string;
  service: string;
  port: number;
  mode: "hot" | "compose" | "local-app";
  remoteRunDir: string;
  devCommand?: string;
  previewDomain?: string;
}): string {
  const lines = [
    "services:",
    `  ${options.service}:`,
  ];
  const domain = options.previewDomain?.trim().replace(/^\.+|\.+$/g, "") ?? "";
  if (domain) {
    const router = `paseo-${options.slug}`;
    const host = `${options.slug}.${domain}`;
    lines.push("    ports: !reset []");
    lines.push("    labels:");
    lines.push('      - "traefik.enable=true"');
    lines.push(`      - "traefik.http.routers.${router}.rule=Host(\`${host}\`)"`);
    lines.push(`      - "traefik.http.services.${router}.loadbalancer.server.port=${options.port}"`);
    lines.push(`      - "paseo.factory.lease=${options.slug}"`);
  } else {
    lines.push("    ports: !override");
    lines.push(`      - "0:${options.port}"`);
    lines.push("    labels:");
    lines.push(`      - "paseo.factory.lease=${options.slug}"`);
  }
  if (options.mode === "hot") {
    lines.push("    volumes:");
    lines.push(`      - ${options.remoteRunDir}:/workspace`);
    if (options.devCommand) {
      lines.push(`    command: ["/bin/sh", "-lc", ${JSON.stringify(options.devCommand)}]`);
    }
  }
  return lines.join("\n") + "\n";
}

export function buildReleaseComposeOverride(options: {
  slug: string;
  service: string;
  port: number;
  hostPort?: number;
  domain?: string;
}): string {
  const lines = [
    "services:",
    `  ${options.service}:`,
  ];
  const domain = options.domain?.trim().replace(/^\.+|\.+$/g, "") ?? "";
  if (domain) {
    const router = `paseo-demo-${options.slug}`;
    lines.push("    ports: !reset []");
    lines.push("    labels:");
    lines.push('      - "traefik.enable=true"');
    lines.push(`      - "traefik.http.routers.${router}.rule=Host(\`${domain}\`)"`);
    lines.push(`      - "traefik.http.services.${router}.loadbalancer.server.port=${options.port}"`);
    lines.push(`      - "paseo.factory.release=${options.slug}"`);
  } else {
    if (options.hostPort) {
      lines.push("    ports: !override");
      lines.push(`      - "${options.hostPort}:${options.port}"`);
    }
    lines.push("    labels:");
    lines.push(`      - "paseo.factory.release=${options.slug}"`);
  }
  return lines.join("\n") + "\n";
}

function resolveRemoteDirExpr(rawBase: string, fallback: string, slug: string): string {
  const base = (rawBase.trim() || fallback).replace(/\/+$/, "");
  if (base.includes("..")) throw new Error("远端目录路径禁止包含 ..");
  if (base.startsWith("~/")) {
    const rel = base.slice(2);
    if (!/^[a-zA-Z0-9._/-]+$/.test(rel)) throw new Error("远端目录路径仅支持标准路径字符");
    return `"$HOME/${rel}/${slug}"`;
  }
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(base)) throw new Error("远端目录路径仅支持 / 或 ~/ 开头的标准路径");
  return `'${base}/${slug}'`;
}

function assertSafeComposeRef(composeFile: string, service: string): void {
  if (!/^[a-zA-Z0-9._/-]+$/.test(composeFile) || composeFile.includes("..")) {
    throw new Error("Compose 文件路径包含非法字符");
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(service)) {
    throw new Error("Compose 服务名包含非法字符");
  }
}

function parseMappedPort(output: string): number | null {
  const match = /:(\d+)\s*$/.exec(output.trim().split(/\r?\n/)[0] ?? "");
  return match ? Number(match[1]) : null;
}

function parseSshConfigHostname(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^hostname\s+(\S+)$/i.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

export class RemoteDockerRuntime {
  private readonly execImpl: RemoteExecFn;
  private readonly now: () => string;
  private readonly depHashes = new Map<string, string>();
  private readonly syncedFiles = new Map<string, string[]>();

  constructor(deps: { execFile?: RemoteExecFn; now?: () => string } = {}) {
    this.execImpl = deps.execFile ?? defaultRemoteExec;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  private async resolveBrowserHost(target: RemoteDockerTarget): Promise<string> {
    try {
      const res = await this.execImpl("ssh", ["-G", target.sshDestination], { timeout: 5_000 });
      return parseSshConfigHostname(res.stdout) ?? target.hostname;
    } catch {
      return target.hostname;
    }
  }

  async probe(remoteDockerHost: string): Promise<{ ok: boolean; summary: string; details: string[] }> {
    try {
      const target = parseRemoteDockerTarget(remoteDockerHost);
      const browserHost = await this.resolveBrowserHost(target);
      const sshRes = await this.execImpl(
        "ssh",
        sshArgs(target, "docker version --format '{{.Server.Version}}' && printf '\\n' && docker compose version --short"),
        { timeout: 15_000 },
      );
      const lines = sshRes.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const engineVer = lines[0] || "unknown";
      const composeVer = lines[1] || "unknown";
      return {
        ok: true,
        summary: `已通过 SSH 连通 ${target.hostname}（Docker ${engineVer} · Compose ${composeVer}）`,
        details: [
          `传输方式：原生 SSH 直连（${target.sshUri}）`,
          `解析预览主机：${browserHost}`,
          `Docker Server: ${engineVer}`,
          `Docker Compose: ${composeVer}`,
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        summary: "远端 Docker 连接失败：" + message.slice(0, 140),
        details: [message],
      };
    }
  }

  private remoteRunDir(settings: FactorySettings, slug: string): string {
    const base = (settings.remoteBaseDir.trim() || "/var/tmp/paseo-factory-runs").replace(/\/+$/, "");
    if (!/^\/[a-zA-Z0-9._/-]+$/.test(base)) throw new Error("远端目录路径仅支持标准绝对路径字符");
    return `${base}/${slug}`;
  }

  async sync(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "previewEnv">,
    plan: ResolvedPreviewPlan,
    bundle: { files: readonly string[]; archiveBytes: Buffer },
  ): Promise<FactoryPreviewEnv> {
    const started = Date.now();
    const target = parseRemoteDockerTarget(settings.remoteDockerHost);
    const slug = sanitizeSlug(run.id);
    const remoteDir = this.remoteRunDir(settings, slug);
    const prevFiles = this.syncedFiles.get(slug) ?? [];
    const nextSet = new Set(bundle.files);
    const removed = prevFiles.filter(item => !nextSet.has(item));

    const prepParts = [`mkdir -p '${remoteDir}'`];
    for (const rel of removed) {
      if (/^[a-zA-Z0-9._/@+-]+$/.test(rel) && !rel.includes("..")) {
        prepParts.push(`rm -f '${remoteDir}/${rel}'`);
      }
    }
    prepParts.push(`tar -xzf - -C '${remoteDir}'`);
    await this.execImpl("ssh", sshArgs(target, prepParts.join(" && ")), {
      timeout: 60_000,
      input: bundle.archiveBytes,
    });

    const composeFile = plan.config.preview?.composeFile ?? "docker-compose.yml";
    const service = plan.config.preview?.service ?? "web";
    const port = plan.config.preview?.port ?? 3000;
    const mode = plan.config.preview?.mode ?? "hot";
    const overrideYaml = buildRemoteComposeOverride({
      slug,
      service,
      port,
      mode,
      remoteRunDir: remoteDir,
      devCommand: plan.config.preview?.devCommand,
      previewDomain: settings.remotePreviewDomain,
    });

    await this.execImpl("ssh", sshArgs(target, `cat > '${remoteDir}/compose.paseo.override.yml'`), {
      timeout: 15_000,
      input: Buffer.from(overrideYaml, "utf8"),
    });

    const depHash = await computeDependencyHash(run.cwd, bundle.files);
    const prevHash = this.depHashes.get(slug);
    const hadReady = run.previewEnv?.status === "ready" && prevHash !== undefined;
    const needsRebuild = !hadReady || mode === "compose" || prevHash !== depHash;

    const project = `paseo-${slug}`;
    if (needsRebuild) {
      await this.execImpl(
        "ssh",
        sshArgs(
          target,
          `cd '${remoteDir}' && DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1 docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.override.yml up -d --build --remove-orphans`,
        ),
        { timeout: 180_000 },
      );
    }

    this.depHashes.set(slug, depHash);
    this.syncedFiles.set(slug, [...bundle.files]);

    let previewUrl: string | null = null;
    const domain = settings.remotePreviewDomain.trim().replace(/^\.+|\.+$/g, "");
    if (domain) {
      previewUrl = `http://${slug}.${domain}`;
    } else {
      const portRes = await this.execImpl(
        "ssh",
        sshArgs(
          target,
          `cd '${remoteDir}' && docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.override.yml port '${service}' '${port}'`,
        ),
        { timeout: 15_000 },
      );
      const mapped = parseMappedPort(portRes.stdout);
      const browserHost = mapped ? await this.resolveBrowserHost(target) : null;
      previewUrl = mapped && browserHost ? `http://${browserHost}:${mapped}` : null;
    }

    const expiresAt = new Date(Date.now() + settings.previewTtlMinutes * 60_000).toISOString();
    return FactoryPreviewEnvSchema.parse({
      target: "remote-docker",
      kind: "url",
      status: "ready",
      leaseId: slug,
      previewUrl,
      hotReload: mode === "hot",
      durationMs: Math.max(0, Date.now() - started),
      syncedAt: this.now(),
      expiresAt,
      lastError: null,
    });
  }

  async verify(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "previewEnv">,
    plan: ResolvedPreviewPlan,
    tier: FactoryTestReport["tier"],
    reports: LocalReportServer,
  ): Promise<FactoryTestReport> {
    const started = Date.now();
    const target = parseRemoteDockerTarget(settings.remoteDockerHost);
    const slug = sanitizeSlug(run.id);
    const remoteDir = this.remoteRunDir(settings, slug);
    const composeFile = plan.config.preview?.composeFile ?? "docker-compose.yml";
    const service = plan.config.preview?.service ?? "web";
    const project = `paseo-${slug}`;
    const command = tier === "e2e"
      ? (plan.config.verify?.e2eCommand || "npx playwright test")
      : tier === "visual"
        ? (plan.config.verify?.visualCommand || plan.config.verify?.e2eCommand || "npm test")
        : (plan.config.verify?.fastCommand || "npm test");

    let combined = "";
    let exitCode = 0;
    try {
      const res = await this.execImpl("ssh", sshArgs(target,
        `cd '${remoteDir}' && docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.override.yml exec -T '${service}' /bin/sh -lc ${JSON.stringify(command)}`), {
        timeout: (plan.config.verify?.timeoutSec ?? 180) * 1000,
      });
      combined = `${res.stdout}\n${res.stderr}`;
    } catch (error) {
      const errObj = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      exitCode = typeof errObj.code === "number" ? errObj.code : 1;
      combined = `${errObj.stdout ?? ""}\n${errObj.stderr ?? ""}\n${errObj.message ?? ""}`;
    }

    const reportUrl = await reports.writeTextReport(run.id, `verify-${tier}.txt`, combined.slice(-50_000));
    return parseStructuredTestOutput(combined, exitCode, tier, Date.now() - started, this.now(), reportUrl, null);
  }

  async getLogsTail(settings: FactorySettings, runId: string): Promise<string> {
    try {
      const target = parseRemoteDockerTarget(settings.remoteDockerHost);
      const slug = sanitizeSlug(runId);
      const res = await this.execImpl("ssh", sshArgs(target, `docker compose -p 'paseo-${slug}' logs --tail=80`), {
        timeout: 10_000,
      });
      return res.stdout.slice(-2000);
    } catch {
      return "";
    }
  }

  async release(settings: FactorySettings, run: Pick<FactoryRun, "id" | "previewEnv">): Promise<void> {
    if (!settings.remoteDockerHost.trim()) return;
    const target = parseRemoteDockerTarget(settings.remoteDockerHost);
    const slug = sanitizeSlug(run.previewEnv?.leaseId ?? run.id);
    const remoteDir = this.remoteRunDir(settings, slug);
    const project = `paseo-${slug}`;
    await this.execImpl("ssh", sshArgs(target,
      `if [ -d '${remoteDir}' ]; then cd '${remoteDir}' && docker compose -p '${project}' down -v --remove-orphans || true; fi; rm -rf '${remoteDir}'`), {
      timeout: 45_000,
    }).catch(() => undefined);
    this.depHashes.delete(slug);
    this.syncedFiles.delete(slug);
  }

  async deployRelease(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id" | "cwd" | "projectName">,
    targetSha: string | null,
    plan: ResolvedPreviewPlan,
    bundle: { files: readonly string[]; archiveBytes: Buffer },
    fetchImpl: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>,
  ): Promise<FactoryReleaseStatus> {
    const started = Date.now();
    const releaseCfg = plan.config.release;
    const target = parseRemoteDockerTarget(settings.releaseDockerHost);
    const slug = sanitizeSlug(releaseCfg?.projectName || run.projectName || run.id);
    const remoteDirExpr = resolveRemoteDirExpr(settings.releaseBaseDir, "~/paseo-factory-releases", slug);
    const composeFile = releaseCfg?.composeFile ?? plan.config.preview?.composeFile ?? "docker-compose.yml";
    const service = releaseCfg?.service ?? plan.config.preview?.service ?? "web";
    const port = releaseCfg?.port ?? plan.config.preview?.port ?? 3000;
    assertSafeComposeRef(composeFile, service);

    await this.execImpl("ssh", sshArgs(target, `mkdir -p ${remoteDirExpr} && tar -xzf - -C ${remoteDirExpr}`), {
      timeout: 60_000,
      input: bundle.archiveBytes,
    });

    const overrideYaml = buildReleaseComposeOverride({
      slug,
      service,
      port,
      hostPort: releaseCfg?.hostPort,
      domain: releaseCfg?.domain,
    });
    await this.execImpl("ssh", sshArgs(target, `cat > ${remoteDirExpr}/compose.paseo.release.override.yml`), {
      timeout: 15_000,
      input: Buffer.from(overrideYaml, "utf8"),
    });

    const project = `paseo-demo-${slug}`;
    await this.execImpl(
      "ssh",
      sshArgs(
        target,
        `cd ${remoteDirExpr} && DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1 docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.release.override.yml up -d --build --remove-orphans`,
      ),
      { timeout: 180_000 },
    );

    if (releaseCfg?.webhookUrl?.trim()) {
      const response = await fetchImpl(releaseCfg.webhookUrl.trim(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha: targetSha, runId: run.id }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Deploy webhook HTTP ${response.status}`);
    }

    let url = releaseCfg?.url?.trim() || null;
    const domain = releaseCfg?.domain?.trim().replace(/^\.+|\.+$/g, "") ?? "";
    if (!url && domain) {
      url = `http://${domain}`;
    }
    if (!url) {
      const portRes = await this.execImpl(
        "ssh",
        sshArgs(
          target,
          `cd ${remoteDirExpr} && docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.release.override.yml port '${service}' '${port}'`,
        ),
        { timeout: 15_000 },
      ).catch(() => null);
      const mapped = portRes ? parseMappedPort(portRes.stdout) : null;
      const browserHost = mapped ? await this.resolveBrowserHost(target) : null;
      url = mapped && browserHost ? `http://${browserHost}:${mapped}` : null;
    }

    const shortSha = targetSha ? targetSha.slice(0, 7) : null;
    return FactoryReleaseStatusSchema.parse({
      kind: releaseCfg?.kind ?? "demo-url",
      url,
      status: "live",
      deployedSha: targetSha,
      targetSha,
      versionLabel: shortSha,
      durationMs: Math.max(0, Date.now() - started),
      checkedAt: this.now(),
      lastError: null,
    });
  }

  async promote(
    settings: FactorySettings,
    run: Pick<FactoryRun, "id">,
    targetSha: string | null,
    plan: ResolvedPreviewPlan,
    fetchImpl: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>,
  ): Promise<FactoryReleaseStatus> {
    const started = Date.now();
    const releaseCfg = plan.config.release;
    const target = parseRemoteDockerTarget(settings.remoteDockerHost);
    const slug = sanitizeSlug(run.id);
    const remoteDir = this.remoteRunDir(settings, slug);
    const shortSha = targetSha ? targetSha.slice(0, 12) : "latest";
    if (releaseCfg?.promoteImage && releaseCfg.registryHost && releaseCfg.imageName) {
      const registry = releaseCfg.registryHost.replace(/^https?:\/\/|\/+$/g, "");
      const imageBase = releaseCfg.imageName.replace(/^\/+|\/+$/g, "");
      const tagged = `${registry}/${imageBase}:${shortSha}`;
      const latestTag = `${registry}/${imageBase}:latest`;
      await this.execImpl("ssh", sshArgs(target,
        `cd '${remoteDir}' && DOCKER_BUILDKIT=1 docker build -t '${tagged}' -t '${latestTag}' . && docker push '${tagged}' && docker push '${latestTag}'`), {
        timeout: 180_000,
      });
    }
    if (releaseCfg?.webhookUrl?.trim()) {
      const response = await fetchImpl(releaseCfg.webhookUrl.trim(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha: targetSha, runId: run.id }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Deploy webhook HTTP ${response.status}`);
    }
    return FactoryReleaseStatusSchema.parse({
      kind: releaseCfg?.kind ?? "demo-url",
      url: releaseCfg?.url ?? null,
      status: "live",
      deployedSha: targetSha,
      targetSha,
      versionLabel: shortSha,
      durationMs: Math.max(0, Date.now() - started),
      checkedAt: this.now(),
      lastError: null,
    });
  }
}
