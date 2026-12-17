import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const { FactoryRemoteSettingsSchema } = await import("../../shared/factory");
const { loadFactoryProjectConfig } = await import("./preview-config");
const {
  RemoteDockerRuntime,
  buildReleaseComposeOverride,
  buildRemoteComposeOverride,
  clampReadyTimeoutSec,
  computeDependencyHash,
  isFakeIpAddress,
  isReachablePreviewStatus,
  normalizeDockerNetworkName,
  probeWildcardDomain,
} = await import("./remote-docker");

test.after(() => loader.deregister());

test("buildRemoteComposeOverride and buildReleaseComposeOverride inject external network safely and preserve defaults", () => {
  const defaultOverride = buildRemoteComposeOverride({
    slug: "demo-1",
    service: "web",
    port: 3000,
    mode: "hot",
    remoteRunDir: "/var/tmp/paseo-factory-runs/demo-1",
  });
  assert.match(defaultOverride, /ports: !override/);
  assert.match(defaultOverride, /"0:3000"/);
  assert.ok(!defaultOverride.includes("networks:"));
  assert.ok(!defaultOverride.includes("traefik.docker.network"));

  const sharedOverride = buildRemoteComposeOverride({
    slug: "lease-a",
    service: "web",
    port: 5173,
    mode: "compose",
    remoteRunDir: "/var/tmp/paseo-factory-runs/lease-a",
    previewDomain: "preview.example.local",
    networkName: "paseo-preview-shared",
  });
  assert.match(sharedOverride, /ports: !reset \[\]/);
  assert.match(sharedOverride, /traefik\.http\.routers\.paseo-lease-a\.rule=Host\(`lease-a\.preview\.example\.local`\)/);
  assert.match(sharedOverride, /traefik\.docker\.network=paseo-preview-shared/);
  assert.match(sharedOverride, /    networks:\n      default: \{\}\n      paseo-preview-shared: \{\}/);
  assert.match(sharedOverride, /\nnetworks:\n  paseo-preview-shared:\n    external: true\n$/);

  const portWithNetworkOverride = buildRemoteComposeOverride({
    slug: "lease-b",
    service: "api",
    port: 8000,
    mode: "compose",
    remoteRunDir: "/var/tmp/paseo-factory-runs/lease-b",
    networkName: "paseo_shared.net-1",
  });
  assert.match(portWithNetworkOverride, /ports: !override/);
  assert.match(portWithNetworkOverride, /paseo_shared\.net-1: \{\}/);
  assert.match(portWithNetworkOverride, /networks:\n  paseo_shared\.net-1:\n    external: true/);

  const releaseOverride = buildReleaseComposeOverride({
    slug: "app",
    service: "web",
    port: 3000,
    domain: "staging.example.local",
    networkName: "paseo-preview-shared",
  });
  assert.match(releaseOverride, /traefik\.docker\.network=paseo-preview-shared/);
  assert.match(releaseOverride, /networks:\n  paseo-preview-shared:\n    external: true/);

  assert.equal(normalizeDockerNetworkName("  paseo-preview-shared  "), "paseo-preview-shared");
  assert.equal(normalizeDockerNetworkName("   "), "");

  const invalidNames = [
    "-leading-dash",
    "bad space",
    "net:colon",
    "net\ninjected: true",
    "net;rm -rf /",
    "net'quote",
    ".leading-dot",
  ];
  for (const invalid of invalidNames) {
    assert.throws(() => normalizeDockerNetworkName(invalid), /非法字符/);
    assert.throws(
      () =>
        buildRemoteComposeOverride({
          slug: "bad",
          service: "web",
          port: 3000,
          mode: "compose",
          remoteRunDir: "/var/tmp/paseo-factory-runs/bad",
          networkName: invalid,
        }),
      /非法字符/,
    );
  }
});

