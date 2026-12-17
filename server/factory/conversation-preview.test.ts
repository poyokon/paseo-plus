import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type {
  FactoryCheckRun,
  FactoryDiff,
  FactoryPreview,
  FactorySettings,
  FactorySlot,
} from "../../shared/factory";
import type { HostChecksManager } from "./host-checks";
import type { PaseoApi } from "./profiles";
import type { FactoryToolHandlers } from "./tools";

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

const { DEFAULT_FACTORY_SETTINGS, FACTORY_SLOT_LABEL } = await import("../../shared/factory");
const { FactoryRunner } = await import("./runner");
const { FactoryStore } = await import("./store");
loader.deregister();

const SHA_BASE = "a".repeat(40);
const SHA_HEAD = "e".repeat(40);

function makeClock(start = "2026-12-17T10:00:00.000Z"): () => string {
  let ms = Date.parse(start);
  return () => {
    const iso = new Date(ms).toISOString();
    ms += 1000;
    return iso;
  };
}

function createOfflinePaseo(
  getHandlers: () => FactoryToolHandlers,
  origin: { agentId: string; workspaceId: string },
): PaseoApi {
  type SlotState = {
    id: string;
    provider: string;
    model: string;
    pendingTurn: Promise<{ status: string }>;
  };
  const slotAgents = new Map<string, SlotState>();

  const makeSlotHandle = (state: SlotState) => ({
    id: state.id,
    refresh: async () => ({
      agent: {
        id: state.id,
        provider: state.provider,
        model: state.model,
        status: "idle",
        archivedAt: null,
        lastError: null,
      },
      pendingPermissions: [],
    }),
    send: async () => undefined,
    waitForFinish: async () => state.pendingTurn,
    reload: async () => null,
  });

  return {
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            { id: "p-plan", name: "架构规划师", provider: "codex", model: "gpt-5-codex", modeId: "default", thinkingOptionId: "high" },
            { id: "p-build", name: "主程开发", provider: "codex", model: "gpt-5-codex", modeId: "default", thinkingOptionId: "medium" },
            { id: "p-review", name: "独立评审 QA", provider: "claude", model: "claude-opus-4", modeId: "default", thinkingOptionId: "high" },
          ],
        },
      }),
    },
    agents: {
      ref: (agentId: string) => {
        const slotState = slotAgents.get(agentId);
        if (slotState) return makeSlotHandle(slotState);
        if (agentId === origin.agentId) {
          return {
            id: agentId,
            refresh: async () => ({
              agent: {
                id: origin.agentId,
                workspaceId: origin.workspaceId,
                status: "idle",
                archivedAt: null,
                background: false,
                labels: {},
              },
              pendingPermissions: [],
            }),
            send: async () => undefined,
            waitForFinish: async () => ({ status: "idle" }),
            reload: async () => null,
          };
        }
        return {
          id: agentId,
          refresh: async () => null,
          send: async () => undefined,
          waitForFinish: async () => ({ status: "idle" }),
          reload: async () => null,
        };
      },
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options: {
            agentId: string;
            config: { provider: string };
            labels: Record<string, string>;
          }) => {
            const slot = options.labels[FACTORY_SLOT_LABEL] as FactorySlot;
            const [provider = "", ...modelParts] = options.config.provider.split("/");
            const pendingTurn = setImmediate().then(async () => {
              const handlers = getHandlers();
              if (slot === "builder") {
                await handlers.onRunChecks(options.agentId, { repoId: "backend", command: "npm test", withPreview: false });
                await handlers.onRunChecks(options.agentId, { repoId: "frontend", command: "npm test", withPreview: false });
                await handlers.onSubmitBuild(options.agentId, {
                  summary: "Built multi-repo",
                  changedFiles: ["backend/a.ts", "frontend/b.ts"],
                  commitSha: SHA_HEAD,
                });
              } else if (slot === "reviewer") {
                await handlers.onSubmitReview(options.agentId, {
                  verdict: "approved",
                  summary: "Approved",
                  blockers: [],
                  advisories: [],
                  unverified: [],
                  commitSha: SHA_HEAD,
                });
              }
              return { status: "idle" };
            });
            const state: SlotState = {
              id: options.agentId,
              provider,
              model: modelParts.join("/"),
              pendingTurn,
            };
            slotAgents.set(state.id, state);
            return makeSlotHandle(state);
          },
        },
      }),
    },
  } as unknown as PaseoApi;
}

