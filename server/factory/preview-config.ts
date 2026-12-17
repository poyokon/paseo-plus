import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  FactoryEnvTargetSchema,
  type FactoryEnvTarget,
  type FactoryPreviewMode,
} from "../../shared/factory";

const PreviewSectionSchema = z.object({
  mode: z.enum(["hot", "compose", "local-app"]).default("hot"),
  composeFile: z.string().min(1).default("docker-compose.yml"),
  service: z.string().min(1).default("web"),
  port: z.number().int().min(1).max(65535).default(3000),
  healthPath: z.string().default("/"),
  readyTimeoutSec: z.number().int().min(5).max(300).default(45),
  devCommand: z.string().optional(),
  buildCommand: z.string().optional(),
  appBundlePath: z.string().optional(),
  syncExclude: z.array(z.string()).default([]),
});

const VerifySectionSchema = z.object({
  fastCommand: z.string().optional(),
  e2eCommand: z.string().optional(),
  visualCommand: z.string().optional(),
  cleanVmBase: z.string().default("base-macos"),
  cleanVmArtifact: z.string().optional(),
  timeoutSec: z.number().int().min(10).max(900).default(180),
});

const ReleaseSectionSchema = z.object({
  kind: z.enum(["demo-url", "download-url"]).default("demo-url"),
  url: z.string().optional(),
  healthUrl: z.string().optional(),
  shaField: z.string().default("commitSha"),
  promoteImage: z.boolean().default(false),
  imageName: z.string().optional(),
  registryHost: z.string().optional(),
  webhookUrl: z.string().optional(),
  projectName: z.string().optional(),
  composeFile: z.string().min(1).optional(),
  service: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  hostPort: z.number().int().min(1).max(65535).optional(),
  domain: z.string().optional(),
});

export const FactoryProjectConfigSchema = z.object({
  version: z.literal(1).default(1),
  target: FactoryEnvTargetSchema.default("auto"),
  preview: PreviewSectionSchema.optional(),
  verify: VerifySectionSchema.optional(),
  release: ReleaseSectionSchema.optional(),
});

export type FactoryProjectConfig = z.infer<typeof FactoryProjectConfigSchema>;

