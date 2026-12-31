import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  FactoryPreviewEnvSchema,
  FactoryTestReportSchema,
  type FactoryPreview,
  type FactoryRun,
  type FactoryPreviewEnv,
  type FactoryTestReport,
} from "../../shared/factory";
import type { ResolvedPreviewPlan } from "./preview-config";

const REPORT_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
};

type ManagedLocalProcess = {
  runId: string;
  cwd: string;
  command: string;
  envSignature: string;
  port: number;
  previewUrl: string;
  child: ChildProcess;
  logs: string[];
  startedAt: string;
  exited: boolean;
};

export type LocalReportServerInstance = Pick<Server, "once" | "listen" | "unref" | "address" | "close">;

export type LocalReportServerDeps = {
  createServer?: (handler: RequestListener) => LocalReportServerInstance;
};

export type LocalPreviewDeps = {
  now?: () => string;
  reportsRoot?: string;
  fetch?: (input: string, init?: { method?: string; signal?: AbortSignal }) => Promise<{ status: number }>;
  createReportServer?: LocalReportServerDeps["createServer"];
};

export function sanitizeSlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return cleaned || "run";
}

export function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(error => {
        if (error) rejectPort(error);
        else resolvePort(port);
      });
    });
  });
}

export function parseStructuredTestOutput(
  rawOutput: string,
  exitCode: number,
  tier: FactoryTestReport["tier"],
  durationMs: number,
  nowIso: string,
  reportUrl: string | null = null,
  videoUrl: string | null = null,
): FactoryTestReport {
  const text = rawOutput || "";
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let consoleErrors = 0;
  let http5xxCount = 0;

  const pwPass = text.match(/(\d+)\s+passed/i);
  const pwFail = text.match(/(\d+)\s+failed/i);
  const pwSkip = text.match(/(\d+)\s+skipped/i);
  const nodePass = text.match(/pass\s+(\d+)/i);
  const nodeFail = text.match(/fail\s+(\d+)/i);
  const nodeSkip = text.match(/skipped\s+(\d+)/i);

  if (pwPass || pwFail) {
    passed = pwPass ? Number(pwPass[1]) : 0;
    failed = pwFail ? Number(pwFail[1]) : 0;
    skipped = pwSkip ? Number(pwSkip[1]) : 0;
  } else if (nodePass || nodeFail) {
    passed = nodePass ? Number(nodePass[1]) : 0;
    failed = nodeFail ? Number(nodeFail[1]) : 0;
    skipped = nodeSkip ? Number(nodeSkip[1]) : 0;
  } else {
    passed = exitCode === 0 ? 1 : 0;
    failed = exitCode === 0 ? 0 : 1;
  }

  for (const line of lines) {
    if (/console\.error|uncaught\s+error|pageerror/i.test(line)) consoleErrors += 1;
    if (/\b50[0-9]\b|status\s+5\d\d/i.test(line)) http5xxCount += 1;
  }

  const failedCases = lines
    .filter(line => /(?:✖|✗|FAIL\b|AssertionError|Error:)/i.test(line))
    .slice(0, 10)
    .map(line => line.slice(0, 200));

  const status = exitCode === 0 && failed === 0 ? "passed" : "failed";
  const summary = lines.slice(-3).join(" | ").slice(0, 400) || (status === "passed" ? "验证通过" : "验证失败");
  return FactoryTestReportSchema.parse({
    status,
    tier,
    passed,
    failed,
    skipped,
    durationMs: Math.max(0, Math.round(durationMs)),
    summary,
    failedCases,
    consoleErrors,
    http5xxCount,
    reportUrl,
    videoUrl,
    updatedAt: nowIso,
  });
}

function killProcessTree(child: ChildProcess) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
}

function closeHttpServer(server: LocalReportServerInstance): Promise<void> {
  return new Promise<void>(resolveClose => {
    try {
      server.close(() => resolveClose());
    } catch {
      resolveClose();
    }
  });
}

export class LocalReportServer {
  private readonly root: string;
  private readonly createServerImpl: (handler: RequestListener) => LocalReportServerInstance;
  private server: LocalReportServerInstance | null = null;
  private port: number | null = null;
  private starting: Promise<string | null> | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;

