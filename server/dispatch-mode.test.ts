import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
// @ts-expect-error Node executes this TypeScript file directly.
import { registerDispatchMode } from "./dispatch-mode.ts";

const profile = { name: "评审", provider: "antigravity", model: "gemini-4-neon", systemPrompt: "评审。禁转派。", modeId: "auto" };
const request = {
  config: { ...profile, title: "评审｜本地首审", thinkingOptionId: "high" },
  metadata: { existing: true },
};
function harness(profiles = [profile]) {
  const hooks = new Map<string, Function>();
  const remove = registerDispatchMode({
    addHook(name: string, fn: Function) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  } as unknown as PluginServerContext);
  let reads = 0;
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    agents: { ref: () => ({ refresh: async () => {
      reads++;
      return { agent: { currentModeId: "auto" } };
    } }) },
  };
  return {
    before: (patch: Record<string, unknown>) => hooks.get("agent.create.before")!(
      { request: { ...request, config: { ...request.config, ...patch } } }, { paseo }),
    after: (metadata: unknown) => hooks.get("agent.create.after")!(
      { agent: { id: "child", parentAgentId: "parent", metadata } }, { paseo }),
    reads: () => reads, hooks, remove,
  };
}

test("dispatch rejects conflicting explicit modes before provider launch", async () => {
  const h = harness();
  for (const modeId of ["default", "full-access", "plan"]) {
    await assert.rejects(h.before({ modeId }), /评审.*auto.*settings.modeId/);
  }
  await assert.rejects(harness([profile, profile]).before({}), /多个岗位/);
});

test("matching dispatch inherits Auto, preserves request fields and verifies the child", async () => {
  const h = harness();
  for (const modeId of [undefined, "auto"]) {
    const result = await h.before({ modeId });
    assert.deepEqual(result.config, request.config);
    assert.equal(result.metadata.existing, true);
    await h.after(result.metadata);
  }
  await h.after({});
  assert.equal(h.reads(), 2);
  h.remove();
  assert.equal(h.hooks.size, 0);
});

test("unrelated sessions are untouched and unrestricted permissions require explicit selection", async () => {
  const h = harness();
  for (const patch of [{ internal: true }, { title: "普通任务" }, { title: "工厂｜评审｜任务" },
    { provider: "other" }, { model: "other" }, { systemPrompt: "" }, { systemPrompt: "other" }]) {
    assert.equal(await h.before({ ...patch, modeId: "default" }), undefined);
  }
  await assert.rejects(harness([{ ...profile, modeId: "full-access" }]).before({ modeId: undefined }), /显式/);
});
