import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  FactoryPreviewEnvSchema,
  FactoryReleaseStatusSchema,
  type FactoryPreviewEnv,
  type FactoryReleaseStatus,
  type FactoryRemoteSettings,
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
  "compose.yaml",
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

export type RemoteDockerRunRef = {
  id: string;
  cwd?: string;
  projectName?: string;
  previewEnv: FactoryPreviewEnv | null;
  previewMarker?: string;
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

export type DnsLookupFn = (hostname: string) => Promise<readonly string[]>;

export async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map(entry => entry.address);
}

const SAFE_DOCKER_NETWORK_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_DOMAIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

export function normalizeDockerNetworkName(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  if (!SAFE_DOCKER_NETWORK_RE.test(trimmed)) {
    throw new Error("Docker 外部网络名称包含非法字符（仅允许字母、数字、下划线、点或连字符，且以字母或数字开头）");
  }
  return trimmed;
}

export function clampReadyTimeoutSec(timeoutSec: number): number {
  if (!Number.isFinite(timeoutSec)) return 45;
  return Math.max(5, Math.min(timeoutSec, 180));
}

export function isFakeIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  const parts = normalized.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  if (nums.some(num => num < 0 || num > 255)) return false;
  return nums[0] === 198 && (nums[1] === 18 || nums[1] === 19);
}

export async function probeWildcardDomain(options: {
  domain: string;
  expectedHost?: string | null;
  lookup?: DnsLookupFn;
  probeLabel?: string;
}): Promise<{
  probeHost: string | null;
  resolvedIps: string[];
  warnings: string[];
  summary: string | null;
}> {
  const cleanDomain = options.domain.trim().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
  if (!cleanDomain) {
    return { probeHost: null, resolvedIps: [], warnings: [], summary: null };
  }
  if (!SAFE_DOMAIN_RE.test(cleanDomain) || cleanDomain.includes("..")) {
    return {
      probeHost: null,
      resolvedIps: [],
      warnings: [`预览域名格式无效（${cleanDomain}），请填写合法域名（例如 preview.example.local）`],
      summary: null,
    };
  }
  const label = options.probeLabel ?? `paseo-probe-${randomBytes(4).toString("hex")}`;
  const probeHost = `${label}.${cleanDomain}`;
  const lookupImpl = options.lookup ?? defaultDnsLookup;
  let ips: string[];
  try {
    const rawIps = await lookupImpl(probeHost);
    ips = [...new Set(rawIps.map(item => item.trim()).filter(Boolean))];
  } catch {
    return {
      probeHost,
      resolvedIps: [],
      warnings: [
        `泛域名解析失败（${probeHost} 无法解析），请检查 *.${cleanDomain} DNS 泛解析或路由器 DNS Rebind 保护设置`,
      ],
      summary: null,
    };
  }
  if (ips.length === 0) {
    return {
      probeHost,
      resolvedIps: [],
      warnings: [
        `泛域名解析返回空记录（${probeHost}），请检查 *.${cleanDomain} DNS 泛解析配置`,
      ],
      summary: null,
    };
  }
  const warnings: string[] = [];
  const fakeIps = ips.filter(isFakeIpAddress);
  if (fakeIps.length > 0) {
    warnings.push(
      `泛域名 ${probeHost} 落入代理 Fake-IP 网段（${fakeIps.join(", ")}，198.18.0.0/15），请将 *.${cleanDomain} 加入代理直连/fake-ip-filter 白名单`,
    );
  }
  const expectedIp = options.expectedHost?.trim() ?? "";
  if (fakeIps.length === 0 && expectedIp && isIP(expectedIp) !== 0 && !ips.includes(expectedIp)) {
    warnings.push(
      `泛域名 ${probeHost} 解析为 ${ips.join(", ")}，与目标主机 IP（${expectedIp}）不匹配，请检查 *.${cleanDomain} 泛解析指向`,
    );
  }
  return {
    probeHost,
    resolvedIps: ips,
    warnings,
    summary: warnings.length === 0 ? `DNS *.${cleanDomain} → ${ips[0]}` : null,
  };
}