  constructor(
    root = join(tmpdir(), "paseo-plus-factory-reports"),
    deps: LocalReportServerDeps = {},
  ) {
    this.root = resolve(root);
    this.createServerImpl = deps.createServer ?? (handler => createServer(handler));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async ensureStarted(): Promise<string | null> {
    if (this.closed) return null;
    if (this.port !== null) return `http://127.0.0.1:${this.port}`;
    if (this.starting) return this.starting;

    const startPromise = (async (): Promise<string | null> => {
      await mkdir(this.root, { recursive: true });
      if (this.closed) return null;

      const server = this.createServerImpl(async (req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405).end();
          return;
        }
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (!url.pathname.startsWith("/reports/")) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        try {
          const match = /^\/reports\/([a-z0-9-]+)\/([a-zA-Z0-9_-]+\.(?:txt|json))$/.exec(url.pathname);
          if (!match) throw new Error("无效报告路径");
          const target = join(this.root, match[1], match[2]);
          if (await realpath(target) !== join(await realpath(this.root), match[1], match[2])) throw new Error("报告路径异常");
          const data = await readFile(target);
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Cache-Control", "no-store");
          res.statusCode = 200;
          res.setHeader("content-type", REPORT_CONTENT_TYPES[extname(target)] ?? "application/octet-stream");
          res.end(data);
        } catch {
          res.statusCode = 404;
          res.end("report not found");
        }
      });

      if (this.closed) return null;

      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          server.once("error", rejectListen);
          server.listen(0, "127.0.0.1", () => resolveListen());
        });
      } catch (error) {
        if (this.closed) {
          await closeHttpServer(server);
          return null;
        }
        throw error;
      }

      if (this.closed) {
        await closeHttpServer(server);
        return null;
      }

      server.unref();
      const address = server.address() as AddressInfo | string | null;
      const port = typeof address === "object" && address ? address.port : null;
      if (port === null) {
        await closeHttpServer(server);
        throw new Error("本地报告服务未获取到有效监听端口");
      }

      if (this.closed) {
        await closeHttpServer(server);
        return null;
      }

      this.server = server;
      this.port = port;
      return `http://127.0.0.1:${this.port}`;
    })();

    this.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.starting === startPromise) {
        this.starting = null;
      }
    }
  }

  async writeEvidenceIndex(run: FactoryRun): Promise<string | null> {
    const base = await this.ensureStarted();
    if (!base) return null;
    const summarizePreview = (preview: FactoryPreview | null | undefined) =>
      preview
        ? {
            status: preview.status,
            source: preview.source,
            url: preview.url,
            note: preview.note,
            updatedAt: preview.updatedAt,
          }
        : null;
    const checks = run.checkRuns.map(({ id, repoId, command, exitCode, summary, logUrl }) => ({
      id, repoId, command, exitCode, summary,
      report: logUrl && /^chk_[a-f0-9-]+$/.test(id)
        ? base + "/reports/" + sanitizeSlug(run.id) + "/" + id + ".txt" : null,
    }));
    const repoPreviews = run.repos
      .filter((repo) => Boolean(repo.preview))
      .map((repo) => ({
        projectId: repo.projectId,
        alias: repo.alias,
        projectName: repo.projectName,
        ...summarizePreview(repo.preview)!,
      }));
    return this.writeTextReport(
      run.id,
      "evidence-" + run.revision + "-" + randomUUID() + ".json",
      JSON.stringify({
        runId: run.id,
        revision: run.revision,
        checks,
        preview: summarizePreview(run.preview),
        ...(repoPreviews.length > 0 ? { repoPreviews } : {}),
        builderClaims: run.build?.proofs ?? [],
        gaps: run.review?.unverified ?? [],
      }),
    );
  }

  async writeTextReport(runId: string, filename: string, content: string): Promise<string | null> {
    if (this.closed) return null;
    const base = await this.ensureStarted();
    if (!base || this.closed) return null;
    if (!/^[a-zA-Z0-9_-]+\.(?:txt|json)$/.test(filename)) throw new Error("无效报告文件名");
    const slug = sanitizeSlug(runId);
    const dir = join(this.root, slug);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await realpath(dir) !== join(await realpath(this.root), slug)) throw new Error("报告目录异常");
    if (this.closed) return null;
    const output = filename.startsWith("verify-") ? randomUUID() + "-" + filename : filename;
    await writeFile(join(dir, output), content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (this.closed) return null;
    return `${base}/reports/${slug}/${encodeURIComponent(output)}`;
  }

  async removeRunReports(runId: string): Promise<void> {
    const dir = join(this.root, sanitizeSlug(runId));
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.closing) return this.closing;

    const closePromise = (async () => {
      const pendingStart = this.starting;
      if (pendingStart) {
        await pendingStart.catch(() => undefined);
      }

      const current = this.server;
      this.server = null;
      this.port = null;
      this.starting = null;

      if (current) {
        await closeHttpServer(current);
      }
    })();

    this.closing = closePromise;
    await closePromise;
  }
}

export class LocalPreviewRuntime {
  private readonly processes = new Map<string, ManagedLocalProcess>();
  private readonly now: () => string;
  private readonly fetchImpl: (input: string, init?: { method?: string; signal?: AbortSignal }) => Promise<{ status: number }>;
  readonly reports: LocalReportServer;

  constructor(deps: LocalPreviewDeps = {}) {
    this.now = deps.now ?? (() => new Date().toISOString());
    this.fetchImpl = deps.fetch ?? (globalThis.fetch as unknown as (input: string, init?: { method?: string; signal?: AbortSignal }) => Promise<{ status: number }>);
    this.reports = new LocalReportServer(deps.reportsRoot, {
      createServer: deps.createReportServer,
    });
  }

