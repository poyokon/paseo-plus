import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, test } from "node:test";
import type { FactoryPlan, FactoryRun, FactoryStartRunInput } from "../../shared/factory";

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
after(() => {
  loader.deregister();
});

const { FactoryRunSchema } = await import("../../shared/factory");
const { ConversationLaunches, conversationLaunchKey } = await import("./conversation-launch");

function makeInput(overrides: Partial<FactoryStartRunInput> = {}): FactoryStartRunInput {
  return {
    originAgentId: "agent-lead",
    originWorkspaceId: "ws-lead",
    projectId: "proj-1",
    requirement: "Add idempotent conversation launch key",
    ...overrides,
  };
}

function makePlan(overrides: Partial<FactoryPlan> = {}): FactoryPlan {
  return {
    summary: "Implement launch deduplication",
    executionKind: "git-code",
    impact: "server/factory",
    riskLevel: "low",
    steps: ["Add key builder", "Add in-flight map"],
    acceptance: ["Same key reuses pending promise", "Failed launch retries"],
    commands: ["node --test server/factory/conversation-launch.test.ts"],
    affectedAreas: ["server/factory/conversation-launch.ts"],
    questions: [
      {
        id: "q1",
        prompt: "Keep array order?",
        options: ["yes", "no"],
        recommended: "yes",
        tradeoff: "Preserves execution order semantics",
      },
    ],
    ...overrides,
  };
}

