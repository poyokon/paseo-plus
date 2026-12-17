import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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

const { FactorySettingsSchema } = await import("../../shared/factory");
const { loadFactoryProjectConfig } = await import("./preview-config");
const {
  RemoteDockerRuntime,
  buildReleaseComposeOverride,
  buildRemoteComposeOverride,
  clampReadyTimeoutSec,
  computeDependencyHash,
  isFakeIpAddress,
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

    const settings = FactorySettingsSchema.parse({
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