  private async waitUntilReady(
    url: string,
    timeoutSec: number,
    entry: ManagedLocalProcess,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(2, timeoutSec) * 1000;
    while (Date.now() < deadline) {
      if (entry.exited) return false;
      try {
        const response = await this.fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(1500) });
        if (response.status >= 200 && response.status < 500) return true;
      } catch {}
      await new Promise(resolveWait => setTimeout(resolveWait, 250));
    }
    return false;
  }

  async syncLocalPreview(
    runId: string,
    cwd: string,
    plan: ResolvedPreviewPlan,
    extraEnv?: Readonly<Record<string, string>>,
  ): Promise<FactoryPreviewEnv> {
    const started = Date.now();
    const devCommand = plan.config.preview?.devCommand?.trim();
    if (!devCommand) {
      throw new Error("当前项目未检测到可用的本地预览启动命令，可在 .paseo-factory.json 配置 preview.devCommand");
    }
    const cleanExtraEnv: Record<string, string> = {};
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string") {
          cleanExtraEnv[k] = v;
        }
      }
    }
    const envSignature = JSON.stringify(
      Object.entries(cleanExtraEnv).sort((a, b) => a[0].localeCompare(b[0])),
    );
    const existing = this.processes.get(runId);
    if (
      existing &&
      !existing.exited &&
      existing.cwd === cwd &&
      existing.command === devCommand &&
      existing.envSignature === envSignature
    ) {
      const healthPath = plan.config.preview?.healthPath || "/";
      const checkUrl = `${existing.previewUrl}${healthPath.startsWith("/") ? healthPath : "/" + healthPath}`;
      const healthy = await this.waitUntilReady(checkUrl, 5, existing);
      if (healthy) {
        return FactoryPreviewEnvSchema.parse({
          target: "local",
          kind: "url",
          status: "ready",
          leaseId: runId,
          previewUrl: existing.previewUrl,
          hotReload: true,
          durationMs: Math.max(0, Date.now() - started),
          syncedAt: this.now(),
          lastError: null,
        });
      }
      await this.stopPreviewAndWait(runId);
    } else if (existing) {
      await this.stopPreviewAndWait(runId);
    }

    const port = await allocateEphemeralPort();
    const previewUrl = `http://127.0.0.1:${port}`;
    const child = spawn("/bin/sh", ["-lc", devCommand], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...cleanExtraEnv,
        PORT: String(port),
        HOST: "127.0.0.1",
        BROWSER: "none",
      },
    });
    const entry: ManagedLocalProcess = {
      runId,
      cwd,
      command: devCommand,
      envSignature,
      port,
      previewUrl,
      child,
      logs: [],
      startedAt: this.now(),
      exited: false,
    };
    const pushLog = (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      entry.logs.push(text);
      if (entry.logs.length > 80) entry.logs.splice(0, entry.logs.length - 80);
    };
    child.stdout?.on("data", pushLog);
    child.stderr?.on("data", pushLog);
    child.once("exit", () => {
      entry.exited = true;
      if (this.processes.get(runId) === entry) this.processes.delete(runId);
    });
    this.processes.set(runId, entry);

    const healthPath = plan.config.preview?.healthPath || "/";
    const checkUrl = `${previewUrl}${healthPath.startsWith("/") ? healthPath : "/" + healthPath}`;
    const ready = await this.waitUntilReady(checkUrl, plan.config.preview?.readyTimeoutSec ?? 30, entry);
    if (!ready) {
      const tail = entry.logs.slice(-5).join(" | ").slice(0, 260);
      this.stopPreview(runId);
      throw new Error(tail ? `本机预览启动失败：${tail}` : "本机预览启动超时，未监听预期端口");
    }

    return FactoryPreviewEnvSchema.parse({
      target: "local",
      kind: "url",
      status: "ready",
      leaseId: runId,
      previewUrl,
      hotReload: true,
      durationMs: Math.max(0, Date.now() - started),
      syncedAt: this.now(),
      lastError: null,
    });
  }

  getLogsTail(runId: string): string {
    return this.processes.get(runId)?.logs.slice(-30).join("\n").slice(-2000) ?? "";
  }

  stopPreview(runId: string): boolean {
    const entry = this.processes.get(runId);
    if (!entry) return false;
    this.processes.delete(runId);
    entry.exited = true;
    killProcessTree(entry.child);
    return true;
  }

  async stopPreviewAndWait(runId: string): Promise<boolean> {
    const entry = this.processes.get(runId);
    if (!entry) return false;
    const waitExit = entry.exited || entry.child.exitCode !== null || entry.child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolveExit, rejectExit) => {
        const exited = () => {
          clearTimeout(timer);
          resolveExit();
        };
        const timer = setTimeout(() => {
          entry.child.removeListener("exit", exited);
          rejectExit(new Error("未确认本地 Preview 进程退出"));
        }, 1500);
        entry.child.once("exit", exited);
      });
    killProcessTree(entry.child);
    await waitExit;
    if (this.processes.get(runId) === entry) this.processes.delete(runId);
    return true;
  }

  async close(): Promise<void> {
    for (const runId of [...this.processes.keys()]) {
      this.stopPreview(runId);
    }
    await this.reports.close();
  }
}