test("preview-config zero-config detects compose.yaml and computeDependencyHash tracks compose.yaml changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-compose-yaml-"));
  const composeOnlyDir = join(root, "compose-only");
  const webComposeDir = join(root, "web-compose");
  await Promise.all([mkdir(composeOnlyDir), mkdir(webComposeDir)]);

  try {
    await writeFile(join(composeOnlyDir, "compose.yaml"), "services:\n  web:\n    image: nginx:alpine\n", "utf8");
    const composeOnlyLocalPlan = await loadFactoryProjectConfig(composeOnlyDir, "auto", "local");
    assert.equal(composeOnlyLocalPlan.source, "detected");
    assert.equal(composeOnlyLocalPlan.hasComposeFile, true);
    assert.equal(composeOnlyLocalPlan.config.preview?.composeFile, "compose.yaml");
    assert.equal(composeOnlyLocalPlan.config.preview?.mode, "compose");

    const composeOnlyRemotePlan = await loadFactoryProjectConfig(composeOnlyDir, "auto", "remote-docker");
    assert.equal(composeOnlyRemotePlan.source, "detected");
    assert.equal(composeOnlyRemotePlan.target, "remote-docker");
    assert.equal(composeOnlyRemotePlan.hasComposeFile, true);
    assert.equal(composeOnlyRemotePlan.config.preview?.composeFile, "compose.yaml");

    await writeFile(join(webComposeDir, "compose.yaml"), "services:\n  web:\n    image: node:22-alpine\n", "utf8");
    await writeFile(join(webComposeDir, "docker-compose.yml"), "services:\n  web:\n    image: node:20-alpine\n", "utf8");
    await writeFile(
      join(webComposeDir, "package.json"),
      JSON.stringify({ name: "demo", scripts: { dev: "vite" } }),
      "utf8",
    );
    const webPlan = await loadFactoryProjectConfig(webComposeDir, "auto", "remote-docker");
    assert.equal(webPlan.config.preview?.composeFile, "compose.yaml");
    assert.equal(webPlan.config.preview?.port, 5173);

    const hashA = await computeDependencyHash(composeOnlyDir, ["compose.yaml", "README.md"]);
    await writeFile(
      join(composeOnlyDir, "compose.yaml"),
      "services:\n  web:\n    image: nginx:1.27-alpine\n",
      "utf8",
    );
    const hashB = await computeDependencyHash(composeOnlyDir, ["compose.yaml", "README.md"]);
    assert.notEqual(hashA, hashB);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("RemoteDockerRuntime waitUntilReachable respects readyTimeoutSec beyond 20s and clamps bounds to 5..180s", async () => {
  assert.equal(clampReadyTimeoutSec(1), 5);
  assert.equal(clampReadyTimeoutSec(45), 45);
  assert.equal(clampReadyTimeoutSec(120), 120);
  assert.equal(clampReadyTimeoutSec(999), 180);
  assert.equal(clampReadyTimeoutSec(Number.NaN), 45);

  const root = await mkdtemp(join(tmpdir(), "paseo-ready-timeout-"));
  try {
    await writeFile(join(root, "compose.yaml"), "services:\n  api:\n    image: alpine\n", "utf8");
    await writeFile(
      join(root, ".paseo-factory.json"),
      JSON.stringify({
        version: 1,
        target: "remote-docker",
        preview: {
          mode: "compose",
          composeFile: "compose.yaml",
          service: "api",
          port: 8000,
          healthPath: "/health",
          readyTimeoutSec: 60,
        },
      }),
      "utf8",
    );
    const plan = await loadFactoryProjectConfig(root, "auto", "remote-docker");

    let clockMs = 1_000_000;
    const runtime = new RemoteDockerRuntime({
      now: () => "2026-12-17T08:00:00.000Z",
      nowMs: () => clockMs,
      pollIntervalMs: 1_000,
      sleep: async (ms) => {
        clockMs += ms;
      },
      execFile: async () => ({ stdout: "", stderr: "" }),
      fetch: async () => {
        const elapsedSec = (clockMs - 1_000_000) / 1000;
        if (elapsedSec < 26) {
          throw new Error("connection refused during migration");
        }
        return { ok: true, status: 200, text: async () => "ok" };
      },
    });

    const settings = FactoryRemoteSettingsSchema.parse({
      previewEnabled: true,
      previewRuntimeMode: "remote-docker",
      remoteDockerHost: "preview-host",
      remotePreviewDomain: "preview.example.local",
      remoteNetworkName: "paseo-preview-shared",
    });

    const synced = await runtime.sync(
      settings,
      { id: "slow-start-1", cwd: root, previewEnv: null },
      plan,
      { files: ["compose.yaml"], archiveBytes: Buffer.from("tar") },
    );
    assert.equal(synced.status, "ready");
    assert.equal(synced.previewUrl, "http://slow-start-1.preview.example.local");
    assert.equal((clockMs - 1_000_000) / 1000, 26);

    let timeoutClockMs = 2_000_000;
    const timeoutRuntime = new RemoteDockerRuntime({
      now: () => "2026-12-17T08:00:00.000Z",
      nowMs: () => timeoutClockMs,
      pollIntervalMs: 5_000,
      sleep: async (ms) => {
        timeoutClockMs += ms;
      },
      execFile: async () => ({ stdout: "", stderr: "" }),
      fetch: async () => {
        throw new Error("still starting");
      },
    });

    await assert.rejects(
      () =>
        timeoutRuntime.sync(
          settings,
          { id: "slow-timeout-1", cwd: root, previewEnv: null },
          plan,
          { files: ["compose.yaml"], archiveBytes: Buffer.from("tar") },
        ),
      /远端预览地址不可达/,
    );
    assert.equal((timeoutClockMs - 2_000_000) / 1000, 60);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probeWildcardDomain and RemoteDockerRuntime.probe detect matching DNS, Fake-IP, mismatch, and missing network", async () => {
  assert.equal(isFakeIpAddress("198.18.0.1"), true);
  assert.equal(isFakeIpAddress("198.19.255.254"), true);
  assert.equal(isFakeIpAddress("::ffff:198.18.42.9"), true);
  assert.equal(isFakeIpAddress("198.20.0.1"), false);
  assert.equal(isFakeIpAddress("203.0.113.10"), false);

  const matched = await probeWildcardDomain({
    domain: "preview.example.local",
    expectedHost: "203.0.113.10",
    probeLabel: "paseo-probe-test",
    lookup: async () => ["203.0.113.10"],
  });
  assert.deepEqual(matched.warnings, []);
  assert.equal(matched.summary, "DNS *.preview.example.local → 203.0.113.10");

  const fakeIp = await probeWildcardDomain({
    domain: "preview.example.local",
    expectedHost: "203.0.113.10",
    probeLabel: "paseo-probe-test",
    lookup: async () => ["198.18.0.42"],
  });
  assert.equal(fakeIp.warnings.length, 1);
  assert.match(fakeIp.warnings[0]!, /Fake-IP/);
  assert.match(fakeIp.warnings[0]!, /198\.18\.0\.0\/15/);

  const mismatch = await probeWildcardDomain({
    domain: "preview.example.local",
    expectedHost: "203.0.113.10",
    probeLabel: "paseo-probe-test",
    lookup: async () => ["203.0.113.99"],
  });
  assert.equal(mismatch.warnings.length, 1);
  assert.match(mismatch.warnings[0]!, /不匹配/);

  const failed = await probeWildcardDomain({
    domain: "preview.example.local",
    expectedHost: "203.0.113.10",
    probeLabel: "paseo-probe-test",
    lookup: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(failed.warnings.length, 1);
  assert.match(failed.warnings[0]!, /解析失败/);

  const runtime = new RemoteDockerRuntime({
    lookup: async () => ["198.18.12.34"],
    execFile: async (file, args) => {
      if (file === "ssh" && args[0] === "-G") {
        return { stdout: "hostname 203.0.113.10\n", stderr: "" };
      }
      if (file === "ssh" && args.some(arg => arg.includes("docker network inspect"))) {
        throw new Error("Error: No such network: paseo-preview-shared");
      }
      return { stdout: "28.0.1\n2.34.0\n", stderr: "" };
    },
  });

  const probe = await runtime.probe("preview-host", {
    previewDomain: "preview.example.local",
    networkName: "paseo-preview-shared",
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.warnings.length, 2);
  assert.ok(probe.warnings.some(item => item.includes("docker network create paseo-preview-shared")));
  assert.ok(probe.warnings.some(item => item.includes("198.18.0.0/15")));
});

test("isReachablePreviewStatus and RemoteDockerRuntime waitUntilReachable retry past Traefik 404 while allowing 401/403", async () => {
  for (const status of [200, 204, 301, 302, 399, 401, 403]) {
    assert.equal(isReachablePreviewStatus(status), true, `expected HTTP ${status} to be ready`);
  }
  for (const status of [0, 199, 400, 404, 405, 429, 500, 502, 503, 504]) {
    assert.equal(isReachablePreviewStatus(status), false, `expected HTTP ${status} not to be ready`);
  }

  const root = await mkdtemp(join(tmpdir(), "paseo-ready-status-"));
  try {
    await writeFile(join(root, "compose.yaml"), "services:\n  api:\n    image: alpine\n", "utf8");
    await writeFile(
      join(root, ".paseo-factory.json"),
      JSON.stringify({
        version: 1,
        target: "remote-docker",
        preview: {
          mode: "compose",
          composeFile: "compose.yaml",
          service: "api",
          port: 8000,
          healthPath: "/health/ready",
          readyTimeoutSec: 10,
        },
      }),
      "utf8",
    );
    const plan = await loadFactoryProjectConfig(root, "auto", "remote-docker");
    const settings = FactoryRemoteSettingsSchema.parse({
      previewEnabled: true,
      previewRuntimeMode: "remote-docker",
      remoteDockerHost: "preview-host",
      remotePreviewDomain: "preview.example.local",
      remoteNetworkName: "paseo-preview-shared",
    });

    const runWithStatuses = async (statuses: number[], runId: string) => {
      let clockMs = 1_000_000;
      let attempts = 0;
      const runtime = new RemoteDockerRuntime({
        now: () => "2026-12-17T08:15:00.000Z",
        nowMs: () => clockMs,
        pollIntervalMs: 1_000,
        sleep: async (ms) => {
          clockMs += ms;
        },
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => {
          const status = statuses[Math.min(attempts, statuses.length - 1)]!;
          attempts += 1;
          return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => (status === 404 ? "404 page not found\n" : ""),
          };
        },
      });
      const result = await runtime.sync(
        settings,
        { id: runId, cwd: root, previewEnv: null },
        plan,
        { files: ["compose.yaml"], archiveBytes: Buffer.from("tar") },
      );
      return { result, attempts };
    };

    const retried = await runWithStatuses([404, 404, 204], "retry-404");
    assert.equal(retried.result.status, "ready");
    assert.equal(retried.attempts, 3);

    const auth401 = await runWithStatuses([401], "auth-401");
    assert.equal(auth401.result.status, "ready");
    assert.equal(auth401.attempts, 1);

    const auth403 = await runWithStatuses([403], "auth-403");
    assert.equal(auth403.result.status, "ready");
    assert.equal(auth403.attempts, 1);

    await assert.rejects(() => runWithStatuses([404], "only-404"), /远端预览地址不可达/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verify-preview.sh probe_url_until_ready retries past 404 and accepts 200..399, 401, and 403", async () => {
  const scriptPath = fileURLToPath(
    new URL("../../skills/paseo-preview-onboarding/scripts/verify-preview.sh", import.meta.url),
  );
  await execFileAsync("/bin/sh", ["-n", scriptPath]);

  const scriptText = await readFile(scriptPath, "utf8");
  const match = scriptText.match(/^probe_url_until_ready\(\) \{[\s\S]*?^\}/m);
  assert.ok(match, "expected probe_url_until_ready() definition in verify-preview.sh");
  const probeFn = match[0];

  const root = await mkdtemp(join(tmpdir(), "paseo-verify-preview-probe-"));
  const stubBin = join(root, "bin");
  await mkdir(stubBin, { recursive: true });

  const stateFile = join(root, "state.txt");
  const curlStub = join(stubBin, "curl");
  const sleepStub = join(stubBin, "sleep");
  const dateStub = join(stubBin, "date");

  await writeFile(
    curlStub,
    [
      "#!/usr/bin/env sh",
      "idx=$(cat \"$STATE_FILE\" 2>/dev/null || printf '0')",
      "next=$(( idx + 1 ))",
      "printf '%s' \"$next\" > \"$STATE_FILE\"",
      "i=0",
      "last='000'",
      "for code in $FAKE_CODES; do",
      "  last=\"$code\"",
      "  if [ \"$i\" -eq \"$idx\" ]; then",
      "    printf '%s' \"$code\"",
      "    exit 0",
      "  fi",
      "  i=$(( i + 1 ))",
      "done",
      "printf '%s' \"$last\"",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    dateStub,
    [
      "#!/usr/bin/env sh",
      "t=$(cat \"$CLOCK_FILE\" 2>/dev/null || printf '100')",
      "printf '%s\\n' \"$t\"",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    sleepStub,
    [
      "#!/usr/bin/env sh",
      "t=$(cat \"$CLOCK_FILE\" 2>/dev/null || printf '100')",
      "printf '%s' \"$(( t + 1 ))\" > \"$CLOCK_FILE\"",
    ].join("\n") + "\n",
    "utf8",
  );
  await chmod(curlStub, 0o755);
  await chmod(dateStub, 0o755);
  await chmod(sleepStub, 0o755);

  const runProbe = async (codes: string, timeout = 5) => {
    const clockFile = join(root, "clock.txt");
    await writeFile(stateFile, "0", "utf8");
    await writeFile(clockFile, "100", "utf8");
    return execFileAsync("/bin/sh", ["-eu", "-c", `${probeFn}\nprobe_url_until_ready "http://lease.preview.local"`], {
      env: {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        STATE_FILE: stateFile,
        CLOCK_FILE: clockFile,
        FAKE_CODES: codes,
        HEALTH_PATH: "/health/ready",
        READY_TIMEOUT: String(timeout),
      },
    });
  };

  try {
    const retryRes = await runProbe("404 404 204");
    assert.equal(retryRes.stdout.trim(), "204");
    assert.equal((await readFile(stateFile, "utf8")).trim(), "3");

    const auth401 = await runProbe("401");
    assert.equal(auth401.stdout.trim(), "401");

    const auth403 = await runProbe("403");
    assert.equal(auth403.stdout.trim(), "403");

    await assert.rejects(
      () => runProbe("404", 2),
      (err: unknown) => {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        assert.match(stderr, /HTTP 200\.\.399, 401, or 403/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildRemoteComposeOverride injects extraEnv and networkAlias cleanly while keeping single-repo default unchanged", () => {
  const defaultSingle = buildRemoteComposeOverride({
    slug: "single-1",
    service: "web",
    port: 3000,
    mode: "compose",
    remoteRunDir: "/var/tmp/paseo-factory-runs/single-1",
    previewDomain: "preview.example.local",
    networkName: "paseo-preview-shared",
  });
  assert.ok(!defaultSingle.includes("environment:"), "single-repo default must not emit environment block");
  assert.ok(!defaultSingle.includes("aliases:"), "single-repo default must not emit aliases block");
  assert.match(defaultSingle, /    networks:\n      default: \{\}\n      paseo-preview-shared: \{\}/);

  const multiRepoOverride = buildRemoteComposeOverride({
    slug: "run-1-frontend",
    service: "web",
    port: 5173,
    mode: "compose",
    remoteRunDir: "/var/tmp/paseo-factory-runs/run-1-frontend",
    previewDomain: "preview.example.local",
    networkName: "paseo-preview-shared",
    networkAlias: "paseo-run-1-frontend",
    extraEnv: {
      VITE_API_BASE_URL: "http://run-1-backend.preview.example.local",
      PASEO_PEER_BACKEND_URL: "http://run-1-backend.preview.example.local",
      "BAD-KEY": "ignored",
      NEWLINE_INJECT: "ok\nevil: true",
    },
  });
  assert.match(
    multiRepoOverride,
    /    environment:\n      PASEO_PEER_BACKEND_URL: "http:\/\/run-1-backend\.preview\.example\.local"\n      VITE_API_BASE_URL: "http:\/\/run-1-backend\.preview\.example\.local"\n/,
  );
  assert.ok(!multiRepoOverride.includes("BAD-KEY"));
  assert.ok(!multiRepoOverride.includes("NEWLINE_INJECT"));
  assert.match(
    multiRepoOverride,
    /    networks:\n      default: \{\}\n      paseo-preview-shared:\n        aliases:\n          - paseo-run-1-frontend\n/,
  );
  assert.match(multiRepoOverride, /\nnetworks:\n  paseo-preview-shared:\n    external: true\n$/);
});

test("RemoteDockerRuntime.sync triggers compose rebuild when extraEnv changes in hot mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-extra-env-rebuild-"));
  try {
    await writeFile(join(root, "compose.yaml"), "services:\n  web:\n    image: node:22-alpine\n", "utf8");
    await writeFile(
      join(root, ".paseo-factory.json"),
      JSON.stringify({
        version: 1,
        target: "remote-docker",
        preview: {
          mode: "hot",
          composeFile: "compose.yaml",
          service: "web",
          port: 5173,
          healthPath: "/",
          readyTimeoutSec: 15,
        },
      }),
      "utf8",
    );
    const plan = await loadFactoryProjectConfig(root, "auto", "remote-docker");
    const settings = FactoryRemoteSettingsSchema.parse({
      previewEnabled: true,
      previewRuntimeMode: "remote-docker",
      remoteDockerHost: "preview-host",
      remotePreviewDomain: "preview.example.local",
      remoteNetworkName: "paseo-preview-shared",
    });

    const composeUpCommands: string[] = [];
    const uploadedOverrides: string[] = [];

    const runtime = new RemoteDockerRuntime({
      now: () => "2026-12-17T08:30:00.000Z",
      execFile: async (_file, args, options) => {
        const remoteCmd = args.at(-1) ?? "";
        if (remoteCmd.includes("compose.paseo.override.yml") && remoteCmd.startsWith("cat >")) {
          uploadedOverrides.push(options?.input?.toString("utf8") ?? "");
        }
        if (remoteCmd.includes("docker compose") && remoteCmd.includes("up -d --build")) {
          composeUpCommands.push(remoteCmd);
        }
        return { stdout: "", stderr: "" };
      },
      fetch: async () => ({ ok: true, status: 200, text: async () => "ok" }),
    });

    const first = await runtime.sync(
      settings,
      { id: "run-fe-1", cwd: root, previewEnv: null },
      plan,
      {
        files: ["compose.yaml"],
        archiveBytes: Buffer.from("tar"),
        networkAlias: "paseo-run-fe-1",
        extraEnv: {
          VITE_API_BASE_URL: "http://be-v1.preview.example.local",
          PASEO_PEER_BACKEND_URL: "http://be-v1.preview.example.local",
        },
      },
    );
    assert.equal(first.status, "ready");
    assert.equal(composeUpCommands.length, 1, "initial sync must build and start compose stack");
    assert.match(uploadedOverrides[0] ?? "", /VITE_API_BASE_URL: "http:\/\/be-v1\.preview\.example\.local"/);

    // Same files and same extraEnv in hot mode -> no compose rebuild
    const second = await runtime.sync(
      settings,
      { id: "run-fe-1", cwd: root, previewEnv: first },
      plan,
      {
        files: ["compose.yaml"],
        archiveBytes: Buffer.from("tar"),
        networkAlias: "paseo-run-fe-1",
        extraEnv: {
          VITE_API_BASE_URL: "http://be-v1.preview.example.local",
          PASEO_PEER_BACKEND_URL: "http://be-v1.preview.example.local",
        },
      },
    );
    assert.equal(second.status, "ready");
    assert.equal(composeUpCommands.length, 1, "unchanged extraEnv in hot mode should skip compose rebuild");

    // Upstream backend preview URL changed -> extraEnv hash changes -> must trigger compose rebuild
    const third = await runtime.sync(
      settings,
      { id: "run-fe-1", cwd: root, previewEnv: second },
      plan,
      {
        files: ["compose.yaml"],
        archiveBytes: Buffer.from("tar"),
        networkAlias: "paseo-run-fe-1",
        extraEnv: {
          VITE_API_BASE_URL: "http://be-v2.preview.example.local",
          PASEO_PEER_BACKEND_URL: "http://be-v2.preview.example.local",
        },
      },
    );
    assert.equal(third.status, "ready");
    assert.equal(composeUpCommands.length, 2, "changed extraEnv must trigger compose rebuild");
    assert.match(uploadedOverrides[2] ?? "", /VITE_API_BASE_URL: "http:\/\/be-v2\.preview\.example\.local"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