function createOfflineHostChecks(clock: () => string): HostChecksManager {
  let checkSeq = 0;
  return {
    runHostCheck: async (opts: { command: string; repoId?: string; repoName?: string }): Promise<FactoryCheckRun> => {
      checkSeq += 1;
      return {
        id: `check-${checkSeq}`,
        command: opts.command,
        kind: "test",
        exitCode: 0,
        passed: 4,
        failed: 0,
        skipped: 0,
        durationMs: 40,
        summary: "4 passed, 0 failed",
        logUrl: `http://127.0.0.1:49999/logs/check-${checkSeq}`,
        at: clock(),
        source: "local-host",
        ...(opts.repoId ? { repoId: opts.repoId } : {}),
        ...(opts.repoName ? { repoName: opts.repoName } : {}),
      };
    },
    syncHybridPreview: async (): Promise<FactoryPreview> => ({
      status: "unavailable",
      source: "local-host",
      url: null,
      note: "offline test preview",
      updatedAt: clock(),
    }),
    releaseRunPreview: async () => undefined,
    collectWorktreeDiff: async (opts: { baseSha?: string | null }): Promise<FactoryDiff> => ({
      branch: "factory/multi",
      baseSha: opts.baseSha ?? null,
      stat: " 1 file changed, 1 insertion(+)",
      files: [{ path: "src/index.ts", status: "M", insertions: 1, deletions: 0 }],
      patch: "+export const ok = true;\n",
      truncated: false,
    }),
    close: async () => undefined,
  } as unknown as HostChecksManager;
}

