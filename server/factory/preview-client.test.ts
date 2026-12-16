import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
const { collectWorkspaceBundle, FactoryPreviewClient } = await import("./preview-client");
const { loadFactoryProjectConfig } = await import("./preview-config");
const { buildReleaseComposeOverride, buildRemoteComposeOverride, defaultRemoteExec, parseRemoteDockerTarget } = await import("./remote-docker");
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

    const report = await client.runVerify(settings, { ...run, previewEnv: second }, "fast");
    assert.equal(report.status, "passed");
    assert.equal(report.passed, 6);
    assert.ok(report.reportUrl?.startsWith("http://127.0.0.1:"));
    const reportResp = await fetch(report.reportUrl!);
    assert.equal(reportResp.status, 200);
    assert.ok((await reportResp.text()).includes("6 passed"));

    const released = await client.releaseLease(settings, { ...run, previewEnv: second });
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
    },
  }));
  await writeFile(join(libRepo, "package.json"), JSON.stringify({ name: "pure-lib", scripts: { test: "node -v" } }));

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
    const release = await client.promoteRelease(settings, run, "abcdef1234567890");
    assert.equal(release.status, "live");
    assert.equal(release.url, "http://203.0.113.50:8080");
    assert.equal(release.versionLabel, "abcdef1");
    assert.ok(calls.some(item => item.includes('"$HOME/paseo-factory-releases/portal"')));
    assert.ok(calls.some(item => item.includes("docker compose -p 'paseo-demo-portal'")));
    assert.ok(!calls.some(item => item.includes("down -v")));

    const libRelease = await client.promoteRelease(
      settings,
      { ...run, id: "lib-1", cwd: libRepo, projectName: "pure-lib" },
      "abcdef1234567890",
    );
    assert.equal(libRelease.status, "unknown");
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
