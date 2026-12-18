import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { describe, test } from "node:test";
import type { StopAt } from "./conversation-policy";

const loader = registerLocalTs();

const { assertConversationDelivery, canAutoMerge, canOpenPr } = await import("./conversation-policy");
loader.deregister();

const STOP_AT_VALUES: readonly (StopAt | null | undefined)[] = [undefined, null, "preview", "pr", "merge"];
const OPTIONAL_BOOLEANS: readonly (boolean | undefined)[] = [undefined, false, true];

describe("canOpenPr matrix", () => {
  test("covers all stopAt x autopilot combinations", () => {
    for (const stopAt of STOP_AT_VALUES) {
      for (const autopilot of OPTIONAL_BOOLEANS) {
        const expected =
          stopAt !== undefined && stopAt !== null ? stopAt === "pr" || stopAt === "merge" : autopilot === true;
        assert.equal(
          canOpenPr({ stopAt, autopilot }),
          expected,
          `canOpenPr({ stopAt: ${String(stopAt)}, autopilot: ${String(autopilot)} })`,
        );
      }
    }
  });

  test("preserves legacy autopilot behavior when stopAt is undefined or null and fails closed on unknown stopAt", () => {
    assert.equal(canOpenPr({}), false);
    assert.equal(canOpenPr({ stopAt: null }), false);
    assert.equal(canOpenPr({ autopilot: false }), false);
    assert.equal(canOpenPr({ stopAt: null, autopilot: false }), false);
    assert.equal(canOpenPr({ autopilot: true }), true);
    assert.equal(canOpenPr({ stopAt: null, autopilot: true }), true);
    assert.equal(canOpenPr({ stopAt: "preview", autopilot: true }), false);
    assert.equal(canOpenPr({ stopAt: "pr", autopilot: false }), true);
    assert.equal(canOpenPr({ stopAt: "merge", autopilot: false }), true);
    assert.equal(canOpenPr({ stopAt: "invalid" as StopAt, autopilot: true }), false);
  });
});

describe("canAutoMerge matrix", () => {
  test("covers all stopAt x autopilot x autoMergePr x settingsEnabled combinations", () => {
    for (const stopAt of STOP_AT_VALUES) {
      for (const autopilot of OPTIONAL_BOOLEANS) {
        for (const autoMergePr of OPTIONAL_BOOLEANS) {
          for (const settingsEnabled of [false, true] as const) {
            const expected = settingsEnabled && stopAt === "merge" && autoMergePr !== false;
            assert.equal(
              canAutoMerge({ stopAt, autopilot, autoMergePr }, settingsEnabled),
              expected,
              `canAutoMerge({ stopAt: ${String(stopAt)}, autopilot: ${String(autopilot)}, autoMergePr: ${String(autoMergePr)} }, ${String(settingsEnabled)})`,
            );
          }
        }
      }
    }
  });

  test("fails closed when settings disabled, run opts out, or stopAt is invalid", () => {
    assert.equal(canAutoMerge({ stopAt: "merge" }, true), true);
    assert.equal(canAutoMerge({ stopAt: "merge" }, false), false);
    assert.equal(canAutoMerge({ stopAt: "merge", autoMergePr: false }, true), false);
    assert.equal(canAutoMerge({ stopAt: "pr", autopilot: true, autoMergePr: true }, true), false);
    assert.equal(canAutoMerge({ stopAt: "preview", autopilot: true, autoMergePr: true }, true), false);
    assert.equal(canAutoMerge({ autopilot: true }, true), false);
    assert.equal(canAutoMerge({ stopAt: null, autopilot: true }, true), false);
    assert.equal(canAutoMerge({ stopAt: null, autopilot: true, autoMergePr: true }, false), false);
    assert.equal(canAutoMerge({ autopilot: true, autoMergePr: false }, true), false);
    assert.equal(canAutoMerge({ stopAt: null, autopilot: true, autoMergePr: false }, true), false);
    assert.equal(canAutoMerge({ autopilot: false, autoMergePr: true }, true), false);
    assert.equal(canAutoMerge({ stopAt: null, autopilot: false, autoMergePr: true }, true), false);
    assert.equal(canAutoMerge({ stopAt: "invalid" as StopAt, autopilot: true, autoMergePr: true }, true), false);
  });
});