export type ResolvedPreviewPlan = {
  source: "config" | "detected" | "none";
  target: Exclude<FactoryEnvTarget, "auto">;
  hasPreviewServer: boolean;
  hasComposeFile: boolean;
  config: FactoryProjectConfig;
};

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function detectPackageManager(cwd: string): Promise<"pnpm" | "yarn" | "bun" | "npm"> {
  if (await fileExists(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (await fileExists(join(cwd, "yarn.lock"))) return "yarn";
  if (await fileExists(join(cwd, "bun.lock")) || await fileExists(join(cwd, "bun.lockb"))) return "bun";
  return "npm";
}

function buildScriptCommand(pm: "pnpm" | "yarn" | "bun" | "npm", scriptName: string, extraArgs = ""): string {
  const suffix = extraArgs ? (pm === "npm" ? ` -- ${extraArgs}` : ` ${extraArgs}`) : "";
  if (scriptName === "test" && pm === "npm" && !extraArgs) return "npm test";
  return `${pm} run ${scriptName}${suffix}`;
}

function inferDevPortAndArgs(
  scriptBody: string,
  bindHost: "127.0.0.1" | "0.0.0.0" = "127.0.0.1",
): { port: number; extraArgs: string } {
  const isRemote = bindHost === "0.0.0.0";
  if (/\b(?:vite|astro|nuxt|svelte-kit)\b/i.test(scriptBody)) {
    return {
      port: 5173,
      extraArgs: isRemote ? "--port ${PORT:-5173} --host 0.0.0.0" : "--port $PORT --host 127.0.0.1",
    };
  }
  if (/\bnext\b/i.test(scriptBody)) {
    return {
      port: 3000,
      extraArgs: isRemote ? "-p ${PORT:-3000} -H 0.0.0.0" : "-p $PORT -H 127.0.0.1",
    };
  }
  return { port: 3000, extraArgs: "" };
}

async function detectPackageJson(
  cwd: string,
  bindHost: "127.0.0.1" | "0.0.0.0" = "127.0.0.1",
): Promise<{
  devCommand?: string;
  port: number;
  fastCommand?: string;
  e2eCommand?: string;
} | null> {
  let raw: string;
  try {
    raw = await readFile(join(cwd, "package.json"), "utf8");
  } catch {
    return null;
  }
  let parsed: { scripts?: Record<string, string> };
  try {
    parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
  } catch {
    return null;
  }
  const scripts = parsed.scripts ?? {};
  const pm = await detectPackageManager(cwd);
  const devKey = scripts.dev ? "dev" : scripts.preview ? "preview" : scripts.start ? "start" : null;
  const inferred = devKey ? inferDevPortAndArgs(scripts[devKey] ?? "", bindHost) : { port: 3000, extraArgs: "" };
  const devCommand = devKey ? buildScriptCommand(pm, devKey, inferred.extraArgs) : undefined;
  const fastCommand = scripts.test ? buildScriptCommand(pm, "test") : scripts.check ? buildScriptCommand(pm, "check") : undefined;
  const e2eKey = scripts["test:e2e"] ? "test:e2e" : scripts.e2e ? "e2e" : null;
  const e2eCommand = e2eKey ? buildScriptCommand(pm, e2eKey) : undefined;
  if (!devCommand && !fastCommand && !e2eCommand) return null;
  return { devCommand, port: inferred.port, fastCommand, e2eCommand };
}

async function detectZeroConfig(
  cwd: string,
  preferredMode: FactoryPreviewMode,
): Promise<ResolvedPreviewPlan> {
  const hasComposeYaml = await fileExists(join(cwd, "compose.yaml"));
  const hasComposeYml = await fileExists(join(cwd, "compose.yml"));
  const hasDockerCompose = await fileExists(join(cwd, "docker-compose.yml"));
  const detectedComposeFile = hasComposeYaml
    ? "compose.yaml"
    : hasComposeYml
      ? "compose.yml"
      : hasDockerCompose
        ? "docker-compose.yml"
        : null;
  const hasCompose = detectedComposeFile !== null;
  const pkg = await detectPackageJson(cwd, preferredMode === "remote-docker" && hasCompose ? "0.0.0.0" : "127.0.0.1");

  if (preferredMode === "remote-docker" && detectedComposeFile) {
    return {
      source: "detected",
      target: "remote-docker",
      hasPreviewServer: true,
      hasComposeFile: true,
      config: FactoryProjectConfigSchema.parse({
        target: "remote-docker",
        preview: { mode: "hot", composeFile: detectedComposeFile, port: pkg?.port ?? 3000, devCommand: pkg?.devCommand },
        verify: pkg ? { fastCommand: pkg.fastCommand, e2eCommand: pkg.e2eCommand } : undefined,
      }),
    };
  }

  if (pkg) {
    return {
      source: "detected",
      target: "local",
      hasPreviewServer: Boolean(pkg.devCommand),
      hasComposeFile: hasCompose,
      config: FactoryProjectConfigSchema.parse({
        target: "local",
        preview: pkg.devCommand
          ? { mode: "hot", composeFile: detectedComposeFile ?? "docker-compose.yml", port: pkg.port, devCommand: pkg.devCommand }
          : undefined,
        verify: { fastCommand: pkg.fastCommand, e2eCommand: pkg.e2eCommand },
      }),
    };
  }

  if (detectedComposeFile) {
    return {
      source: "detected",
      target: preferredMode === "remote-docker" ? "remote-docker" : "local",
      hasPreviewServer: true,
      hasComposeFile: true,
      config: FactoryProjectConfigSchema.parse({
        target: preferredMode === "remote-docker" ? "remote-docker" : "local",
        preview: { mode: "compose", composeFile: detectedComposeFile },
      }),
    };
  }

  try {
    const entries = await readdir(cwd);
    if (entries.some(name => name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace")) || entries.includes("Package.swift")) {
      return {
        source: "detected",
        target: "mac-local",
        hasPreviewServer: false,
        hasComposeFile: false,
        config: FactoryProjectConfigSchema.parse({
          target: "mac-local",
          preview: { mode: "local-app", buildCommand: entries.includes("Package.swift") ? "swift build" : undefined },
          verify: entries.includes("Package.swift") ? { fastCommand: "swift test" } : undefined,
        }),
      };
    }
    if (entries.includes("pyproject.toml")) {
      return {
        source: "detected",
        target: "local",
        hasPreviewServer: false,
        hasComposeFile: false,
        config: FactoryProjectConfigSchema.parse({
          target: "local",
          verify: { fastCommand: "pytest" },
        }),
      };
    }
  } catch {
    return {
      source: "none",
      target: "local",
      hasPreviewServer: false,
      hasComposeFile: false,
      config: FactoryProjectConfigSchema.parse({ target: "local" }),
    };
  }

  return {
    source: "none",
    target: "local",
    hasPreviewServer: false,
    hasComposeFile: false,
    config: FactoryProjectConfigSchema.parse({ target: "local" }),
  };
}

export async function loadFactoryProjectConfig(
  cwd: string,
  overrideTarget: FactoryEnvTarget = "auto",
  preferredMode: FactoryPreviewMode = "local",
): Promise<ResolvedPreviewPlan> {
  const configPath = join(cwd, ".paseo-factory.json");
  let raw: string | null = null;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    raw = null;
  }
  const parsed = raw !== null ? FactoryProjectConfigSchema.parse(JSON.parse(raw)) : null;
  const explicit = overrideTarget !== "auto" ? overrideTarget : (parsed?.target ?? "auto");
  const effectivePreferredMode: FactoryPreviewMode =
    explicit === "remote-docker" ? "remote-docker" : explicit === "local" ? "local" : preferredMode;
  const detected = await detectZeroConfig(cwd, effectivePreferredMode);

  if (parsed !== null) {
    const resolved = explicit === "auto" ? detected.target : explicit;
    const mergedPreview = parsed.preview ?? detected.config.preview;
    const mergedVerify = parsed.verify ?? detected.config.verify;
    const mergedConfig: FactoryProjectConfig = {
      ...parsed,
      preview: mergedPreview,
      verify: mergedVerify,
    };
    const hasPreviewServer = parsed.preview
      ? Boolean(
          parsed.preview.devCommand ||
          parsed.preview.mode === "compose" ||
          parsed.preview.appBundlePath ||
          resolved === "remote-docker",
        )
      : detected.hasPreviewServer;
    const explicitCompose = parsed.release?.composeFile ?? parsed.preview?.composeFile;
    const hasComposeFile = explicitCompose
      ? await fileExists(join(cwd, explicitCompose))
      : detected.hasComposeFile;
    return {
      source: "config",
      target: resolved,
      hasPreviewServer,
      hasComposeFile,
      config: mergedConfig,
    };
  }
  if (overrideTarget !== "auto") {
    return {
      ...detected,
      target: overrideTarget,
    };
  }
  return detected;
}
