import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { createBotAutonomy, evaluateBotToolAction } = await import("./autonomy");
const { BOT_DEFAULT_ACTIONS, botAutonomySchema } = await import("../../shared/bots");

test("automation allows only configured preview and internal controls, with universal red lines", () => {
  for (const mode of ["internal_autonomous", "custom", "report_only", "confirm_each_action"] as const) {
    const bot = { autonomy: botAutonomySchema.parse({ mode, allowedActions: ["factory_launch_preview", "factory_control_retry"] }) };
    for (const stopAt of [undefined, "pr", "merge"]) assert.ok(evaluateBotToolAction(bot, "factory_launch_autopilot", { stopAt }));
    assert.ok(evaluateBotToolAction(bot, "factory_launch_autopilot", { stopAt: "preview", autoMergePr: true }));
    assert.ok(evaluateBotToolAction(bot, "factory_deploy_staging", {}));
    assert.ok(evaluateBotToolAction(bot, "factory_archive_runs", {}));
    assert.ok(evaluateBotToolAction(bot, "factory_control", { action: "accept" }));
    assert.ok(evaluateBotToolAction(bot, "factory_control", { action: "resume" }));
    assert.equal(evaluateBotToolAction(bot, "factory_autopilot_status", {}), undefined);
    assert.equal(evaluateBotToolAction(bot, "factory_list_docker_envs", {}), undefined);
    const permitted = mode === "internal_autonomous" || mode === "custom";
    assert.equal(!evaluateBotToolAction(bot, "factory_launch_autopilot", { stopAt: "preview" }), permitted);
    assert.equal(!evaluateBotToolAction(bot, "factory_control", { action: "retry" }), permitted);
  }
});

test("only authorized automated launches get guidance about omitted stopAt", () => {
  const launch = "factory_launch_autopilot";
  const bot = { autonomy: botAutonomySchema.parse({ mode: "custom", allowedActions: ["factory_launch_preview"] }) };
  assert.match(evaluateBotToolAction(bot, launch, {})!, /显式传入 stopAt: "preview"/);
  assert.match(evaluateBotToolAction(bot, launch, {}, "schedule")!, /只读/);
  assert.match(evaluateBotToolAction(bot, launch, { autoMergePr: true })!, /禁止/);
  bot.autonomy.allowedActions = [];
  assert.match(evaluateBotToolAction(bot, launch, {})!, /未获/);
  bot.autonomy.mode = "report_only";
  assert.match(evaluateBotToolAction(bot, launch, {})!, /用户发起/);
});

test("manual turns bypass the guard without consuming queued notifications, and marks expire", () => {
  let now = 0;
  const turns = createBotAutonomy(() => now, 100);
  turns.markAutomatedTurn("agent", { botId: "bot", messageId: "notification-1" });
  turns.markAutomatedTurn("agent", { botId: "bot", messageId: "notification-2" });
  turns.beginTurn("agent", "manual-turn");
  turns.identifyTurn("agent", "manual-turn", "manual-message");
  assert.equal(turns.getAutomatedTurn("agent"), undefined);
  turns.beginTurn("agent", "robot-turn");
  turns.identifyTurn("agent", "robot-turn", "notification-2");
  assert.equal(turns.getAutomatedTurn("agent")?.messageId, "notification-2");
  turns.finishTurn("agent", "robot-turn");
  assert.equal(turns.getAutomatedTurn("agent")?.messageId, "notification-1");
  now = 100;
  assert.equal(turns.getAutomatedTurn("agent"), undefined);
});

test("automation queued after a manual turn starts cannot claim that turn", () => {
  const turns = createBotAutonomy();
  turns.beginTurn("agent", "manual");
  const schedule = { botId: "bot", messageId: "schedule", kind: "schedule" } as const;
  turns.markAutomatedTurn("agent", schedule);
  assert.equal(turns.getAutomatedTurn("agent"), undefined);
  turns.identifyTurn("agent", "manual", "user-input");
  assert.equal(turns.getAutomatedTurn("agent"), undefined);

  turns.finishTurn("agent", "manual");
  turns.beginTurn("agent", "scheduled");
  turns.identifyTurn("agent", "scheduled", schedule.messageId);
  assert.equal(turns.getAutomatedTurn("agent")?.turnId, "scheduled");
  turns.finishTurn("agent", "scheduled");
  assert.equal(turns.getAutomatedTurn("agent"), undefined);
});

test("scheduled inspection turns reject all factory write tools across every autonomy mode", () => {
  const expected = "定时巡检轮次仅允许只读查询，禁止发起或变更工厂任务。";
  for (const mode of ["internal_autonomous", "custom", "report_only", "confirm_each_action"] as const) {
    const bot = { autonomy: botAutonomySchema.parse({ mode, allowedActions: [...BOT_DEFAULT_ACTIONS] }) };
    assert.equal(evaluateBotToolAction(bot, "factory_autopilot_status", {}, "schedule"), undefined);
    assert.equal(evaluateBotToolAction(bot, "factory_list_docker_envs", {}, "schedule"), undefined);
    for (const stopAt of [undefined, "preview", "pr", "merge"]) {
      assert.equal(evaluateBotToolAction(bot, "factory_launch_autopilot", { stopAt }, "schedule"), expected);
    }
    assert.equal(evaluateBotToolAction(bot, "factory_launch_autopilot", { stopAt: "preview", autoMergePr: true }, "schedule"), expected);
    for (const action of ["retry", "resume", "change", "pause", "stop", "approve", "accept"]) {
      assert.equal(evaluateBotToolAction(bot, "factory_control", { action }, "schedule"), expected);
    }
    assert.equal(evaluateBotToolAction(bot, "factory_deploy_staging", {}, "schedule"), expected);
    assert.equal(evaluateBotToolAction(bot, "factory_archive_runs", {}, "schedule"), expected);
  }
});