describe("assertConversationDelivery matrix", () => {
  const newPolicyModes = [
    "keep-branch",
    "complete-report",
    "push-pr",
    "merge-local",
    "",
    "unknown",
    "merge",
    " push-pr ",
    "KEEP-BRANCH",
  ] as const;

  test("enforces delivery matrix across preview, pr, and merge policies", () => {
    const allowedByPolicy: Record<StopAt, ReadonlySet<string>> = {
      preview: new Set(["keep-branch", "complete-report"]),
      pr: new Set(["keep-branch", "complete-report", "push-pr"]),
      merge: new Set(["keep-branch", "complete-report", "push-pr"]),
    };

    for (const stopAt of ["preview", "pr", "merge"] as const) {
      for (const mode of newPolicyModes) {
        if (allowedByPolicy[stopAt].has(mode)) {
          assert.doesNotThrow(
            () => assertConversationDelivery({ stopAt }, mode),
            `Expected stopAt=${stopAt} to allow mode=${JSON.stringify(mode)}`,
          );
        } else {
          assert.throws(
            () => assertConversationDelivery({ stopAt }, mode),
            (err: unknown) => err instanceof Error && err.message.includes(`stopAt=${stopAt}`),
            `Expected stopAt=${stopAt} to reject mode=${JSON.stringify(mode)}`,
          );
        }
      }
    }
  });

  test("returns specific error reasons for forbidden modes and invalid stopAt", () => {
    assert.throws(
      () => assertConversationDelivery({ stopAt: "preview" }, "merge-local"),
      /禁止本地直接合并.*merge-local/,
    );
    assert.throws(
      () => assertConversationDelivery({ stopAt: "pr" }, "merge-local"),
      /禁止本地直接合并.*merge-local/,
    );
    assert.throws(
      () => assertConversationDelivery({ stopAt: "merge" }, "merge-local"),
      /禁止本地直接合并.*merge-local/,
    );
    assert.throws(
      () => assertConversationDelivery({ stopAt: "preview" }, "push-pr"),
      /不允许推送 PR.*push-pr/,
    );
    assert.throws(
      () => assertConversationDelivery({ stopAt: "merge" }, "custom-mode"),
      /不支持的交付方式.*custom-mode/,
    );
    assert.throws(
      () => assertConversationDelivery({ stopAt: "invalid" as StopAt }, "keep-branch"),
      /无效的会话终止策略/,
    );
  });

  test("stays compatible with legacy runs where stopAt is undefined or null", () => {
    for (const mode of ["merge-local", "push-pr", "keep-branch", "complete-report"] as const) {
      assert.doesNotThrow(() => assertConversationDelivery({}, mode));
      assert.doesNotThrow(() => assertConversationDelivery({ stopAt: undefined }, mode));
      assert.doesNotThrow(() => assertConversationDelivery({ stopAt: null }, mode));
    }
  });

  test("conversation with missing stopAt uses the preview boundary", () => {
    for (const origin of [{ originAgentId: "agent" }, { originWorkspaceId: "workspace" }]) {
      const run = { ...origin, stopAt: null, autopilot: true };
      assert.equal(canOpenPr(run), false);
      assert.throws(() => assertConversationDelivery(run, "push-pr"), /stopAt=preview.*push-pr/);
      assert.throws(() => assertConversationDelivery(run, "merge-local"), /stopAt=preview.*merge-local/);
      assert.doesNotThrow(() => assertConversationDelivery(run, "keep-branch"));
    }
  });

  test("accepts richer structural run objects without external type coupling", () => {
    const run = {
      id: "run-1",
      title: "Supervisor closed loop",
      stopAt: "pr" as StopAt | null,
      autopilot: false,
      autoMergePr: true,
    };
    assert.equal(canOpenPr(run), true);
    assert.equal(canAutoMerge(run, true), false);
    assert.doesNotThrow(() => assertConversationDelivery(run, "push-pr"));
    assert.throws(() => assertConversationDelivery(run, "merge-local"));

    const legacyRun = {
      id: "run-legacy",
      title: "Legacy run",
      stopAt: null as StopAt | null,
      autopilot: true,
      autoMergePr: true,
    };
    assert.equal(canOpenPr(legacyRun), true);
    assert.equal(canAutoMerge(legacyRun, true), false);
    assert.doesNotThrow(() => assertConversationDelivery(legacyRun, "merge-local"));
  });
});
