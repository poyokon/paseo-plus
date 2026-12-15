import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import type { FingerprintSettingsValues as Values } from "../../shared/fingerprint";

const source = readFileSync(new URL("./settings-screen.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  fileName: "settings-screen.tsx",
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
});
const loadScreen = compileFunction(outputText, ["exports", "require"]);
const initial: Values = { pillMode: "mismatch", showDashboardBadges: true };
const remote: Values = { ...initial, pillMode: "off" };

type Control<T> = { value: T; disabled: boolean; onValueChange(value: T): void };

function mountSettings(save: (values: Values, revision: string) => Promise<boolean>) {
  let settings = { status: "ready", revision: "r1", values: initial, save };
  const state: unknown[] = [];
  let cursor = 0;
  let changed = false;
  function useState<T>(initialValue: T) {
    const index = cursor++;
    if (!(index in state)) state[index] = initialValue;
    return [state[index], (value: T) => {
      changed ||= !Object.is(state[index], value);
      state[index] = value;
    }];
  }

  let controls: { mode?: Control<Values["pillMode"]>; badges?: Control<boolean> } = {};
  function jsx(type: string, props: unknown) {
    if (type === "SettingsSelect") controls.mode = props as Control<Values["pillMode"]>;
    if (type === "SettingsSwitch") controls.badges = props as Control<boolean>;
  }
  const modules: Record<string, unknown> = {
    react: { useState },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { StyleSheet: { create: (styles: unknown) => styles } },
    "@getpaseo/plugin/client": { useSettings: () => settings, useRpc: () => undefined },
    "@getpaseo/plugin/client/ui": {
      SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", useToast: () => ({ error() {} }),
    },
    "../../shared/fingerprint": { DEFAULT_FINGERPRINT_SETTINGS: initial },
    "../ui/settings-page": {},
    "../ui/primitives": {},
  };
  const screen = {} as typeof import("./settings-screen");
  loadScreen(screen, (name: string) => modules[name]);
  const props = { theme: { colors: {} }, layout: {} } as Parameters<typeof screen.FingerprintSettingsScreen>[0];
  function render() {
    for (let pass = 0; pass < 10; pass++) {
      cursor = 0;
      changed = false;
      controls = {};
      screen.FingerprintSettingsScreen(props);
      if (changed) continue;
      const { mode, badges } = controls;
      assert.ok(mode && badges);
      return { mode, badges };
    }
    throw new Error("Settings render did not settle");
  }
  return {
    render,
    syncRemote() {
      settings = { ...settings, revision: "r2", values: remote };
      return render();
    },
  };
}

for (const remoteFirst of [true, false]) {
  const order = remoteFirst ? "remote revision first" : "save failure first";
  for (const failure of ["conflict", "exception"]) {
    test(`${failure}, ${order}: next badge edit preserves remote pill mode`, async () => {
      const writes: { values: Values; revision: string }[] = [];
      let finish!: () => void;
      const pending = new Promise<boolean>((resolve, reject) => {
        finish = () => failure === "conflict" ? resolve(false) : reject(new Error("offline"));
      });
      const page = mountSettings((values, revision) => {
        writes.push({ values, revision });
        return writes.length === 1 ? pending : Promise.resolve(true);
      });
      page.render().mode.onValueChange("always");
      assert.equal(page.render().mode.value, "always");
      assert.equal(page.render().badges.disabled, true);
      if (remoteFirst) assert.equal(page.syncRemote().mode.value, "off");
      finish();
      await pending.catch(() => false);
      if (!remoteFirst) {
        assert.equal(page.render().mode.value, initial.pillMode);
        page.syncRemote();
      }
      const { mode, badges } = page.render();
      assert.equal(mode.value, remote.pillMode);
      assert.equal(badges.disabled, false);
      badges.onValueChange(false);
      assert.deepEqual(writes, [
        { values: { ...initial, pillMode: "always" }, revision: "r1" },
        { values: { ...remote, showDashboardBadges: false }, revision: "r2" },
      ]);
    });
  }
}