const SAFE_OVERRIDE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_NETWORK_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

function sanitizeExtraEnv(extraEnv?: Readonly<Record<string, string>>): [string, string][] {
  if (!extraEnv) return [];
  const entries: [string, string][] = [];
  for (const [rawKey, rawValue] of Object.entries(extraEnv)) {
    const key = rawKey.trim();
    if (!SAFE_OVERRIDE_ENV_KEY_RE.test(key)) continue;
    if (typeof rawValue !== "string" || /[\0\r\n]/.test(rawValue)) continue;
    entries.push([key, rawValue]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return entries;
}

export function buildRemoteComposeOverride(options: {
  slug: string;
  service: string;
  port: number;
  mode: "hot" | "compose" | "local-app";
  remoteRunDir: string;
  devCommand?: string;
  previewDomain?: string;
  networkName?: string;
  networkAlias?: string;
  extraEnv?: Readonly<Record<string, string>>;
}): string {
  const network = normalizeDockerNetworkName(options.networkName);
  const rawAlias = options.networkAlias?.trim() ?? "";
  const networkAlias = rawAlias && SAFE_NETWORK_ALIAS_RE.test(rawAlias) ? rawAlias : "";
  const envEntries = sanitizeExtraEnv(options.extraEnv);
  const lines = [
    "services:",
    `  ${options.service}:`,
  ];
  const domain = options.previewDomain?.trim().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "") ?? "";
  if (domain) {
    const router = `paseo-${options.slug}`;
    const host = `${options.slug}.${domain}`;
    lines.push("    ports: !reset []");
    lines.push("    labels:");
    lines.push('      - "traefik.enable=true"');
    lines.push(`      - "traefik.http.routers.${router}.rule=Host(\`${host}\`)"`);
    lines.push(`      - "traefik.http.services.${router}.loadbalancer.server.port=${options.port}"`);
    if (network) {
      lines.push(`      - "traefik.docker.network=${network}"`);
    }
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
  if (envEntries.length > 0) {
    lines.push("    environment:");
    for (const [key, value] of envEntries) {
      lines.push(`      ${key}: ${JSON.stringify(value)}`);
    }
  }
  if (network) {
    lines.push("    networks:");
    if (network !== "default") {
      lines.push("      default: {}");
    }
    if (networkAlias) {
      lines.push(`      ${network}:`);
      lines.push("        aliases:");
      lines.push(`          - ${networkAlias}`);
    } else {
      lines.push(`      ${network}: {}`);
    }
    lines.push("networks:");
    lines.push(`  ${network}:`);
    lines.push("    external: true");
  }
  return lines.join("\n") + "\n";
}

export function buildReleaseComposeOverride(options: {
  slug: string;
  service: string;
  port: number;
  hostPort?: number;
  domain?: string;
  networkName?: string;
}): string {
  const network = normalizeDockerNetworkName(options.networkName);
  const lines = [
    "services:",
    `  ${options.service}:`,
  ];
  const domain = options.domain?.trim().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "") ?? "";
  if (domain) {
    const router = `paseo-demo-${options.slug}`;
    lines.push("    ports: !reset []");
    lines.push("    labels:");
    lines.push('      - "traefik.enable=true"');
    lines.push(`      - "traefik.http.routers.${router}.rule=Host(\`${domain}\`)"`);
    lines.push(`      - "traefik.http.services.${router}.loadbalancer.server.port=${options.port}"`);
    if (network) {
      lines.push(`      - "traefik.docker.network=${network}"`);
    }
    lines.push(`      - "paseo.factory.release=${options.slug}"`);
  } else {
    if (options.hostPort) {
      lines.push("    ports: !override");
      lines.push(`      - "${options.hostPort}:${options.port}"`);
    }
    lines.push("    labels:");
    lines.push(`      - "paseo.factory.release=${options.slug}"`);
  }
  if (network) {
    lines.push("    networks:");
    if (network !== "default") {
      lines.push("      default: {}");
    }
    lines.push(`      ${network}: {}`);
    lines.push("networks:");
    lines.push(`  ${network}:`);
    lines.push("    external: true");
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
  if (composeFile.startsWith("/") || composeFile.includes("..") || !/^[a-zA-Z0-9._-][a-zA-Z0-9._/-]*$/.test(composeFile)) {
    throw new Error("Compose 文件路径必须为租约目录内的相对路径且不包含非法字符");
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(service)) {
    throw new Error("Compose 服务名包含非法字符");
  }
}

function assertSafeImageRef(registry: string, imageBase: string, tag: string): void {
  if (!/^[a-zA-Z0-9._-]+(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9._-]+)*$/.test(registry)) {
    throw new Error("镜像仓库地址包含非法字符");
  }
  if (!/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/.test(imageBase)) {
    throw new Error("镜像名称包含非法字符");
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(tag)) {
    throw new Error("镜像标签包含非法字符");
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

function parseMappedPort(output: string): number | null {
  const match = /:(\d+)\s*$/.exec(output.trim().split(/\r?\n/)[0] ?? "");
  return match ? Number(match[1]) : null;
}

export function parseSshConfigHostname(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^hostname\s+(\S+)$/i.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

type RemoteFetchFn = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class RemoteLeaseError extends Error {
  readonly lease: FactoryPreviewEnv;

  constructor(message: string, lease: FactoryPreviewEnv) {
    super(message);
    this.name = "RemoteLeaseError";
    this.lease = lease;
  }
}

export function isReachablePreviewStatus(status: number): boolean {
  return (status >= 200 && status < 400) || status === 401 || status === 403;
}

export class RemoteDockerRuntime {
  private readonly execImpl: RemoteExecFn;
  private readonly fetchImpl?: RemoteFetchFn;
  private readonly lookupImpl: DnsLookupFn;
  private readonly now: () => string;
  private readonly nowMs: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly depHashes = new Map<string, string>();
  private readonly syncedFiles = new Map<string, string[]>();
  private readonly readyLeases = new Set<string>();

  constructor(deps: {
    execFile?: RemoteExecFn;
    fetch?: RemoteFetchFn;
    lookup?: DnsLookupFn;
    now?: () => string;
    nowMs?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollIntervalMs?: number;
  } = {}) {
    this.execImpl = deps.execFile ?? defaultRemoteExec;
    this.fetchImpl = deps.fetch;
    this.lookupImpl = deps.lookup ?? defaultDnsLookup;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.sleep = deps.sleep ?? (ms => new Promise(resolveWait => setTimeout(resolveWait, ms)));
    this.pollIntervalMs = deps.pollIntervalMs ?? 300;
  }

  private async waitUntilReachable(url: string, timeoutSec: number): Promise<boolean> {
    if (!this.fetchImpl) return true;
    const deadline = this.nowMs() + clampReadyTimeoutSec(timeoutSec) * 1000;
    while (this.nowMs() < deadline) {
      try {
        const res = await this.fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(2000) });
        if (isReachablePreviewStatus(res.status)) return true;
      } catch {}
      await this.sleep(this.pollIntervalMs);
    }
    return false;
  }

  private async resolveBrowserHost(target: RemoteDockerTarget): Promise<string> {
    try {
      const res = await this.execImpl("ssh", ["-G", target.sshDestination], { timeout: 5_000 });
      return parseSshConfigHostname(res.stdout) ?? target.hostname;
    } catch {
      return target.hostname;
    }
  }

  async probe(
    remoteDockerHost: string,
    options: { previewDomain?: string; networkName?: string } = {},
  ): Promise<{ ok: boolean; summary: string; details: string[]; warnings: string[] }> {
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
      const details = [
        `传输方式：原生 SSH 直连（${target.sshUri}）`,
        `解析预览主机：${browserHost}`,
        `Docker Server: ${engineVer}`,
        `Docker Compose: ${composeVer}`,
      ];
      const warnings: string[] = [];

      if (options.networkName?.trim()) {
        try {
          const network = normalizeDockerNetworkName(options.networkName);
          try {
            await this.execImpl(
              "ssh",
              sshArgs(target, `docker network inspect '${network}' >/dev/null 2>&1`),
              { timeout: 10_000 },
            );
            details.push(`Docker 外部网络：${network}（已存在）`);
          } catch {
            const msg = `远端 Docker 外部网络 "${network}" 不存在，请在宿主机执行：docker network create ${network}`;
            warnings.push(msg);
            details.push(`告警：${msg}`);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          warnings.push(msg);
          details.push(`告警：${msg}`);
        }
      }

      if (options.previewDomain?.trim()) {
        const dnsProbe = await probeWildcardDomain({
          domain: options.previewDomain,
          expectedHost: browserHost,
          lookup: this.lookupImpl,
        });
        if (dnsProbe.summary) {
          details.push(dnsProbe.summary);
        }
        for (const warning of dnsProbe.warnings) {
          warnings.push(warning);
          details.push(`告警：${warning}`);
        }
      }

      const suffix = warnings.length > 0 ? `（发现 ${warnings.length} 项告警）` : "";
      return {
        ok: true,
        summary: `已通过 SSH 连通 ${target.hostname}（Docker ${engineVer} · Compose ${composeVer}）${suffix}`,
        details,
        warnings,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        summary: "远端 Docker 连接失败：" + message.slice(0, 140),
        details: [message],
        warnings: [],
      };
    }
  }

  private remoteBasePath(rawBase: string): string {
    const base = (rawBase.trim() || "/var/tmp/paseo-factory-runs").replace(/\/+$/, "");
    if (base.includes("..") || !/^\/[a-zA-Z0-9._/-]+$/.test(base)) {
      throw new Error("远端目录路径仅支持标准绝对路径字符");
    }
    return base;
  }

  private remoteRunDir(rawBase: string, slug: string): string {
    return `${this.remoteBasePath(rawBase)}/${slug}`;
  }

  async sync(
    settings: FactoryRemoteSettings,
    run: RemoteDockerRunRef & { cwd: string },
    plan: ResolvedPreviewPlan,
    bundle: {
      files: readonly string[];
      archiveBytes: Buffer;
      extraEnv?: Readonly<Record<string, string>>;
      networkAlias?: string;
    },
  ): Promise<FactoryPreviewEnv> {
    const started = Date.now();
    const target = parseRemoteDockerTarget(settings.remoteDockerHost);
    const slug = sanitizeSlug(run.previewEnv?.leaseId ?? run.id);
    const baseDir = this.remoteBasePath(settings.remoteBaseDir);
    const remoteDir = `${baseDir}/${slug}`;
    const composeFile = plan.config.preview?.composeFile ?? "docker-compose.yml";
    const service = plan.config.preview?.service ?? "web";
    const port = plan.config.preview?.port ?? 3000;
    const mode = plan.config.preview?.mode ?? "hot";
    assertSafeComposeRef(composeFile, service);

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

    const overrideYaml = buildRemoteComposeOverride({
      slug,
      service,
      port,
      mode,
      remoteRunDir: remoteDir,
      devCommand: plan.config.preview?.devCommand,
      previewDomain: settings.remotePreviewDomain,
      networkName: settings.remoteNetworkName,
      networkAlias: bundle.networkAlias,
      extraEnv: bundle.extraEnv,
    });

    await this.execImpl("ssh", sshArgs(target, `cat > '${remoteDir}/compose.paseo.override.yml'`), {
      timeout: 15_000,
      input: Buffer.from(run.previewMarker ? `# factory-lease ${run.previewMarker}\n${overrideYaml}` : overrideYaml, "utf8"),
    });

    const baseDepHash = await computeDependencyHash(run.cwd, bundle.files);
    const envEntries = sanitizeExtraEnv(bundle.extraEnv);
    const depHash =
      envEntries.length > 0 || bundle.networkAlias
        ? createHash("sha256")
            .update(baseDepHash)
            .update("\0")
            .update(bundle.networkAlias ?? "")
            .update("\0")
            .update(JSON.stringify(envEntries))
            .digest("hex")
            .slice(0, 16)
        : baseDepHash;
    const prevHash = this.depHashes.get(slug);
    const sameHost = !run.previewEnv?.remoteHost || run.previewEnv.remoteHost === target.sshUri;
    const hadReady = sameHost && (this.readyLeases.has(slug) || run.previewEnv?.status === "ready") && prevHash !== undefined;
    const needsRebuild = !hadReady || mode === "compose" || prevHash !== depHash;

    const project = `paseo-${slug}`;
    const candidateLease = FactoryPreviewEnvSchema.parse({
      target: "remote-docker",
      kind: "url",
      status: "failed",
      leaseId: slug,
      previewUrl: null,
      hotReload: mode === "hot",
      remoteHost: target.sshUri,
      remoteBaseDir: baseDir,
      composeFile,
      durationMs: null,
      syncedAt: run.previewEnv?.syncedAt ?? null,
      expiresAt: new Date(Date.now() + settings.previewTtlMinutes * 60_000).toISOString(),
      lastError: null,
    });
    let previewUrl: string | null = null;
    try {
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

      const domain = settings.remotePreviewDomain.trim().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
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
        if (!mapped) {
          throw new Error(`远端容器服务 ${service} 未映射端口 ${port}，请检查 Compose 配置`);
        }
        const browserHost = await this.resolveBrowserHost(target);
        previewUrl = `http://${browserHost}:${mapped}`;
      }

      const healthPath = plan.config.preview?.healthPath || "/";
      const checkUrl = `${previewUrl}${healthPath.startsWith("/") ? healthPath : "/" + healthPath}`;
      const reachable = await this.waitUntilReachable(checkUrl, plan.config.preview?.readyTimeoutSec ?? 45);
      if (!reachable) {
        throw new Error(`远端预览地址不可达（${checkUrl}），请确认容器内服务监听 0.0.0.0:${port}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!hadReady) {
        try {
          await this.release(settings, { id: run.id, previewEnv: candidateLease, previewMarker: run.previewMarker });
        } catch (cleanupError) {
          const cleanupMsg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new RemoteLeaseError(
            `${message}（自动回收失败：${cleanupMsg}）`,
            FactoryPreviewEnvSchema.parse({
              ...candidateLease,
              lastError: `${message}；回收失败：${cleanupMsg}`.slice(0, 300),
            }),
          );
        }
      }
      throw error;
    }

    this.depHashes.set(slug, depHash);
    this.syncedFiles.set(slug, [...bundle.files]);
    this.readyLeases.add(slug);

    const expiresAt = new Date(Date.now() + settings.previewTtlMinutes * 60_000).toISOString();
    return FactoryPreviewEnvSchema.parse({
      target: "remote-docker",
      kind: "url",
      status: "ready",
      leaseId: slug,
      previewUrl,
      hotReload: mode === "hot",
      remoteHost: target.sshUri,
      remoteBaseDir: baseDir,
      composeFile,
      durationMs: Math.max(0, Date.now() - started),
      syncedAt: this.now(),
      expiresAt,
      lastError: null,
    });
  }

  async verify(
    settings: FactoryRemoteSettings,
    run: RemoteDockerRunRef,
    plan: ResolvedPreviewPlan,
    tier: FactoryTestReport["tier"],
    reports: LocalReportServer,
  ): Promise<FactoryTestReport> {
    const started = Date.now();
    const target = parseRemoteDockerTarget(run.previewEnv?.remoteHost || settings.remoteDockerHost);
    const slug = sanitizeSlug(run.previewEnv?.leaseId ?? run.id);
    const remoteDir = this.remoteRunDir(run.previewEnv?.remoteBaseDir || settings.remoteBaseDir, slug);
    const composeFile = run.previewEnv?.composeFile ?? plan.config.preview?.composeFile ?? "docker-compose.yml";
    const service = plan.config.preview?.service ?? "web";
    assertSafeComposeRef(composeFile, service);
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
        `cd '${remoteDir}' && docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.override.yml exec -T '${service}' /bin/sh -s`), {
        timeout: (plan.config.verify?.timeoutSec ?? 180) * 1000,
        input: Buffer.from(`${command}\n`, "utf8"),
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

  async getLogsTail(settings: FactoryRemoteSettings, run: RemoteDockerRunRef): Promise<string> {
    try {
      const target = parseRemoteDockerTarget(run.previewEnv?.remoteHost || settings.remoteDockerHost);
      const slug = sanitizeSlug(run.previewEnv?.leaseId ?? run.id);
      const res = await this.execImpl("ssh", sshArgs(target, `docker compose -p 'paseo-${slug}' logs --tail=80`), {
        timeout: 10_000,
      });
      return res.stdout.slice(-2000);
    } catch {
      return "";
    }
  }

  async release(settings: FactoryRemoteSettings, run: RemoteDockerRunRef): Promise<void> {
    const rawHost = run.previewEnv?.remoteHost || settings.remoteDockerHost;
    if (!rawHost.trim()) return;
    const target = parseRemoteDockerTarget(rawHost);
    const slug = sanitizeSlug(run.previewEnv?.leaseId ?? run.id);
    const remoteDir = this.remoteRunDir(run.previewEnv?.remoteBaseDir || settings.remoteBaseDir, slug);
    const project = `paseo-${slug}`;
    const composeFile = run.previewEnv?.composeFile;
    const downCommand = composeFile
      ? (() => {
        assertSafeComposeRef(composeFile, "web");
        return `docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.override.yml down -v --remove-orphans`;
      })()
      : `docker compose -p '${project}' down -v --remove-orphans`;
    if (run.previewMarker && !/^[0-9a-f-]{36}$/.test(run.previewMarker)) throw new Error("无效的预览标记");
    const cleanup = `cd '${remoteDir}' && ${downCommand} && cd / && rm -rf '${remoteDir}'`;
    const command = run.previewMarker
      ? [
          `if [ ! -e '${remoteDir}' ]; then`,
          `ids=$(docker ps -aq --filter 'label=com.docker.compose.project=${project}') || exit 1;`,
          `[ -z "$ids" ] && exit 0; echo 'Preview 目录缺失但容器仍存在，无法确认归属' >&2; exit 1; fi;`,
          `[ ! -L '${remoteDir}' ] && [ ! -L '${remoteDir}/compose.paseo.override.yml' ] &&`,
          `[ "$(head -n 1 '${remoteDir}/compose.paseo.override.yml')" = '# factory-lease ${run.previewMarker}' ] ||`,
          `{ echo 'Preview 租约标记缺失或不匹配，已跳过清理' >&2; exit 1; };`,
          cleanup,
        ].join(" ")
      : `if [ -d '${remoteDir}' ]; then ${cleanup}; else docker compose -p '${project}' down -v --remove-orphans; fi`;
    await this.execImpl("ssh", sshArgs(target, command), {
      timeout: 45_000,
    });
    this.depHashes.delete(slug);
    this.syncedFiles.delete(slug);
    this.readyLeases.delete(slug);
  }

  async deployRelease(
    settings: FactoryRemoteSettings,
    run: { id: string; cwd?: string; projectName?: string },
    targetSha: string | null,
    plan: ResolvedPreviewPlan,
    bundle: { files: readonly string[]; archiveBytes: Buffer },
    fetchImpl: RemoteFetchFn,
  ): Promise<FactoryReleaseStatus> {
    const started = Date.now();
    const releaseCfg = plan.config.release;
    const target = parseRemoteDockerTarget(settings.releaseDockerHost);
    const slug = sanitizeSlug(releaseCfg?.projectName || run.projectName || run.id);
    const rootDirExpr = resolveRemoteDirExpr(settings.releaseBaseDir, "~/paseo-factory-releases", slug);
    const composeFile = releaseCfg?.composeFile ?? plan.config.preview?.composeFile ?? "docker-compose.yml";
    const service = releaseCfg?.service ?? plan.config.preview?.service ?? "web";
    const port = releaseCfg?.port ?? plan.config.preview?.port ?? 3000;
    assertSafeComposeRef(composeFile, service);

    const releaseId = sanitizeSlug(`${targetSha ? targetSha.slice(0, 12) : "manual"}-${Date.now().toString(36)}`);
    const releaseDirExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/releases/${releaseId}"`
      : `${rootDirExpr.slice(0, -1)}/releases/${releaseId}'`;
    const sharedDirExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/shared"`
      : `${rootDirExpr.slice(0, -1)}/shared'`;
    const currentLinkExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/current"`
      : `${rootDirExpr.slice(0, -1)}/current'`;
    const releasesParentExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/releases"`
      : `${rootDirExpr.slice(0, -1)}/releases'`;

    await this.execImpl("ssh", sshArgs(target,
      `mkdir -p ${sharedDirExpr} ${releaseDirExpr} && tar -xzf - -C ${releaseDirExpr}`), {
      timeout: 60_000,
      input: bundle.archiveBytes,
    });

    const overrideYaml = buildReleaseComposeOverride({
      slug,
      service,
      port,
      hostPort: releaseCfg?.hostPort,
      domain: releaseCfg?.domain,
      networkName: settings.remoteNetworkName,
    });
    await this.execImpl("ssh", sshArgs(target, `cat > ${releaseDirExpr}/compose.paseo.release.override.yml`), {
      timeout: 15_000,
      input: Buffer.from(overrideYaml, "utf8"),
    });

    const project = `paseo-demo-${slug}`;
    await this.execImpl(
      "ssh",
      sshArgs(
        target,
        `if [ -f ${rootDirExpr}/.env ] && [ ! -f ${sharedDirExpr}/.env ]; then mv ${rootDirExpr}/.env ${sharedDirExpr}/.env; fi && if [ -f ${sharedDirExpr}/.env ]; then ln -sfn ${sharedDirExpr}/.env ${releaseDirExpr}/.env; fi && cd ${releaseDirExpr} && DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1 docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.release.override.yml up -d --build --remove-orphans`,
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
          `cd ${releaseDirExpr} && docker compose -p '${project}' -f '${composeFile}' -f compose.paseo.release.override.yml port '${service}' '${port}'`,
        ),
        { timeout: 15_000 },
      ).catch(() => null);
      const mapped = portRes ? parseMappedPort(portRes.stdout) : null;
      const browserHost = mapped ? await this.resolveBrowserHost(target) : null;
      url = mapped && browserHost ? `http://${browserHost}:${mapped}` : null;
    }

    let status: FactoryReleaseStatus["status"] = "live";
    let deployedSha = targetSha;
    if (releaseCfg?.healthUrl?.trim()) {
      const healthRes = await fetchImpl(releaseCfg.healthUrl.trim(), {
        method: "GET",
        signal: AbortSignal.timeout(10_000),
      });
      if (!healthRes.ok) throw new Error(`Release health check HTTP ${healthRes.status}`);
      const parsed = JSON.parse(await healthRes.text()) as unknown;
      const reportedSha = readNestedField(parsed, releaseCfg.shaField);
      deployedSha = reportedSha;
      const matched = Boolean(!targetSha || (reportedSha && (reportedSha === targetSha || targetSha.startsWith(reportedSha))));
      status = matched ? "live" : "promoting";
    }

    if (status === "live") {
      await this.activateReleaseDir(target, rootDirExpr, releaseId);
    }

    const shortSha = deployedSha ? deployedSha.slice(0, 7) : targetSha ? targetSha.slice(0, 7) : null;
    return FactoryReleaseStatusSchema.parse({
      kind: releaseCfg?.kind ?? "demo-url",
      url,
      status,
      deployedSha,
      targetSha,
      versionLabel: shortSha,
      pendingReleaseId: status === "promoting" ? releaseId : null,
      releaseHost: status === "promoting" ? target.sshUri : null,
      releaseBaseDir: status === "promoting" ? (settings.releaseBaseDir.trim() || "~/paseo-factory-releases") : null,
      releaseProjectSlug: status === "promoting" ? slug : null,
      healthUrl: releaseCfg?.healthUrl?.trim() || null,
      shaField: releaseCfg?.healthUrl?.trim() ? releaseCfg.shaField : null,
      durationMs: Math.max(0, Date.now() - started),
      checkedAt: this.now(),
      lastError: null,
    });
  }

  private async activateReleaseDir(
    target: RemoteDockerTarget,
    rootDirExpr: string,
    releaseId: string,
  ): Promise<void> {
    const safeId = sanitizeSlug(releaseId);
    const releaseDirExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/releases/${safeId}"`
      : `${rootDirExpr.slice(0, -1)}/releases/${safeId}'`;
    const currentLinkExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/current"`
      : `${rootDirExpr.slice(0, -1)}/current'`;
    const releasesParentExpr = rootDirExpr.startsWith('"')
      ? `${rootDirExpr.slice(0, -1)}/releases"`
      : `${rootDirExpr.slice(0, -1)}/releases'`;
    await this.execImpl(
      "ssh",
      sshArgs(
        target,
        `ln -sfn ${releaseDirExpr} ${currentLinkExpr} && active=$(readlink -f ${currentLinkExpr} 2>/dev/null || true) && keep=0 && for d in $(ls -1dt ${releasesParentExpr}/* 2>/dev/null); do real=$(readlink -f "$d" 2>/dev/null || printf '%s' "$d"); if [ "$real" = "$active" ]; then continue; fi; keep=$((keep + 1)); if [ "$keep" -gt 3 ]; then rm -rf "$d"; fi; done`,
      ),
      { timeout: 20_000 },
    );
  }

  async activatePendingRelease(release: FactoryReleaseStatus): Promise<void> {
    if (!release.pendingReleaseId || !release.releaseHost || !release.releaseProjectSlug) return;
    const target = parseRemoteDockerTarget(release.releaseHost);
    const slug = sanitizeSlug(release.releaseProjectSlug);
    const rootDirExpr = resolveRemoteDirExpr(release.releaseBaseDir || "~/paseo-factory-releases", "~/paseo-factory-releases", slug);
    await this.activateReleaseDir(target, rootDirExpr, release.pendingReleaseId);
  }

  async promote(
    settings: FactoryRemoteSettings,
    run: RemoteDockerRunRef,
    targetSha: string | null,
    plan: ResolvedPreviewPlan,
    fetchImpl: RemoteFetchFn,
    bundle?: { files: readonly string[]; archiveBytes: Buffer },
  ): Promise<FactoryReleaseStatus> {
    const started = Date.now();
    const releaseCfg = plan.config.release;
    const target = parseRemoteDockerTarget(run.previewEnv?.remoteHost || settings.remoteDockerHost);
    const shortSha = targetSha ? targetSha.slice(0, 12) : "latest";
    if (releaseCfg?.promoteImage && releaseCfg.registryHost && releaseCfg.imageName) {
      if (!bundle) {
        throw new Error("缺少已核实提交的构建快照，拒绝从工作区直接推送镜像");
      }
      const registry = releaseCfg.registryHost.replace(/^https?:\/\/|\/+$/g, "");
      const imageBase = releaseCfg.imageName.replace(/^\/+|\/+$/g, "");
      assertSafeImageRef(registry, imageBase, shortSha);
      const tagged = `${registry}/${imageBase}:${shortSha}`;
      const latestTag = `${registry}/${imageBase}:latest`;
      await this.execImpl("ssh", sshArgs(target,
        `tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT && tar -xzf - -C "$tmp" && cd "$tmp" && DOCKER_BUILDKIT=1 docker build -t '${tagged}' -t '${latestTag}' . && docker push '${tagged}' && docker push '${latestTag}'`), {
        timeout: 180_000,
        input: bundle.archiveBytes,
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
      status: releaseCfg?.healthUrl ? "promoting" : "live",
      deployedSha: releaseCfg?.healthUrl ? null : targetSha,
      targetSha,
      versionLabel: shortSha,
      durationMs: Math.max(0, Date.now() - started),
      checkedAt: this.now(),
      lastError: null,
    });
  }
}
