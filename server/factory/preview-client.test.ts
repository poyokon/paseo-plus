import type { PluginNotifications } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const { FactorySettingsSchema } = await import("../../shared/factory");
const { factoryOperations } = await import("./local-checks");
const { collectCommitBundle, collectWorkspaceBundle, FactoryPreviewClient, resolveContainedPath } = await import("./preview-client");
const { loadFactoryProjectConfig } = await import("./preview-config");
const { FactoryOrchestrator } = await import("./orchestrator");
const { buildReleaseComposeOverride, buildRemoteComposeOverride, defaultRemoteExec, parseRemoteDockerTarget, RemoteLeaseError } = await import("./remote-docker");
const { applyPreviewEnv, applyReleaseStatus, applyTestReport, createFactoryRun } = await import("./state-machine");
const { FactoryStore } = await import("./store");

const execFileAsync = promisify(execFile);

test.after(() => loader.deregister());

test("loadFactoryProjectConfig zero-config detects package.json, compose, Swift, and Python", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-preview-cfg-"));
  try {
    const emptyDir = join(root, "empty");
    const viteDir = join(root, "vite");
    const composeDir = join(root, "compose");
    const macDir = join(root, "mac");
    const pyDir = join(root, "py");
    await Promise.all([mkdir(emptyDir), mkdir(viteDir), mkdir(composeDir), mkdir(macDir), mkdir(pyDir)]);

    await writeFile(join(viteDir, "package.json"), JSON.stringify({
      scripts: { dev: "vite", test: "vitest run" },
    }));
    await writeFile(join(composeDir, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    await writeFile(join(macDir, "Package.swift"), "// swift-tools-version: 6.0\n");
    await writeFile(join(pyDir, "pyproject.toml"), "[project]\nname = 'demo'\n");

    assert.equal((await loadFactoryProjectConfig(emptyDir)).hasPreviewServer, false);

    const vitePlan = await loadFactoryProjectConfig(viteDir, "auto", "local");
    assert.equal(vitePlan.target, "local");
    assert.equal(vitePlan.hasPreviewServer, true);
    assert.ok(vitePlan.config.preview?.devCommand?.includes("--port $PORT"));
    assert.equal(vitePlan.config.verify?.fastCommand, "npm test");

    const composeRemote = await loadFactoryProjectConfig(composeDir, "auto", "remote-docker");
    assert.equal(composeRemote.target, "remote-docker");
    assert.equal(composeRemote.hasPreviewServer, true);

    const macPlan = await loadFactoryProjectConfig(macDir, "auto", "local");
    assert.equal(macPlan.target, "mac-local");
    assert.equal(macPlan.config.verify?.fastCommand, "swift test");

    const pyPlan = await loadFactoryProjectConfig(pyDir, "auto", "local");
    assert.equal(pyPlan.config.verify?.fastCommand, "pytest");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("built-in local engine launches zero-config preview, reuses warm process, serves report, and cleans up", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-local-e2e-"));
  const reportsRoot = join(root, "reports");
  const repo = join(root, "app");
  await mkdir(repo);
  await writeFile(join(repo, "server.mjs"), `
    import { createServer } from "node:http";
    const port = Number(process.env.PORT || 3000);
    createServer((_req, res) => {
      res.statusCode = 200;
      res.end("hello-from-local-preview");
    }).listen(port, "127.0.0.1");
  `);
  await writeFile(join(repo, "package.json"), JSON.stringify({
    name: "zero-config-web",
    scripts: {
      dev: "node server.mjs",
      test: "node -e \"console.log('6 passed, 0 failed')\"",
    },
  }));

  const client = new FactoryPreviewClient({ reportsRoot, now: () => "2026-12-16T14:35:00.000Z" });
  const settings = FactorySettingsSchema.parse({});
  const run = createFactoryRun({
    id: "local-run-1",
    workspaceId: "ws-1",
    workspaceName: "app",
    projectName: "app",
    cwd: repo,
    requirement: "local preview",
  }, "2026-12-16T14:30:00.000Z");

  try {
    const probe = await client.probeEnvironment("local");
    assert.equal(probe.ok, true);

    const first = await client.syncPreview(settings, run);
    assert.equal(first.status, "ready");
    assert.equal(first.target, "local");
    assert.ok(first.previewUrl?.startsWith("http://127.0.0.1:"));
    const liveResponse = await fetch(first.previewUrl!);
    assert.equal(liveResponse.status, 200);
    assert.equal(await liveResponse.text(), "hello-from-local-preview");

    const second = await client.syncPreview(settings, { ...run, previewEnv: first });
    assert.equal(second.previewUrl, first.previewUrl);

    const switchedPlan = {
      source: "config" as const,
      target: "local" as const,
      hasPreviewServer: true,
      hasComposeFile: false,
      config: {
        version: 1 as const,
        target: "local" as const,
        preview: { mode: "hot" as const, composeFile: "docker-compose.yml", service: "web", port: 3000, healthPath: "/", readyTimeoutSec: 15, devCommand: "node server.mjs --alt", syncExclude: [] },
      },
    };
    const replaced = await client.syncPreview(settings, { ...run, previewEnv: second }, switchedPlan);
    assert.notEqual(replaced.previewUrl, first.previewUrl);
    await assert.rejects(() => fetch(first.previewUrl!));

    const report = await client.runVerify(settings, { ...run, previewEnv: replaced }, "fast");
    assert.equal(report.status, "passed");
    assert.equal(report.passed, 6);
    assert.ok(report.reportUrl?.startsWith("http://127.0.0.1:"));
    const reportResp = await fetch(report.reportUrl!);
    assert.equal(reportResp.status, 200);
    assert.ok((await reportResp.text()).includes("6 passed"));

    const released = await client.releaseLease(settings, { ...run, previewEnv: replaced });
    assert.equal(released?.status, "released");
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("remote-docker driver uses pure native ssh with zero local docker CLI, streams tar sync, skips rebuild, and maps dynamic port", async () => {
  const piped = await defaultRemoteExec("cat", [], { input: Buffer.from("tar-stream-payload", "utf8"), timeout: 5_000 });
  assert.equal(piped.stdout, "tar-stream-payload");

  assert.equal(parseRemoteDockerTarget("dev@pve-a").sshUri, "ssh://dev@pve-a");
  assert.equal(parseRemoteDockerTarget("ssh://dev@pve-a:2222").sshPort, "2222");
  assert.throws(() => parseRemoteDockerTarget("ssh://dev@pve-a;rm -rf /"));

  const dynamicOverride = buildRemoteComposeOverride({
    slug: "run-1",
    service: "web",
    port: 3000,
    mode: "hot",
    remoteRunDir: "/var/tmp/paseo-factory-runs/run-1",
  });
  assert.ok(dynamicOverride.includes("ports: !override"));
  assert.ok(dynamicOverride.includes('"0:3000"'));
  assert.ok(dynamicOverride.includes("/var/tmp/paseo-factory-runs/run-1:/workspace"));

  const traefikOverride = buildRemoteComposeOverride({
    slug: "run-1",
    service: "web",
    port: 3000,
    mode: "hot",
    remoteRunDir: "/var/tmp/paseo-factory-runs/run-1",
    previewDomain: "preview.lan",
  });
  assert.ok(traefikOverride.includes("ports: !reset []"));
  assert.ok(traefikOverride.includes("Host(`run-1.preview.lan`)"));

  const root = await mkdtemp(join(tmpdir(), "paseo-remote-docker-"));
  const repo = join(root, "web");
  const reportsRoot = join(root, "reports");
  await mkdir(repo);
  await execFileAsync("git", ["init"], { cwd: repo });
  await writeFile(join(repo, "package.json"), JSON.stringify({ name: "web", version: "1.0.0" }));
  await writeFile(join(repo, "docker-compose.yml"), "services:\n  web:\n    image: node:22\n");
  await writeFile(join(repo, "index.ts"), "export const v = 1;\n");

  const calls: string[] = [];
  const client = new FactoryPreviewClient({
    reportsRoot,
    now: () => "2026-12-16T14:40:00.000Z",
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") return execFileAsync(file, [...args], { cwd: options?.cwd });
      assert.notEqual(file, "docker", "remote-docker driver must not invoke local docker CLI");
      calls.push(`${file} ${args.join(" ")}`);
      if (file === "ssh" && args[0] === "-G") return { stdout: "user dev\nhostname 203.0.113.30\n", stderr: "" };
      if (file === "ssh" && args.some(arg => arg.includes("docker version"))) return { stdout: "29.7.2\n5.5.0\n", stderr: "" };
      if (file === "ssh" && args.some(arg => arg.includes(" port "))) return { stdout: "0.0.0.0:32788\n", stderr: "" };
      if (file === "ssh" && args.some(arg => arg.includes("exec -T"))) return { stdout: "11 passed, 0 failed\n", stderr: "" };
      if (file === "ssh" && args.some(arg => arg.includes("logs --tail=80"))) return { stdout: "listening on 3000\n", stderr: "" };
      return { stdout: "ok\n", stderr: "" };
    },
  });

  const settings = FactorySettingsSchema.parse({
    previewEnabled: true,
    previewRuntimeMode: "remote-docker",
    remoteDockerHost: "ssh://dev@preview-host",
  });
  assert.equal(settings.remoteBaseDir, "/var/tmp/paseo-factory-runs");
  const run = createFactoryRun({
    id: "remote-1",
    workspaceId: "ws-1",
    workspaceName: "web",
    projectName: "web",
    cwd: repo,
    requirement: "remote preview",
  }, "2026-12-16T14:35:00.000Z");

  try {
    const probe = await client.probeEnvironment("remote-docker", settings.remoteDockerHost);
    assert.equal(probe.ok, true);
    assert.ok(probe.summary.includes("29.7.2"));
    assert.ok(probe.details.some(line => line.includes("203.0.113.30")));

    const first = await client.syncPreview(settings, run);
    assert.equal(first.target, "remote-docker");
    assert.equal(first.previewUrl, "http://203.0.113.30:32788");
    assert.ok(calls.some(item => item.includes("/var/tmp/paseo-factory-runs/remote-1")));
    assert.equal(calls.filter(item => item.includes("up -d --build")).length, 1);

    await writeFile(join(repo, "index.ts"), "export const v = 2;\n");
    const second = await client.syncPreview(settings, { ...run, previewEnv: first });
    assert.equal(second.previewUrl, "http://203.0.113.30:32788");
    assert.equal(calls.filter(item => item.includes("up -d --build")).length, 1);

    const status = await client.getStatus(settings, { ...run, previewEnv: second });
    assert.ok(status.logsTail.includes("listening on 3000"));

    const report = await client.runVerify(settings, { ...run, previewEnv: second }, "fast");
    assert.equal(report.status, "passed");
    assert.equal(report.passed, 11);

    const released = await client.releaseLease(settings, { ...run, previewEnv: second });
    assert.equal(released?.status, "released");
    assert.ok(calls.some(item => item.includes("down -v --remove-orphans")));
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("release-only .paseo-factory.json inherits zero-config preview/verify and deploys persistently via native SSH", async () => {
  const defaultReleaseOverride = buildReleaseComposeOverride({
    slug: "portal",
    service: "web",
    port: 3000,
  });
  assert.ok(!defaultReleaseOverride.includes("ports:"));
  assert.ok(defaultReleaseOverride.includes("paseo.factory.release=portal"));

  const fixedPortOverride = buildReleaseComposeOverride({
    slug: "portal",
    service: "web",
    port: 3000,
    hostPort: 8080,
  });
  assert.ok(fixedPortOverride.includes("ports: !override"));
  assert.ok(fixedPortOverride.includes('"8080:3000"'));

  const domainReleaseOverride = buildReleaseComposeOverride({
    slug: "portal",
    service: "web",
    port: 3000,
    domain: "demo.example.com",
  });
  assert.ok(domainReleaseOverride.includes("ports: !reset []"));
  assert.ok(domainReleaseOverride.includes("Host(`demo.example.com`)"));

  const root = await mkdtemp(join(tmpdir(), "paseo-release-ssh-"));
  const repo = join(root, "portal");
  const libRepo = join(root, "pure-lib");
  const reportsRoot = join(root, "reports");
  await Promise.all([mkdir(repo), mkdir(libRepo)]);
  await execFileAsync("git", ["init"], { cwd: repo });
  await writeFile(join(repo, "package.json"), JSON.stringify({
    name: "portal",
    scripts: { dev: "node server.mjs", test: "node test.mjs" },
  }));
  await writeFile(join(repo, "docker-compose.yml"), "services:\n  web:\n    image: node:22-alpine\n");
  await writeFile(join(repo, ".paseo-factory.json"), JSON.stringify({
    version: 1,
    release: {
      hostPort: 8080,
      healthUrl: "http://203.0.113.50:8080/api/version",
    },
  }));
  await writeFile(join(repo, ".env"), "SECRET_FROM_REPO=should-not-ship\n");
  await execFileAsync("git", ["add", "package.json", "docker-compose.yml", ".paseo-factory.json", ".env"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { cwd: repo });
  const { stdout: committedShaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo });
  const committedSha = committedShaOut.trim();
  await writeFile(join(repo, "untracked-dirty.txt"), "dirty-uncommitted\n");
  await writeFile(join(libRepo, "package.json"), JSON.stringify({ name: "pure-lib", scripts: { test: "node -v" } }));

  const commitBundle = await collectCommitBundle(repo, committedSha);
  assert.ok(!commitBundle.files.includes(".env"));
  assert.ok(!commitBundle.files.includes("untracked-dirty.txt"));
  assert.ok(commitBundle.files.includes("docker-compose.yml"));

  const inherited = await loadFactoryProjectConfig(repo, "auto", "remote-docker");
  assert.equal(inherited.source, "config");
  assert.equal(inherited.target, "remote-docker");
  assert.equal(inherited.hasPreviewServer, true);
  assert.equal(inherited.hasComposeFile, true);
  assert.equal(inherited.config.preview?.composeFile, "docker-compose.yml");
  assert.equal(inherited.config.verify?.fastCommand, "npm test");
  assert.equal(inherited.config.release?.hostPort, 8080);

  const libPlan = await loadFactoryProjectConfig(libRepo, "auto", "remote-docker");
  assert.equal(libPlan.hasComposeFile, false);

  const calls: string[] = [];
  const client = new FactoryPreviewClient({
    reportsRoot,
    now: () => "2026-12-16T16:00:00.000Z",
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ commitSha: committedSha }),
    }),
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") return execFileAsync(file, [...args], { cwd: options?.cwd });
      assert.notEqual(file, "docker", "release SSH deploy must not invoke local docker CLI");
      calls.push(`${file} ${args.join(" ")}`);
      if (file === "ssh" && args[0] === "-G") return { stdout: "user dev\nhostname 203.0.113.50\n", stderr: "" };
      if (file === "ssh" && args.some(arg => arg.includes(" port "))) return { stdout: "0.0.0.0:8080\n", stderr: "" };
      return { stdout: "ok\n", stderr: "" };
    },
  });

  const settings = FactorySettingsSchema.parse({
    previewEnabled: true,
    previewRuntimeMode: "remote-docker",
    remoteDockerHost: "ssh://dev@preview-host",
    releaseDockerHost: "ssh://dev@demo-host",
  });
  const run = createFactoryRun({
    id: "rel-run-1",
    workspaceId: "ws-1",
    workspaceName: "portal",
    projectName: "portal",
    cwd: repo,
    requirement: "release demo",
  }, "2026-12-16T15:55:00.000Z");

  try {
    const release = await client.promoteRelease(settings, run, committedSha);
    assert.equal(release.status, "live");
    assert.equal(release.url, "http://203.0.113.50:8080");
    assert.equal(release.deployedSha, committedSha);
    assert.equal(release.versionLabel, committedSha.slice(0, 7));
    assert.ok(calls.some(item => item.includes('"$HOME/paseo-factory-releases/portal/releases/')));
    assert.ok(calls.some(item => item.includes('"$HOME/paseo-factory-releases/portal/shared"')));
    assert.ok(calls.some(item => item.includes('"$HOME/paseo-factory-releases/portal/current"')));
    assert.ok(calls.some(item => item.includes("docker compose -p 'paseo-demo-portal'")));
    assert.ok(!calls.some(item => item.includes("down -v")));

    const libRelease = await client.promoteRelease(
      settings,
      { ...run, id: "lib-1", cwd: libRepo, projectName: "pure-lib" },
      committedSha,
    );
    assert.equal(libRelease.status, "unknown");
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("review security and concurrency regressions: R1-R12", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-review-reg-"));
  const repo = join(root, "app");
  const outside = join(root, "outside");
  const reportsRoot = join(root, "reports");
  await Promise.all([mkdir(repo), mkdir(outside)]);
  await execFileAsync("git", ["init"], { cwd: repo });
  await writeFile(join(outside, "secret.txt"), "top-secret\n");
  await symlink(outside, join(repo, "escape-link"));
  await writeFile(join(repo, "package.json"), JSON.stringify({
    name: "app",
    scripts: { dev: "vite", test: "echo '$HOME $(id)'" },
  }));
  await writeFile(join(repo, "docker-compose.yml"), "services:\n  web:\n    image: node:22\n");

  const remoteVite = await loadFactoryProjectConfig(repo, "auto", "remote-docker");
  assert.ok(remoteVite.config.preview?.devCommand?.includes("--host 0.0.0.0"));

  await assert.rejects(() => resolveContainedPath(repo, "../outside/secret.txt"));
  await assert.rejects(() => resolveContainedPath(repo, "/etc/hosts"));
  await assert.rejects(() => resolveContainedPath(repo, "escape-link/secret.txt"));

  const stdinPayloads: string[] = [];
  const sshCmds: string[] = [];
  let failRelease = false;
  let emptyPort = false;
  let reachable = true;
  const client = new FactoryPreviewClient({
    reportsRoot,
    now: () => "2026-12-16T16:10:00.000Z",
    fetch: async (url) => {
      if (url.includes("/lume/vms/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ vncUrl: "vnc://127.0.0.1:5901" }) };
      }
      if (!reachable) throw new Error("ECONNREFUSED");
      return { ok: true, status: 200, text: async () => "ok" };
    },
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") return execFileAsync(file, [...args], { cwd: options?.cwd });
      const joined = `${file} ${args.join(" ")}`;
      sshCmds.push(joined);
      if (options?.input) stdinPayloads.push(options.input.toString("utf8"));
      if (file === "ssh" && args[0] === "-G") return { stdout: "hostname 203.0.113.30\n", stderr: "" };
      if (file === "ssh" && args.some(arg => arg.includes(" port "))) {
        return { stdout: emptyPort ? "\n" : "0.0.0.0:32999\n", stderr: "" };
      }
      if (file === "ssh" && args.some(arg => arg.includes("down -v")) && failRelease) {
        throw new Error("ssh connection lost");
      }
      if (file === "ssh" && args.some(arg => arg.includes("/bin/sh -s"))) {
        return { stdout: "2 passed, 0 failed\n", stderr: "" };
      }
      return { stdout: "ok\n", stderr: "" };
    },
  });

  const settings = FactorySettingsSchema.parse({
    previewEnabled: true,
    previewRuntimeMode: "remote-docker",
    remoteDockerHost: "ssh://dev@preview-a",
    remoteBaseDir: "/var/tmp/paseo-a",
  });
  const run = createFactoryRun({
    id: "reg-1",
    workspaceId: "ws-1",
    workspaceName: "app",
    projectName: "app",
    cwd: repo,
    requirement: "regression checks",
  }, "2026-12-16T16:00:00.000Z");

  try {
    emptyPort = true;
    await assert.rejects(() => client.syncPreview(settings, run), /未映射端口/);
    emptyPort = false;
    sshCmds.length = 0;

    const first = await client.syncPreview(settings, run);
    assert.equal(first.remoteHost, "ssh://dev@preview-a");
    assert.equal(first.remoteBaseDir, "/var/tmp/paseo-a");
    assert.equal(sshCmds.filter(c => c.includes("up -d --build")).length, 1);

    const second = await client.syncPreview(settings, { ...run, previewEnv: { ...first, status: "syncing" } });
    assert.equal(second.status, "ready");
    assert.equal(sshCmds.filter(c => c.includes("up -d --build")).length, 1);

    const maliciousPlan = {
      ...remoteVite,
      config: {
        ...remoteVite.config,
        verify: { ...remoteVite.config.verify, fastCommand: "echo \"$(touch /tmp/pwn)\" '$HOME'", cleanVmBase: "base-macos", timeoutSec: 60 },
      },
    };
    await client.runVerify(settings, { ...run, previewEnv: second }, "fast", maliciousPlan);
    const verifySsh = sshCmds.find(c => c.includes("/bin/sh -s"));
    assert.ok(verifySsh);
    assert.ok(!verifySsh.includes("touch /tmp/pwn"));
    assert.ok(stdinPayloads.some(p => p.includes("touch /tmp/pwn")));

    await assert.rejects(() => client.syncPreview(settings, run, {
      ...remoteVite,
      config: { ...remoteVite.config, preview: { ...remoteVite.config.preview!, composeFile: "../escape.yml" } },
    }));

    const cleanReport = await client.runVerify(settings, { ...run, previewEnv: second }, "clean-vm");
    assert.equal(cleanReport.tier, "clean-vm");
    assert.equal(cleanReport.status, "running");
    assert.equal(cleanReport.passed, 0);

    failRelease = true;
    const switchedSettings = FactorySettingsSchema.parse({
      ...settings,
      remoteDockerHost: "ssh://dev@preview-b",
      remoteBaseDir: "/var/tmp/paseo-b",
    });
    const failedRel = await client.releaseLease(switchedSettings, { ...run, previewEnv: second });
    assert.equal(failedRel?.status, "failed");
    assert.equal(failedRel?.remoteHost, "ssh://dev@preview-a");
    assert.ok(sshCmds.some(c => c.includes("dev@preview-a") && c.includes("/var/tmp/paseo-a/reg-1") && c.includes("down -v")));

    failRelease = false;
    const okRel = await client.releaseLease(switchedSettings, { ...run, previewEnv: failedRel! });
    assert.equal(okRel?.status, "released");

    const storeFile = join(root, "runs.json");
    let promoteCalls = 0;
    let releaseCalls = 0;
    let releaseDelay: (() => void) | null = null;
    const fakePreviewClient = {
      resolvePlan: async () => ({
        source: "detected" as const,
        target: "remote-docker" as const,
        hasPreviewServer: true,
        hasComposeFile: true,
        config: { version: 1 as const, target: "remote-docker" as const, preview: { mode: "hot" as const, composeFile: "docker-compose.yml", service: "web", port: 3000, healthPath: "/", readyTimeoutSec: 15, syncExclude: [] } },
      }),
      syncPreview: async () => {
        await new Promise<void>(resolveSync => { releaseDelay = resolveSync; });
        return {
          target: "remote-docker" as const,
          kind: "url" as const,
          status: "ready" as const,
          leaseId: "orch-1",
          previewUrl: "http://203.0.113.30:32000",
          localLaunchTarget: null,
          cleanVmId: null,
          cleanVncUrl: null,
          hotReload: true,
          remoteHost: "ssh://dev@preview-a",
          remoteBaseDir: "/var/tmp/paseo-a",
          composeFile: "docker-compose.yml",
          durationMs: 10,
          syncedAt: "2026-12-16T16:10:00.000Z",
          expiresAt: "2026-12-16T10:00:00.000Z",
          lastError: null,
        };
      },
      promoteRelease: async () => {
        promoteCalls++;
        return { kind: "demo-url" as const, url: null, status: "live" as const, deployedSha: null, targetSha: null, versionLabel: null, durationMs: 1, checkedAt: "2026-12-16T16:10:00.000Z", lastError: null };
      },
      releaseLease: async (_s: unknown, r: { previewEnv: { leaseId: string | null } | null }) => {
        releaseCalls++;
        return {
          target: "remote-docker" as const,
          kind: "url" as const,
          status: "released" as const,
          leaseId: r.previewEnv?.leaseId ?? "orch-1",
          previewUrl: null,
          localLaunchTarget: null,
          cleanVmId: null,
          cleanVncUrl: null,
          hotReload: true,
          remoteHost: "ssh://dev@preview-a",
          remoteBaseDir: "/var/tmp/paseo-a",
          composeFile: "docker-compose.yml",
          durationMs: 1,
          syncedAt: null,
          expiresAt: null,
          lastError: null,
        };
      },
      getStatus: async () => ({ previewEnv: null, logsTail: "" }),
      runVerify: async () => ({ status: "passed" as const, tier: "fast" as const, passed: 1, failed: 0, skipped: 0, durationMs: 1, summary: "", failedCases: [], consoleErrors: 0, http5xxCount: 0, reportUrl: null, videoUrl: null, updatedAt: "2026-12-16T16:10:00.000Z" }),
      runLumeCleanVerify: async () => ({ previewEnv: second, testReport: cleanReport }),
      openLocalPreview: async () => undefined,
      extendLease: async () => second,
      checkReleaseStatus: async () => ({ kind: "demo-url" as const, url: null, status: "unknown" as const, deployedSha: null, targetSha: null, versionLabel: null, durationMs: 1, checkedAt: "2026-12-16T16:10:00.000Z", lastError: null }),
      probeEnvironment: async () => ({ ok: true, summary: "ok", details: [] }),
      close: async () => undefined,
    };

    const seedRun = createFactoryRun({
      id: "orch-1",
      workspaceId: "ws-1",
      workspaceName: "app",
      projectName: "app",
      cwd: repo,
      requirement: "orch checks",
    }, "2026-12-16T16:00:00.000Z");
    const completedLocal = {
      ...seedRun,
      status: "completed" as const,
      currentStageId: "completed" as const,
      activeAgentId: null,
      roleAgents: { developer: { role: "developer" as const, agentId: "old-agent", profileId: null, profileName: "dev", provider: "codex", model: "m", status: "idle", updatedAt: "2026-12-16T16:00:00.000Z" } },
      previewEnv: { ...second, leaseId: "orch-1", expiresAt: "2020-01-01T00:00:00.000Z" },
    };
    const store = new FactoryStore(storeFile);
    await store.save([completedLocal]);
    const orch = new FactoryOrchestrator({
      store,
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: fakePreviewClient as unknown as InstanceType<typeof FactoryPreviewClient>,
      settings: async () => FactorySettingsSchema.parse({
        previewEnabled: true,
        previewRuntimeMode: "remote-docker",
        remoteDockerHost: "ssh://dev@preview-a",
        releaseDockerHost: "ssh://dev@demo-a",
        releaseAutoPromote: true,
      }),
    });
    try {
      await orch.reapExpiredPreviews();
      assert.ok(releaseCalls >= 1);
      await assert.rejects(() => orch.runWorkerPreviewTool("old-agent", "sync"), /仅当前活跃阶段/);
      await (orch as unknown as { finalizePreviewAndRelease(id: string): Promise<void> }).finalizePreviewAndRelease("orch-1");
      assert.equal(promoteCalls, 0);

      const runningRun = {
        ...seedRun,
        id: "orch-2",
        status: "running" as const,
        currentStageId: "test" as const,
        activeAgentId: "active-agent",
        stages: seedRun.stages.map(stage =>
          stage.id === "test"
            ? { ...stage, status: "running" as const }
            : stage.id === "intake"
              ? { ...stage, status: "passed" as const }
              : stage,
        ),
        previewEnv: { ...second, leaseId: "orch-2" },
      };
      const storeFile2 = join(root, "runs-2.json");
      const store2 = new FactoryStore(storeFile2);
      await store2.save([runningRun]);
      const orch2 = new FactoryOrchestrator({
        store: new FactoryStore(storeFile2),
        notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
        previewClient: fakePreviewClient as unknown as InstanceType<typeof FactoryPreviewClient>,
        settings: async () => FactorySettingsSchema.parse({ previewEnabled: true }),
      });
      try {
        assert.ok(await orch2.getRun("orch-2"));
        const autoSync = (orch2 as unknown as { autoSyncPreviewBeforeTest(id: string, c: () => boolean): Promise<void> })
          .autoSyncPreviewBeforeTest("orch-2", () => true);
        const waitStart = Date.now();
        while (!releaseDelay && Date.now() - waitStart < 5_000) await new Promise(r => setTimeout(r, 10));
        assert.ok(releaseDelay, "delayed syncPreview should have started");
        const releaseCountBefore = releaseCalls;
        const releasePromise = orch2.previewAction({ runId: "orch-2", action: "release" });
        (releaseDelay as () => void)();
        await Promise.all([autoSync, releasePromise]);
        const after = await orch2.getRun("orch-2");
        assert.equal(after?.previewEnv?.status, "released");
        assert.ok(releaseCalls > releaseCountBefore);
      } finally {
        await orch2.close();
      }
    } finally {
      await orch.close();
    }
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("re-review regressions: R3, R6, R7, R8, R10, R15, R16, R17, R18", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-rereview-"));
  const repo = join(root, "app");
  const reportsRoot = join(root, "reports");
  await mkdir(repo);
  await execFileAsync("git", ["init"], { cwd: repo });
  await writeFile(join(repo, "package.json"), JSON.stringify({
    name: "app",
    scripts: { dev: "vite", test: "node -v" },
  }));
  await writeFile(join(repo, "docker-compose.yml"), "services:\n  web:\n    image: node:22-alpine\n");
  await execFileAsync("git", ["add", "package.json", "docker-compose.yml"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v1"], { cwd: repo });
  const prHeadSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  await writeFile(join(repo, ".paseo-factory.json"), JSON.stringify({
    version: 1,
    release: { hostPort: 9090, healthUrl: "http://203.0.113.50:9090/api/version" },
  }));
  await execFileAsync("git", ["add", ".paseo-factory.json"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "merge-main"], { cwd: repo });
  const mergedMainSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  assert.notEqual(prHeadSha, mergedMainSha);

  const remoteExplicit = await loadFactoryProjectConfig(repo, "remote-docker", "local");
  assert.equal(remoteExplicit.target, "remote-docker");
  assert.ok(remoteExplicit.config.preview?.devCommand?.includes("--host 0.0.0.0"));

  const localExplicit = await loadFactoryProjectConfig(repo, "local", "remote-docker");
  assert.equal(localExplicit.target, "local");
  assert.ok(localExplicit.config.preview?.devCommand?.includes("--host 127.0.0.1"));

  const sshOrder: string[] = [];
  const lumeCalls: string[] = [];
  let failHealth = true;
  let failRollbackDown = false;
  let emptyPort = false;
  const client = new FactoryPreviewClient({
    reportsRoot,
    now: () => "2026-12-16T16:30:00.000Z",
    fetch: async (url, init) => {
      if (url.includes("/lume/vms")) {
        lumeCalls.push(`${init?.method ?? "GET"} ${url}`);
        return { ok: true, status: 200, text: async () => JSON.stringify({ vncUrl: "vnc://127.0.0.1:5901" }) };
      }
      if (url.includes("/api/version")) {
        if (failHealth) return { ok: false, status: 500, text: async () => "boom" };
        return { ok: true, status: 200, text: async () => JSON.stringify({ commitSha: mergedMainSha }) };
      }
      return { ok: true, status: 200, text: async () => "ok" };
    },
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") return execFileAsync(file, [...args], { cwd: options?.cwd });
      const cmd = args.at(-1) ?? "";
      sshOrder.push(cmd);
      if (file === "ssh" && args[0] === "-G") return { stdout: "hostname 203.0.113.50\n", stderr: "" };
      if (file === "ssh" && cmd.includes(" port ")) return { stdout: emptyPort ? "\n" : "0.0.0.0:32888\n", stderr: "" };
      if (file === "ssh" && cmd.includes("down -v") && failRollbackDown) throw new Error("down failed");
      return { stdout: "ok\n", stderr: "" };
    },
  });

  const baseSettings = FactorySettingsSchema.parse({
    previewEnabled: true,
    previewRuntimeMode: "remote-docker",
    remoteDockerHost: "ssh://dev@preview-a",
    releaseDockerHost: "ssh://dev@demo-a",
    releaseAutoPromote: true,
  });
  const baseRun = createFactoryRun({
    id: "rr-1",
    workspaceId: "ws-1",
    workspaceName: "app",
    projectName: "app",
    cwd: repo,
    requirement: "re-review checks",
  }, "2026-12-16T16:20:00.000Z");

  try {
    await assert.rejects(() => client.promoteRelease(baseSettings, baseRun, mergedMainSha), /health check HTTP 500/);
    assert.ok(!sshOrder.some(c => c.includes("ln -sfn") && c.includes("/current")), "current symlink must not switch on failed health check");

    failHealth = false;
    sshOrder.length = 0;
    const liveRelease = await client.promoteRelease(baseSettings, baseRun, mergedMainSha);
    assert.equal(liveRelease.status, "live");
    const upIdx = sshOrder.findIndex(c => c.includes("up -d --build"));
    const linkIdx = sshOrder.findIndex(c => c.includes("ln -sfn") && c.includes("/current"));
    assert.ok(upIdx >= 0 && linkIdx > upIdx, "current symlink must switch only after build and health check");

    sshOrder.length = 0;
    emptyPort = true;
    await assert.rejects(() => client.syncPreview(baseSettings, baseRun), /未映射端口/);
    assert.ok(sshOrder.some(c => c.includes("down -v")), "failed first sync must roll back newly started container");

    failRollbackDown = true;
    let caughtLeaseErr: unknown = null;
    try {
      await client.syncPreview(baseSettings, baseRun);
    } catch (error) {
      caughtLeaseErr = error;
    }
    assert.ok(caughtLeaseErr instanceof RemoteLeaseError);
    assert.equal(caughtLeaseErr.lease.remoteHost, "ssh://dev@preview-a");
    failRollbackDown = false;
    emptyPort = false;

    const syncedRemote = await client.syncPreview(baseSettings, baseRun);
    assert.equal(syncedRemote.target, "remote-docker");
    const withCleanVm = await client.runLumeCleanVerify(baseSettings, { ...baseRun, previewEnv: syncedRemote });
    assert.equal(withCleanVm.previewEnv.target, "remote-docker");
    assert.ok(withCleanVm.previewEnv.cleanVmId);
    sshOrder.length = 0;
    lumeCalls.length = 0;
    const releasedBoth = await client.releaseLease(baseSettings, { ...baseRun, previewEnv: withCleanVm.previewEnv });
    assert.equal(releasedBoth?.status, "released");
    assert.ok(lumeCalls.some(c => c.startsWith("DELETE ")));
    assert.ok(sshOrder.some(c => c.includes("down -v")));

    const brokenRepo = join(root, "broken-cfg");
    await mkdir(brokenRepo);
    await writeFile(join(brokenRepo, ".paseo-factory.json"), "{ invalid json");
    let syncHold: (() => void) | null = null;
    let syncInvocations = 0;
    let releaseInvocations = 0;
    let previewEnabledFlag = true;
    const futureExpiry = new Date(Date.now() + 30 * 60_000).toISOString();
    const orchFakeClient = {
      resolvePlan: async (r: { cwd: string }) => loadFactoryProjectConfig(r.cwd, "auto", "remote-docker"),
      resolveCommitPlan: async (cwd: string, ref: string, mode: "local" | "remote-docker") => client.resolveCommitPlan(cwd, ref, mode),
      syncPreview: async () => {
        syncInvocations++;
        if (syncInvocations === 1) {
          await new Promise<void>(resolveHold => { syncHold = resolveHold; });
        }
        return {
          ...syncedRemote,
          leaseId: "orch-rr",
          status: "ready" as const,
          expiresAt: futureExpiry,
        };
      },
      releaseLease: async () => {
        releaseInvocations++;
        return { ...syncedRemote, leaseId: "orch-rr", status: "released" as const, expiresAt: null };
      },
      promoteRelease: async (_s: unknown, r: { cwd: string }, sha: string | null) => {
        assert.equal(r.cwd, repo);
        assert.equal(sha, mergedMainSha);
        return { kind: "demo-url" as const, url: "http://203.0.113.50:9090", status: "live" as const, deployedSha: sha, targetSha: sha, versionLabel: sha?.slice(0, 7) ?? null, durationMs: 1, checkedAt: "2026-12-16T16:30:00.000Z", lastError: null };
      },
      getStatus: async () => ({ previewEnv: null, logsTail: "" }),
      runVerify: async () => ({ status: "passed" as const, tier: "fast" as const, passed: 1, failed: 0, skipped: 0, durationMs: 1, summary: "", failedCases: [], consoleErrors: 0, http5xxCount: 0, reportUrl: null, videoUrl: null, updatedAt: "2026-12-16T16:30:00.000Z" }),
      runLumeCleanVerify: async () => withCleanVm,
      openLocalPreview: async () => undefined,
      extendLease: async () => syncedRemote,
      checkReleaseStatus: async () => ({ kind: "demo-url" as const, url: null, status: "unknown" as const, deployedSha: null, targetSha: null, versionLabel: null, durationMs: 1, checkedAt: "2026-12-16T16:30:00.000Z", lastError: null }),
      probeEnvironment: async () => ({ ok: true, summary: "ok", details: [] }),
      close: async () => undefined,
    };

    const brokenRun = {
      ...baseRun,
      id: "rr-broken",
      cwd: brokenRepo,
      status: "running" as const,
      currentStageId: "test" as const,
      activeAgentId: "agent-b",
      stages: baseRun.stages.map(s => s.id === "test" ? { ...s, status: "running" as const } : s.id === "intake" ? { ...s, status: "passed" as const } : s),
      previewEnv: { ...syncedRemote, leaseId: "rr-broken", expiresAt: "2020-01-01T00:00:00.000Z" },
    };
    const brokenStoreFile = join(root, "broken-runs.json");
    await new FactoryStore(brokenStoreFile).save([brokenRun]);
    const brokenOrch = new FactoryOrchestrator({
      store: new FactoryStore(brokenStoreFile),
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: orchFakeClient as unknown as InstanceType<typeof FactoryPreviewClient>,
      settings: async () => FactorySettingsSchema.parse({ previewEnabled: true }),
    });
    try {
      await brokenOrch.reapExpiredPreviews();
      assert.equal(releaseInvocations, 1);
      assert.equal((await brokenOrch.getRun("rr-broken"))?.previewEnv?.status, "released");
    } finally {
      await brokenOrch.close();
    }

    releaseInvocations = 0;
    const soonExpiry = new Date(Date.now() + 80).toISOString();
    const raceRun = {
      ...baseRun,
      id: "rr-race",
      cwd: repo,
      status: "running" as const,
      currentStageId: "test" as const,
      activeAgentId: "agent-race",
      stages: baseRun.stages.map(s => s.id === "test" ? { ...s, status: "running" as const } : s.id === "intake" ? { ...s, status: "passed" as const } : s),
      previewEnv: { ...syncedRemote, leaseId: "orch-rr", expiresAt: soonExpiry },
    };
    const raceStoreFile = join(root, "race-runs.json");
    const raceOrch = new FactoryOrchestrator({
      store: new FactoryStore(raceStoreFile),
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: orchFakeClient as unknown as InstanceType<typeof FactoryPreviewClient>,
      settings: async () => FactorySettingsSchema.parse({ previewEnabled: previewEnabledFlag }),
    });
    try {
      await raceOrch.reapExpiredPreviews();
      (raceOrch as unknown as { runs: Map<string, typeof raceRun> }).runs.set("rr-race", raceRun);
      assert.ok(await raceOrch.getRun("rr-race"));
      const autoSync = (raceOrch as unknown as { autoSyncPreviewBeforeTest(id: string, c: () => boolean): Promise<void> })
        .autoSyncPreviewBeforeTest("rr-race", () => true);
      const waitT = Date.now();
      while (!syncHold && Date.now() - waitT < 5_000) await new Promise(r => setTimeout(r, 10));
      assert.ok(syncHold);
      await new Promise(r => setTimeout(r, 100));
      const manualSync = raceOrch.previewAction({ runId: "rr-race", action: "sync" });
      const sweepPromise = raceOrch.reapExpiredPreviews();
      const queuedWorker = raceOrch.runWorkerPreviewTool("agent-race", "sync");
      previewEnabledFlag = false;
      (syncHold as () => void)();
      const [, manualRes, reapedCount] = await Promise.all([autoSync, manualSync, sweepPromise]);
      assert.equal(manualRes.previewEnv?.status, "ready");
      assert.equal(reapedCount, 0);
      assert.equal(releaseInvocations, 0);
      await assert.rejects(() => queuedWorker, /已关闭/);
      assert.equal((await raceOrch.getRun("rr-race"))?.previewEnv?.status, "ready");
    } finally {
      await raceOrch.close();
    }

    const archivedMergedRun = {
      ...baseRun,
      id: "rr-merged",
      cwd: join(root, "deleted-worktree"),
      status: "completed" as const,
      currentStageId: "completed" as const,
      prUrl: "https://github.com/example/app/pull/7",
      reviewUrl: "https://github.com/example/app/pull/7#pullrequestreview-99",
      stages: baseRun.stages.map(s => {
        if (s.id === "review") {
          return {
            ...s,
            status: "passed" as const,
            artifacts: {
              ...s.artifacts,
              commitSha: prHeadSha,
              prUrl: "https://github.com/example/app/pull/7",
              reviewUrl: "https://github.com/example/app/pull/7#pullrequestreview-99",
            },
          };
        }
        if (s.id === "close_gate" || s.id === "closing") {
          return { ...s, status: "passed" as const };
        }
        return s;
      }),
    };
    const mergeStoreFile = join(root, "merge-runs.json");
    await new FactoryStore(mergeStoreFile).save([archivedMergedRun]);
    const mergeOrch = new FactoryOrchestrator({
      store: new FactoryStore(mergeStoreFile),
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: orchFakeClient as unknown as InstanceType<typeof FactoryPreviewClient>,
      execCommand: async (command, args, cwd) => {
        if (command === "gh") {
          return {
            stdout: JSON.stringify({
              state: "MERGED",
              baseRefName: "main",
              headRefOid: prHeadSha,
              mergeCommit: { oid: mergedMainSha },
            }),
            stderr: "",
          };
        }
        return execFileAsync(command, [...args], { cwd });
      },
      settings: async () => baseSettings,
    });
    try {
      assert.ok(await mergeOrch.getRun("rr-merged"));
      await (mergeOrch as unknown as { finalizePreviewAndRelease(id: string, fallbackCwd?: string): Promise<void> })
        .finalizePreviewAndRelease("rr-merged", repo);
      const done = await mergeOrch.getRun("rr-merged");
      assert.equal(done?.releaseStatus?.status, "live");
      assert.equal(done?.releaseStatus?.deployedSha, mergedMainSha);
    } finally {
      await mergeOrch.close();
    }
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("final re-review regressions: R3 refresh/promote, R17 resync, R18 up failure, R19 compose.yml, R20 first-sync release, R21 delayed health activation", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-final-reg-"));
  const repo = join(root, "app");
  const reportsRoot = join(root, "reports");
  await mkdir(repo);
  await execFileAsync("git", ["init"], { cwd: repo });
  await writeFile(join(repo, "compose.yml"), "services:\n  web:\n    image: node:22-alpine\n");
  await writeFile(join(repo, ".paseo-factory.json"), JSON.stringify({
    version: 1,
    release: {
      hostPort: 9191,
      healthUrl: "http://203.0.113.50:9191/api/version",
    },
  }));
  await execFileAsync("git", ["add", "compose.yml", ".paseo-factory.json"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "pr-head"], { cwd: repo });
  const prHeadSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  await writeFile(join(repo, "main-only.txt"), "from-main\n");
  await execFileAsync("git", ["add", "main-only.txt"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "main-merge"], { cwd: repo });
  const mergedMainSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();

  const sshCmds: string[] = [];
  let healthSha = prHeadSha;
  let failUp = false;
  const client = new FactoryPreviewClient({
    reportsRoot,
    now: () => "2026-12-16T16:50:00.000Z",
    fetch: async (url) => {
      if (url.includes("/api/version")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ commitSha: healthSha }) };
      }
      if (url.includes("/lume/vms")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ vncUrl: "vnc://127.0.0.1:5901" }) };
      }
      return { ok: true, status: 200, text: async () => "ok" };
    },
    execFile: async (file, args, options) => {
      if (file === "git" || file === "tar") return execFileAsync(file, [...args], { cwd: options?.cwd });
      const cmd = args.at(-1) ?? "";
      sshCmds.push(cmd);
      if (file === "ssh" && args[0] === "-G") return { stdout: "hostname 203.0.113.50\n", stderr: "" };
      if (file === "ssh" && cmd.includes("up -d --build") && failUp) throw new Error("partial compose startup failure");
      if (file === "ssh" && cmd.includes(" port ")) return { stdout: "0.0.0.0:9191\n", stderr: "" };
      return { stdout: "ok\n", stderr: "" };
    },
  });

  const settings = FactorySettingsSchema.parse({
    previewEnabled: true,
    previewRuntimeMode: "remote-docker",
    remoteDockerHost: "ssh://dev@preview-a",
    releaseDockerHost: "ssh://dev@demo-a",
    releaseAutoPromote: true,
  });
  const baseRun = createFactoryRun({
    id: "fin-1",
    workspaceId: "ws-1",
    workspaceName: "app",
    projectName: "app",
    cwd: repo,
    requirement: "final reg",
  }, "2026-12-16T16:40:00.000Z");

  try {
    const commitPlan = await client.resolveCommitPlan(repo, mergedMainSha, "remote-docker");
    assert.equal(commitPlan.config.preview?.composeFile, "compose.yml");

    sshCmds.length = 0;
    const promoting = await client.promoteRelease(settings, baseRun, mergedMainSha, commitPlan);
    assert.equal(promoting.status, "promoting");
    assert.ok(promoting.pendingReleaseId);
    assert.ok(sshCmds.some(c => c.includes("-f 'compose.yml'")));
    assert.ok(!sshCmds.some(c => c.includes("ln -sfn") && c.includes("/current")));

    healthSha = mergedMainSha;
    sshCmds.length = 0;
    const activated = await client.checkReleaseStatus(
      { ...baseRun, releaseStatus: promoting },
      mergedMainSha,
      commitPlan,
      "remote-docker",
    );
    assert.equal(activated.status, "live");
    assert.equal(activated.pendingReleaseId, null);
    assert.ok(sshCmds.some(c => c.includes("ln -sfn") && c.includes("/current")));

    sshCmds.length = 0;
    const imagePlan = {
      ...commitPlan,
      config: {
        ...commitPlan.config,
        release: {
          ...commitPlan.config.release!,
          promoteImage: true,
          registryHost: "registry.example.com",
          imageName: "team/app",
        },
      },
    };
    const imgSettings = FactorySettingsSchema.parse({ ...settings, releaseDockerHost: "" });
    await client.promoteRelease(imgSettings, baseRun, mergedMainSha, imagePlan);
    assert.ok(sshCmds.some(c => c.includes("mktemp -d") && c.includes(`registry.example.com/team/app:${mergedMainSha.slice(0, 12)}`)));

    sshCmds.length = 0;
    failUp = true;
    await assert.rejects(() => client.syncPreview(settings, baseRun), /partial compose startup failure/);
    assert.ok(sshCmds.some(c => c.includes("down -v")), "up failure must trigger rollback cleanup");
    failUp = false;

    const mergedRun = {
      ...baseRun,
      id: "fin-merged",
      status: "completed" as const,
      currentStageId: "completed" as const,
      prUrl: "https://github.com/example/app/pull/8",
      reviewUrl: "https://github.com/example/app/pull/8#pullrequestreview-10",
      releaseStatus: activated,
      stages: baseRun.stages.map(s => {
        if (s.id === "review") {
          return {
            ...s,
            status: "passed" as const,
            artifacts: {
              ...s.artifacts,
              commitSha: prHeadSha,
              prUrl: "https://github.com/example/app/pull/8",
              reviewUrl: "https://github.com/example/app/pull/8#pullrequestreview-10",
            },
          };
        }
        if (s.id === "close_gate" || s.id === "closing") return { ...s, status: "passed" as const };
        return s;
      }),
    };
    const storeFile = join(root, "fin-runs.json");
    await new FactoryStore(storeFile).save([mergedRun]);
    const orch = new FactoryOrchestrator({
      store: new FactoryStore(storeFile),
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: client,
      execCommand: async (command, args, cwd) => {
        if (command === "gh") {
          return {
            stdout: JSON.stringify({
              state: "MERGED",
              baseRefName: "main",
              headRefOid: prHeadSha,
              mergeCommit: { oid: mergedMainSha },
            }),
            stderr: "",
          };
        }
        return execFileAsync(command, [...args], { cwd });
      },
      settings: async () => settings,
    });
    try {
      const refreshed = await orch.previewAction({ runId: "fin-merged", action: "refresh_release" });
      assert.equal(refreshed.releaseStatus?.status, "live");
      assert.equal(refreshed.releaseStatus?.targetSha, mergedMainSha);

      const repromoted = await orch.previewAction({ runId: "fin-merged", action: "promote_demo" });
      assert.equal(repromoted.releaseStatus?.status, "live");
      assert.equal(repromoted.releaseStatus?.targetSha, mergedMainSha);
    } finally {
      await orch.close();
    }

    let ghShouldFail = true;
    const deletedWorktreeRun = {
      ...mergedRun,
      id: "fin-deleted-wt",
      cwd: join(root, "removed-worktree"),
      releaseStatus: promoting,
    };
    const retryMergeRun = {
      ...mergedRun,
      id: "fin-retry-merge",
      releaseStatus: null,
    };
    const r3r21Store = join(root, "r3r21-runs.json");
    await new FactoryStore(r3r21Store).save([deletedWorktreeRun, retryMergeRun]);
    const r3r21Orch = new FactoryOrchestrator({
      store: new FactoryStore(r3r21Store),
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: client,
      execCommand: async (command, args, cwd) => {
        if (command === "gh") {
          if (ghShouldFail) throw new Error("gh temporary error");
          return {
            stdout: JSON.stringify({
              state: "MERGED",
              baseRefName: "main",
              headRefOid: prHeadSha,
              mergeCommit: { oid: mergedMainSha },
            }),
            stderr: "",
          };
        }
        return execFileAsync(command, [...args], { cwd });
      },
      settings: async () => settings,
    });
    try {
      sshCmds.length = 0;
      healthSha = mergedMainSha;
      const activatedAfterArchive = await r3r21Orch.previewAction({ runId: "fin-deleted-wt", action: "refresh_release" });
      assert.equal(activatedAfterArchive.releaseStatus?.status, "live");
      assert.equal(activatedAfterArchive.releaseStatus?.pendingReleaseId, null);
      assert.ok(sshCmds.some(c => c.includes("ln -sfn") && c.includes("/current")));

      await (r3r21Orch as unknown as { finalizePreviewAndRelease(id: string, fallbackCwd?: string): Promise<void> })
        .finalizePreviewAndRelease("fin-retry-merge", repo);
      const failedMerge = await r3r21Orch.getRun("fin-retry-merge");
      assert.equal(failedMerge?.releaseStatus?.status, "failed");
      assert.equal(failedMerge?.releaseStatus?.targetSha, null);

      const retryRunsMap = (r3r21Orch as unknown as { runs: Map<string, NonNullable<typeof failedMerge>> }).runs;
      retryRunsMap.set("fin-retry-merge", {
        ...failedMerge!,
        cwd: join(root, "removed-worktree-2"),
      });

      const stillFailed = await r3r21Orch.previewAction({ runId: "fin-retry-merge", action: "refresh_release" });
      assert.equal(stillFailed.releaseStatus?.status, "failed");
      assert.equal(stillFailed.releaseStatus?.targetSha, null);

      ghShouldFail = false;
      healthSha = prHeadSha;
      const notYetLive = await r3r21Orch.previewAction({ runId: "fin-retry-merge", action: "refresh_release" });
      assert.equal(notYetLive.releaseStatus?.status, "promoting");
      assert.equal(notYetLive.releaseStatus?.targetSha, mergedMainSha);

      healthSha = mergedMainSha;
      const recovered = await r3r21Orch.previewAction({ runId: "fin-retry-merge", action: "refresh_release" });
      assert.equal(recovered.releaseStatus?.status, "live");
      assert.equal(recovered.releaseStatus?.targetSha, mergedMainSha);
    } finally {
      await r3r21Orch.close();
    }

    let firstSyncHold: (() => void) | null = null;
    const releasedLeases: string[] = [];
    const r17r20Client = {
      resolvePlan: async () => commitPlan,
      syncPreview: async (_s: unknown, r: { id: string }) => {
        if (r.id === "fin-r20") {
          await new Promise<void>(resolveHold => { firstSyncHold = resolveHold; });
        }
        return {
          target: "remote-docker" as const,
          kind: "url" as const,
          status: "ready" as const,
          leaseId: r.id,
          previewUrl: "http://203.0.113.50:32777",
          localLaunchTarget: null,
          cleanVmId: null,
          cleanVncUrl: null,
          hotReload: true,
          remoteHost: "ssh://dev@preview-a",
          remoteBaseDir: "/var/tmp/paseo-factory-runs",
          composeFile: "compose.yml",
          durationMs: 5,
          syncedAt: "2026-12-16T16:50:00.000Z",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          lastError: null,
        };
      },
      runLumeCleanVerify: async (_s: unknown, r: { previewEnv: { leaseId: string | null } | null }) => ({
        previewEnv: {
          target: "remote-docker" as const,
          kind: "url" as const,
          status: "ready" as const,
          leaseId: r.previewEnv?.leaseId ?? "fin-r17",
          previewUrl: "http://203.0.113.50:32777",
          localLaunchTarget: null,
          cleanVmId: "paseo-verify-fin",
          cleanVncUrl: "vnc://127.0.0.1:5901",
          hotReload: true,
          remoteHost: "ssh://dev@preview-a",
          remoteBaseDir: "/var/tmp/paseo-factory-runs",
          composeFile: "compose.yml",
          durationMs: 5,
          syncedAt: "2026-12-16T16:50:00.000Z",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          lastError: null,
        },
        testReport: { status: "running" as const, tier: "clean-vm" as const, passed: 0, failed: 0, skipped: 0, durationMs: 5, summary: "started", failedCases: [], consoleErrors: 0, http5xxCount: 0, reportUrl: null, videoUrl: null, updatedAt: "2026-12-16T16:50:00.000Z" },
      }),
      releaseLease: async (_s: unknown, r: { previewEnv: { leaseId: string | null; cleanVmId: string | null } | null }) => {
        if (!r.previewEnv) return null;
        releasedLeases.push(`${r.previewEnv.leaseId}:${r.previewEnv.cleanVmId ?? "none"}`);
        return { ...r.previewEnv, target: "remote-docker" as const, kind: "url" as const, status: "released" as const, previewUrl: null, localLaunchTarget: null, cleanVmId: null, cleanVncUrl: null, hotReload: true, remoteHost: null, remoteBaseDir: null, composeFile: null, durationMs: 1, syncedAt: null, expiresAt: null, lastError: null };
      },
      getStatus: async () => ({ previewEnv: null, logsTail: "" }),
      runVerify: async () => ({ status: "passed" as const, tier: "fast" as const, passed: 1, failed: 0, skipped: 0, durationMs: 1, summary: "", failedCases: [], consoleErrors: 0, http5xxCount: 0, reportUrl: null, videoUrl: null, updatedAt: "2026-12-16T16:50:00.000Z" }),
      openLocalPreview: async () => undefined,
      extendLease: async () => { throw new Error("unused"); },
      promoteRelease: async () => activated,
      checkReleaseStatus: async () => activated,
      probeEnvironment: async () => ({ ok: true, summary: "ok", details: [] }),
      close: async () => undefined,
    };

    const r17Store = join(root, "r17-runs.json");
    const r17Orch = new FactoryOrchestrator({
      store: new FactoryStore(r17Store),
      notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
      previewClient: r17r20Client as unknown as InstanceType<typeof FactoryPreviewClient>,
      settings: async () => settings,
    });
    try {
      await r17Orch.reapExpiredPreviews();
      const r17Run = {
        ...baseRun,
        id: "fin-r17",
        status: "running" as const,
        currentStageId: "test" as const,
        activeAgentId: "agent-r17",
        stages: baseRun.stages.map(s => s.id === "test" ? { ...s, status: "running" as const } : s.id === "intake" ? { ...s, status: "passed" as const } : s),
      };
      const r20Run = {
        ...baseRun,
        id: "fin-r20",
        status: "running" as const,
        currentStageId: "test" as const,
        activeAgentId: "agent-r20",
        previewEnv: null,
        stages: baseRun.stages.map(s => s.id === "test" ? { ...s, status: "running" as const } : s.id === "intake" ? { ...s, status: "passed" as const } : s),
      };
      const runsMap = (r17Orch as unknown as { runs: Map<string, typeof r17Run> }).runs;
      runsMap.set("fin-r17", r17Run);
      runsMap.set("fin-r20", r20Run);

      await r17Orch.previewAction({ runId: "fin-r17", action: "sync" });
      await r17Orch.previewAction({ runId: "fin-r17", action: "clean_verify" });
      const resynced = await r17Orch.previewAction({ runId: "fin-r17", action: "sync" });
      assert.equal(resynced.previewEnv?.cleanVmId, "paseo-verify-fin");
      await r17Orch.previewAction({ runId: "fin-r17", action: "release" });
      assert.ok(releasedLeases.includes("fin-r17:paseo-verify-fin"));

      const workerSync = r17Orch.runWorkerPreviewTool("agent-r20", "sync");
      const waitT = Date.now();
      while (!firstSyncHold && Date.now() - waitT < 5_000) await new Promise(r => setTimeout(r, 10));
      assert.ok(firstSyncHold);
      const releaseQueued = r17Orch.previewAction({ runId: "fin-r20", action: "release" });
      (firstSyncHold as () => void)();
      await assert.rejects(() => workerSync, /预览租约已变更/);
      const r20After = await releaseQueued;
      assert.equal(r20After.previewEnv?.status, "released");
      assert.ok(releasedLeases.includes("fin-r20:none"));
    } finally {
      await r17Orch.close();
    }
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("collectWorkspaceBundle excludes node_modules and Lume clean verify calls REST API", async () => {
  const repo = await mkdtemp(join(tmpdir(), "paseo-preview-bundle-"));
  const lumeCalls: string[] = [];
  const server = createServer((req, res) => {
    lumeCalls.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/run")) res.end(JSON.stringify({ vncUrl: "vnc://127.0.0.1:5901" }));
    else res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await execFileAsync("git", ["init"], { cwd: repo });
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "node_modules/pkg"), { recursive: true });
    await writeFile(join(repo, "src/index.ts"), "export const ok = true;\n");
    await writeFile(join(repo, "node_modules/pkg/index.js"), "module.exports = 1;\n");
    const bundle = await collectWorkspaceBundle(repo);
    assert.deepEqual(bundle.files, ["src/index.ts"]);

    const client = new FactoryPreviewClient({ now: () => "2026-12-16T14:40:00.000Z" });
    const settings = FactorySettingsSchema.parse({ lumeApiUrl: `http://127.0.0.1:${port}` });
    const run = createFactoryRun({
      id: "mac-1",
      workspaceId: "ws-1",
      workspaceName: "mac",
      projectName: "mac",
      cwd: repo,
      requirement: "clean verify",
    }, "2026-12-16T14:35:00.000Z");

    const outcome = await client.runLumeCleanVerify(settings, run);
    assert.equal(outcome.previewEnv.cleanVncUrl, "vnc://127.0.0.1:5901");
    await client.releaseLease(settings, { ...run, previewEnv: outcome.previewEnv });
    assert.ok(lumeCalls.includes("POST /lume/vms/clone"));
    assert.ok(lumeCalls.some(call => call.startsWith("DELETE /lume/vms/paseo-verify-")));
    await client.close();
  } finally {
    server.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("FactoryStore remains backward compatible with legacy runs and local-checks allows preview tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-preview-store-"));
  const file = join(dir, "factory-runs.json");
  try {
    const run = createFactoryRun({
      id: "legacy-1",
      workspaceId: "ws-1",
      workspaceName: "demo",
      projectName: "demo",
      cwd: dir,
      requirement: "legacy run",
    }, "2026-12-16T12:00:00.000Z");
    const legacyRecord = { ...run } as Record<string, unknown>;
    delete legacyRecord.envTarget;
    delete legacyRecord.previewEnv;
    delete legacyRecord.testReport;
    delete legacyRecord.releaseStatus;
    await writeFile(file, JSON.stringify([legacyRecord], null, 2));

    const store = new FactoryStore(file);
    const loaded = await store.load();
    assert.equal(store.storageWarning, null);
    assert.equal(loaded[0].envTarget, "auto");

    let updated = applyPreviewEnv(loaded[0], {
      target: "local",
      kind: "url",
      status: "ready",
      leaseId: "legacy-1",
      previewUrl: "http://127.0.0.1:41234",
      localLaunchTarget: null,
      cleanVmId: null,
      cleanVncUrl: null,
      hotReload: true,
      remoteHost: null,
      remoteBaseDir: null,
      composeFile: null,
      durationMs: 900,
      syncedAt: "2026-12-16T12:05:00.000Z",
      expiresAt: null,
      lastError: null,
    }, "2026-12-16T12:05:00.000Z");
    updated = applyTestReport(updated, {
      status: "passed",
      tier: "fast",
      passed: 12,
      failed: 0,
      skipped: 0,
      durationMs: 3200,
      summary: "all green",
      failedCases: [],
      consoleErrors: 0,
      http5xxCount: 0,
      reportUrl: "http://127.0.0.1:45555/reports/legacy-1/verify-fast.txt",
      videoUrl: null,
      updatedAt: "2026-12-16T12:06:00.000Z",
    }, "2026-12-16T12:06:00.000Z");
    updated = applyReleaseStatus(updated, {
      kind: "demo-url",
      url: "https://demo.lan",
      status: "live",
      deployedSha: "abcdef1234567890",
      targetSha: "abcdef1234567890",
      versionLabel: "abcdef1",
      pendingReleaseId: null,
      releaseHost: null,
      releaseBaseDir: null,
      releaseProjectSlug: null,
      healthUrl: null,
      shaField: null,
      durationMs: 6100,
      checkedAt: "2026-12-16T12:07:00.000Z",
      lastError: null,
    }, "2026-12-16T12:07:00.000Z");
    await store.save([updated]);

    const reloaded = await new FactoryStore(file).load();
    assert.equal(reloaded[0].previewEnv?.previewUrl, "http://127.0.0.1:41234");
    assert.equal(reloaded[0].testReport?.passed, 12);
    assert.equal(reloaded[0].releaseStatus?.status, "live");

    const baseChecks = {
      workspaceId: "ws-1",
      runId: "run-1",
      cwd: "/tmp",
      messageId: "msg-1",
      prompt: "test",
      requirement: "verify",
      current: () => true,
    };
    const syncOp = { kind: "tool" as const, toolName: "factory_preview_sync", args: {} };
    const statusOp = { kind: "tool" as const, toolName: "factory_preview_status", args: {} };
    assert.equal(factoryOperations({ ...baseChecks, stageId: "test" }, syncOp)?.length, 1);
    assert.equal(factoryOperations({ ...baseChecks, stageId: "deliver" }, syncOp), null);
    assert.equal(factoryOperations({ ...baseChecks, stageId: "deliver" }, statusOp)?.length, 1);
    assert.equal(factoryOperations({ ...baseChecks, stageId: "intake" }, statusOp), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