function makeRun(id: string): FactoryRun {
  return FactoryRunSchema.parse({
    id,
    projectId: "proj-1",
    projectName: "demo",
    workspaceId: "ws-lead",
    workspaceName: "Demo",
    cwd: "/tmp/demo",
    title: "Launch task",
    requirement: "Add idempotent conversation launch key",
    phase: "prepare",
    status: "running",
    originAgentId: "agent-lead",
    originWorkspaceId: "ws-lead",
    createdAt: "2026-12-17T10:00:00.000Z",
    updatedAt: "2026-12-17T10:00:00.000Z",
  });
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("conversationLaunchKey", () => {
  test("returns null unless both originAgentId and originWorkspaceId are non-empty", () => {
    assert.equal(conversationLaunchKey({ projectId: "proj-1", requirement: "req" }), null);
    assert.equal(
      conversationLaunchKey({ originAgentId: "agent-1", projectId: "proj-1", requirement: "req" }),
      null,
    );
    assert.equal(
      conversationLaunchKey({ originWorkspaceId: "ws-1", projectId: "proj-1", requirement: "req" }),
      null,
    );
    assert.equal(
      conversationLaunchKey({
        originAgentId: "   ",
        originWorkspaceId: "ws-1",
        sourceAgentId: "agent-1",
        workspaceId: "ws-1",
        projectId: "proj-1",
        requirement: "req",
      }),
      null,
    );
    assert.equal(
      conversationLaunchKey({
        originAgentId: "agent-1",
        originWorkspaceId: "   ",
        sourceAgentId: "agent-1",
        workspaceId: "ws-1",
        projectId: "proj-1",
        requirement: "req",
      }),
      null,
    );
  });

  test("produces deterministic sha256 hex and normalizes whitespace, empty optionals, and defaults", () => {
    const base = makeInput();
    const key1 = conversationLaunchKey(base);
    const key2 = conversationLaunchKey({
      originAgentId: "  agent-lead  ",
      originWorkspaceId: "  ws-lead ",
      sourceAgentId: " agent-lead ",
      projectId: " proj-1 ",
      projectIds: [],
      repoTargets: [],
      title: "   ",
      baseBranch: "  ",
      requirement: "  Add idempotent conversation launch key  ",
      executionKindHint: "git-code",
      autopilot: false,
      stopAt: "preview",
      skipPlanConfirm: true,
    });
    assert.ok(key1 && /^[0-9a-f]{64}$/.test(key1));
    assert.equal(key1, key2);
  });

  test("ignores object key order at top level and nested objects while ignoring undefined keys", () => {
    const a = conversationLaunchKey({
      originAgentId: "agent-lead",
      originWorkspaceId: "ws-lead",
      projectId: "proj-1",
      requirement: "Ship feature",
      title: "Feature",
      stopAt: "pr",
      autoMergePr: false,
      repoTargets: [
        {
          projectId: "proj-a",
          alias: "api",
          role: "backend",
          order: 0,
          baseBranch: "main",
          envTemplates: { B_URL: "http://b", A_URL: "http://a" },
        },
      ],
      approvedPlan: makePlan({
        questions: [
          {
            id: "q1",
            prompt: "Confirm?",
            options: ["yes", "no"],
            recommended: "yes",
            tradeoff: "low",
          },
        ],
      }),
    });

    const b = conversationLaunchKey({
      approvedPlan: {
        questions: [
          {
            tradeoff: "low",
            recommended: "yes",
            options: ["yes", "no"],
            prompt: "Confirm?",
            id: "q1",
          },
        ],
        affectedAreas: ["server/factory/conversation-launch.ts"],
        commands: ["node --test server/factory/conversation-launch.test.ts"],
        acceptance: ["Same key reuses pending promise", "Failed launch retries"],
        steps: ["Add key builder", "Add in-flight map"],
        riskLevel: "low",
        impact: "server/factory",
        executionKind: "git-code",
        summary: "Implement launch deduplication",
      },
      repoTargets: [
        {
          envTemplates: { A_URL: "http://a", B_URL: "http://b" },
          baseBranch: "main",
          order: 0,
          role: "backend",
          alias: "api",
          projectId: "proj-a",
        },
      ],
      autoMergePr: false,
      stopAt: "pr",
      title: "Feature",
      requirement: "Ship feature",
      projectId: "proj-1",
      previewEnvId: undefined,
      stagingEnvId: undefined,
      originWorkspaceId: "ws-lead",
      originAgentId: "agent-lead",
    });

    assert.ok(a);
    assert.equal(a, b);
  });

  test("preserves array order across projectIds, repoTargets, and plan lists", () => {
    const p1 = conversationLaunchKey(makeInput({ projectIds: ["p1", "p2"] }));
    const p2 = conversationLaunchKey(makeInput({ projectIds: ["p2", "p1"] }));
    assert.notEqual(p1, p2);

    const r1 = conversationLaunchKey(
      makeInput({
        repoTargets: [
          { projectId: "p1", alias: "a" },
          { projectId: "p2", alias: "b" },
        ],
      }),
    );
    const r2 = conversationLaunchKey(
      makeInput({
        repoTargets: [
          { projectId: "p2", alias: "b" },
          { projectId: "p1", alias: "a" },
        ],
      }),
    );
    assert.notEqual(r1, r2);

    const s1 = conversationLaunchKey(makeInput({ approvedPlan: makePlan({ steps: ["step-1", "step-2"] }) }));
    const s2 = conversationLaunchKey(makeInput({ approvedPlan: makePlan({ steps: ["step-2", "step-1"] }) }));
    assert.notEqual(s1, s2);

    const q1 = conversationLaunchKey(
      makeInput({
        approvedPlan: makePlan({
          questions: [{ id: "q1", prompt: "Pick", options: ["a", "b"] }],
        }),
      }),
    );
    const q2 = conversationLaunchKey(
      makeInput({
        approvedPlan: makePlan({
          questions: [{ id: "q1", prompt: "Pick", options: ["b", "a"] }],
        }),
      }),
    );
    assert.notEqual(q1, q2);
  });

  test("changes hash when any effective parameter changes", () => {
    const baseKey = conversationLaunchKey(makeInput());
    assert.ok(baseKey);

    const variants: Array<[string, FactoryStartRunInput]> = [
      ["originAgentId", makeInput({ originAgentId: "agent-other" })],
      ["originWorkspaceId", makeInput({ originWorkspaceId: "ws-other" })],
      ["sourceAgentId", makeInput({ sourceAgentId: "agent-delegate" })],
      ["projectId", makeInput({ projectId: "proj-2" })],
      ["projectIds", makeInput({ projectIds: ["proj-1", "proj-2"] })],
      ["projectGroupId", makeInput({ projectGroupId: "group-1" })],
      ["repoTargets", makeInput({ repoTargets: [{ projectId: "proj-1", role: "frontend" }] })],
      ["workspaceId", makeInput({ workspaceId: "ws-target" })],
      ["executionKindHint", makeInput({ executionKindHint: "ops-local" })],
      ["title", makeInput({ title: "Explicit title" })],
      ["requirement", makeInput({ requirement: "Different requirement" })],
      ["baseBranch", makeInput({ baseBranch: "release" })],
      ["previewEnvId string", makeInput({ previewEnvId: "env-preview-1" })],
      ["previewEnvId null", makeInput({ previewEnvId: null })],
      ["previewEnvId empty", makeInput({ previewEnvId: "" })],
      ["stagingEnvId string", makeInput({ stagingEnvId: "env-staging-1" })],
      ["stagingEnvId null", makeInput({ stagingEnvId: null })],
      ["autopilot", makeInput({ autopilot: true })],
      ["autoMergePr true", makeInput({ autoMergePr: true })],
      ["autoMergePr false", makeInput({ autoMergePr: false })],
      ["stopAt pr", makeInput({ stopAt: "pr" })],
      ["stopAt merge", makeInput({ stopAt: "merge" })],
      ["approvedPlan", makeInput({ approvedPlan: makePlan() })],
      ["skipPlanConfirm", makeInput({ skipPlanConfirm: false })],
    ];

    const seen = new Set<string>([baseKey]);
    for (const [label, variant] of variants) {
      const key = conversationLaunchKey(variant);
      assert.ok(key, `expected non-null key for ${label}`);
      assert.notEqual(key, baseKey, `expected ${label} to differ from base`);
      assert.equal(seen.has(key), false, `expected ${label} to produce distinct key`);
      seen.add(key);
    }
  });
});

describe("ConversationLaunches", () => {
  test("deduplicates concurrent launches for the same key and releases on completion", async () => {
    const launches = new ConversationLaunches();
    const key = conversationLaunchKey(makeInput());
    assert.ok(key);

    const deferred = createDeferred<FactoryRun>();
    let calls = 0;
    const p1 = launches.run(key, () => {
      calls += 1;
      return deferred.promise;
    });
    const p2 = launches.run(key, () => {
      calls += 1;
      return Promise.resolve(makeRun("run-duplicate"));
    });

    assert.equal(calls, 1);
    assert.equal(p1, p2);

    const run1 = makeRun("run-1");
    deferred.resolve(run1);
    assert.deepEqual(await Promise.all([p1, p2]), [run1, run1]);

    const run2 = makeRun("run-2");
    const afterDone = await launches.run(key, async () => {
      calls += 1;
      return run2;
    });
    assert.equal(calls, 2);
    assert.equal(afterDone, run2);
  });

  test("allows concurrent launches for different keys and for null key", async () => {
    const launches = new ConversationLaunches();
    const k1 = conversationLaunchKey(makeInput({ requirement: "task-1" }));
    const k2 = conversationLaunchKey(makeInput({ requirement: "task-2" }));
    assert.ok(k1 && k2 && k1 !== k2);

    const d1 = createDeferred<FactoryRun>();
    const d2 = createDeferred<FactoryRun>();
    let calls = 0;

    const p1 = launches.run(k1, () => {
      calls += 1;
      return d1.promise;
    });
    const p2 = launches.run(k2, () => {
      calls += 1;
      return d2.promise;
    });
    assert.equal(calls, 2);
    assert.notEqual(p1, p2);

    d1.resolve(makeRun("run-a"));
    d2.resolve(makeRun("run-b"));
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.id, "run-a");
    assert.equal(r2.id, "run-b");

    const dn1 = createDeferred<FactoryRun>();
    const dn2 = createDeferred<FactoryRun>();
    const pn1 = launches.run(null, () => {
      calls += 1;
      return dn1.promise;
    });
    const pn2 = launches.run(null, () => {
      calls += 1;
      return dn2.promise;
    });
    assert.equal(calls, 4);
    assert.notEqual(pn1, pn2);
    dn1.resolve(makeRun("run-null-1"));
    dn2.resolve(makeRun("run-null-2"));
    const [rn1, rn2] = await Promise.all([pn1, pn2]);
    assert.equal(rn1.id, "run-null-1");
    assert.equal(rn2.id, "run-null-2");
  });

  test("releases key in finally after async rejection or sync throw so retry succeeds", async () => {
    const launches = new ConversationLaunches();
    const key = conversationLaunchKey(makeInput());
    assert.ok(key);

    const deferred = createDeferred<FactoryRun>();
    let attempts = 0;
    const p1 = launches.run(key, () => {
      attempts += 1;
      return deferred.promise;
    });
    const p2 = launches.run(key, () => {
      attempts += 1;
      return Promise.resolve(makeRun("never"));
    });
    assert.equal(attempts, 1);
    assert.equal(p1, p2);

    deferred.reject(new Error("transient failure"));
    const retried = await p1.catch(async (error: unknown) => {
      assert.match(String(error), /transient failure/);
      return launches.run(key, async () => {
        attempts += 1;
        return makeRun("run-recovered");
      });
    });
    await assert.rejects(p2, /transient failure/);
    assert.equal(attempts, 2);
    assert.equal(retried.id, "run-recovered");

    await assert.rejects(
      launches.run(key, () => {
        attempts += 1;
        throw new Error("sync boom");
      }),
      /sync boom/,
    );
    const afterSync = await launches.run(key, async () => {
      attempts += 1;
      return makeRun("run-after-sync");
    });
    assert.equal(attempts, 4);
    assert.equal(afterSync.id, "run-after-sync");
  });
});