test(
  "multi-repo onLaunchAutopilot without stopAt defaults to preview even with autoMergePr=true, blocks auto PR/merge/git push, and rejects manual push-pr/merge-local",
  { timeout: 10_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "factory-conv-preview-"));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const clock = makeClock();
    const execCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    let prOpenCalls = 0;
    let ciCalls = 0;
    let mergeCalls = 0;
    let deliverCalls = 0;

    let runner!: InstanceType<typeof FactoryRunner>;
    const paseo = createOfflinePaseo(() => runner.getToolHandlers(), {
      agentId: "sup-multi",
      workspaceId: "ws-chat-origin",
    });

    const settings: FactorySettings = {
      ...DEFAULT_FACTORY_SETTINGS,
      autoMergePr: true,
      projectGroups: [
        {
          id: "grp-2",
          name: "双仓组合",
          description: "",
          previewEnvId: null,
          stagingEnvId: null,
          notes: "",
          members: [
            { projectId: "proj-be", alias: "backend", role: "backend", order: 0, envTemplates: {} },
            { projectId: "proj-fe", alias: "frontend", role: "frontend", order: 1, envTemplates: {} },
          ],
        },
      ],
    };

    runner = new FactoryRunner({
      settings: async () => settings,
      store: new FactoryStore(join(dir, "runs.json")),
      conversationNotificationStorage: {
        read: async () => null,
        write: async () => undefined,
      },
      hostChecks: createOfflineHostChecks(clock),
      prepareInvestigation: async (input) => {
        const pid = input.projectId ?? "proj-be";
        return {
          projectId: pid,
          projectName: pid === "proj-be" ? "api" : "web",
          projectCwd: join(dir, "main", pid),
          workspaceId: `ws-inv-${pid}`,
          workspaceName: `${pid}-inv`,
          cwd: join(dir, "main", pid),
          isGitRepo: true,
          branch: "main",
          baseSha: SHA_BASE,
          worktreeIsolated: false,
          verificationCommands: ["npm test"],
        };
      },
      prepareWorktree: async (input) => ({
        projectId: input.projectId,
        projectName: input.projectId === "proj-be" ? "api" : "web",
        projectCwd: join(dir, "main", input.projectId),
        workspaceId: `ws-wt-${input.projectId}`,
        workspaceName: `${input.projectId}-wt`,
        cwd: join(dir, "wt", input.projectId),
        branch: input.branchNameOverride ?? "factory/multi",
        baseSha: SHA_BASE,
        ownershipToken: `tok-${input.projectId}`,
        verificationCommands: ["npm test"],
        warmup: { status: "skipped", reason: "no_node_modules", symlinkPath: null, targetPath: null, lockfile: null },
      }),
      exec: async (cmd, args) => {
        execCalls.push({ cmd, args: [...args] });
        if (cmd === "git" && args.includes("status") && args.includes("--porcelain")) {
          return { stdout: " M src/index.ts\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      openOrUpdatePr: async ({ run }) => {
        prOpenCalls += 1;
        return {
          platform: "github",
          prUrl: `https://github.com/org/repo/pull/${prOpenCalls}`,
          prNumber: prOpenCalls,
          branch: run.branch ?? "factory/multi",
          commitSha: SHA_HEAD,
        };
      },
      checkPrCiStatus: async () => {
        ciCalls += 1;
        return {
          state: "passed",
          passedCount: 1,
          failedChecks: [],
          pendingChecks: [],
          summary: "CI passed",
        };
      },
      mergePrAndCleanup: async (input) => {
        mergeCalls += 1;
        return {
          mode: "push-pr",
          targetBranch: "main",
          prUrl: input.prUrl,
          commitSha: SHA_HEAD,
          merged: true,
          worktreeCleaned: true,
          summary: "merged",
          at: clock(),
        };
      },
      deliver: async (input) => {
        deliverCalls += 1;
        return {
          mode: input.mode,
          targetBranch: input.run.branch,
          prUrl: null,
          commitSha: SHA_HEAD,
          worktreeCleaned: false,
          summary: `delivered:${input.mode}`,
          at: clock(),
        };
      },
      now: clock,
    });
    t.after(async () => {
      await runner.close();
    });

    const autopilot = runner.getToolHandlers().autopilot!;
    const launched = await autopilot.onLaunchAutopilot(
      {
        sourceAgentId: "sup-multi",
        workspaceId: "ws-chat-origin",
        projectGroupId: "grp-2",
        title: "Multi default preview",
        requirement: "Update backend and frontend without remote push",
        approvedPlan: {
          summary: "Multi preview plan",
          executionKind: "git-code",
          steps: ["Backend", "Frontend"],
          acceptance: ["Both repos checked"],
          commands: ["npm test"],
          affectedAreas: ["backend", "frontend"],
          questions: [],
        },
        autoMergePr: true,
      },
      paseo,
    );

    assert.equal(launched.stopAt, "preview");
    assert.equal(launched.originAgentId, "sup-multi");
    assert.equal(launched.originWorkspaceId, "ws-chat-origin");
    assert.equal(launched.repos.length, 2);

    await runner.waitForIdle(launched.id);
    const ready = await runner.getRun(launched.id);
    assert.ok(ready);
    assert.equal(ready.stopAt, "preview");
    assert.equal(ready.phase, "review");
    assert.equal(ready.status, "ready");
    assert.equal(ready.prUrl, null);
    assert.equal(ready.delivery, null);
    assert.deepEqual(
      ready.repos.map((repo) => ({ alias: repo.alias, prUrl: repo.prUrl, merged: repo.merged })),
      [
        { alias: "backend", prUrl: null, merged: false },
        { alias: "frontend", prUrl: null, merged: false },
      ],
    );
    assert.equal(prOpenCalls, 0);
    assert.equal(ciCalls, 0);
    assert.equal(mergeCalls, 0);
    assert.equal(deliverCalls, 0);
    assert.deepEqual(
      execCalls.filter((call) => call.cmd === "git" && call.args.includes("push")),
      [],
    );

    await assert.rejects(
      () =>
        runner.acceptRun(
          { runId: launched.id, expectedRevision: ready.revision, mode: "push-pr" },
          paseo,
        ),
      /stopAt=preview.*push-pr/,
    );
    await assert.rejects(
      () =>
        runner.acceptRun(
          { runId: launched.id, expectedRevision: ready.revision, mode: "merge-local" },
          paseo,
        ),
      /stopAt=preview.*merge-local/,
    );

    const afterReject = await runner.getRun(launched.id);
    assert.ok(afterReject);
    assert.equal(afterReject.phase, "review");
    assert.equal(afterReject.status, "ready");
    assert.equal(afterReject.revision, ready.revision);
    assert.equal(afterReject.prUrl, null);
    assert.equal(afterReject.delivery, null);
    assert.equal(prOpenCalls, 0);
    assert.equal(ciCalls, 0);
    assert.equal(mergeCalls, 0);
    assert.equal(deliverCalls, 0);
    assert.deepEqual(
      execCalls.filter((call) => call.cmd === "git" && call.args.includes("push")),
      [],
    );
  },
);
