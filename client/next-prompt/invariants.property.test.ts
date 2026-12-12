import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { PromptSuggestion } from "../../shared/next-prompt";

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

const { createPrefillController } = await import("./prefill").finally(() => loader.deregister());

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("N1 user-edited composer text is never overwritten or cleared across arbitrary suggestion traces", () => {
  const rng = createRng(0x4e700001);

  for (let trial = 0; trial < 40; trial++) {
    let prompt = "";
    let userOwnedText: string | null = null;
    let autoFill = rng() < 0.7;
    let tick = 1;
    let currentSuggestions: PromptSuggestion[] = [];

    const composer = {
      get prompt() {
        return prompt;
      },
      setPrompt(text: string) {
        prompt = text;
      },
    };
    const ctrl = createPrefillController((id) => (id === agentId ? composer : undefined));
    const agentId = "agent-1";

    for (let step = 0; step < 80; step++) {
      const action = Math.floor(rng() * 8);
      if (action === 0) {
        const text = `user draft ${trial}-${step}`;
        prompt = text;
        userOwnedText = text;
      } else if (action === 1) {
        prompt = "";
        userOwnedText = null;
      } else if (action === 2) {
        autoFill = !autoFill;
      } else if (action === 3) {
        const count = 1 + Math.floor(rng() * 3);
        currentSuggestions = Array.from({ length: count }, (_, i) => ({
          id: `s-${trial}-${step}-${i}`,
          label: `L${i}`,
          prompt: `suggestion-${trial}-${step}-${i}`,
        }));
        tick++;
        ctrl.handleState(
          {
            agentId,
            status: "ready",
            suggestions: currentSuggestions,
            updatedAt: `2026-07-15T00:00:${String(tick).padStart(2, "0")}Z`,
          },
          autoFill,
        );
      } else if (action === 4) {
        const status = (["loading", "idle", "error"] as const)[Math.floor(rng() * 3)]!;
        tick++;
        ctrl.handleState(
          {
            agentId,
            status,
            suggestions: [],
            updatedAt: `2026-07-15T00:00:${String(tick).padStart(2, "0")}Z`,
          },
          autoFill,
        );
        currentSuggestions = [];
      } else if (action === 5) {
        ctrl.pruneRemoved(new Set());
        currentSuggestions = [];
      } else if (action === 6) {
        ctrl.cycle(agentId, currentSuggestions);
      } else {
        ctrl.clearAndReset(agentId);
      }

      if (userOwnedText !== null) {
        assert.equal(
          prompt,
          userOwnedText,
          `user draft was clobbered on trial=${trial} step=${step} action=${action}`,
        );
      }
    }
  }
});

test("N2 unmodified prefill cycles modulo suggestions length and clears cleanly on non-ready transitions", () => {
  const rng = createRng(0x4e700002);

  for (let trial = 0; trial < 50; trial++) {
    let prompt = "";
    const composer = {
      get prompt() {
        return prompt;
      },
      setPrompt(text: string) {
        prompt = text;
      },
    };
    const ctrl = createPrefillController((id) => (id === "agent-cycle" ? composer : undefined));
    const count = 2 + Math.floor(rng() * 4);
    const suggestions: PromptSuggestion[] = Array.from({ length: count }, (_, i) => ({
      id: `opt-${trial}-${i}`,
      label: `opt-${i}`,
      prompt: `prompt-${trial}-${i}`,
    }));

    ctrl.handleState(
      {
        agentId: "agent-cycle",
        status: "ready",
        suggestions,
        updatedAt: `t-${trial}`,
      },
      true,
    );
    assert.equal(prompt, suggestions[0]!.prompt);

    for (let k = 1; k <= count * 2; k++) {
      const res = ctrl.cycle("agent-cycle", suggestions);
      assert.equal(res, "cycled");
      assert.equal(prompt, suggestions[k % count]!.prompt);
    }

    const terminal = (["loading", "idle", "error", "remove"] as const)[trial % 4]!;
    if (terminal === "remove") {
      ctrl.pruneRemoved(new Set());
    } else {
      ctrl.handleState(
        {
          agentId: "agent-cycle",
          status: terminal,
          suggestions: [],
          updatedAt: `t-${trial}-end`,
        },
        true,
      );
    }
    assert.equal(prompt, "");
  }
});
