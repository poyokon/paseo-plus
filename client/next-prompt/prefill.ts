import type { AgentSuggestionState, PromptSuggestion } from "../../shared/next-prompt";

export type AgentId = string;
export type NullableString = string | null;

export interface PrefillComposerTarget {
  readonly prompt: string;
  setPrompt(text: string): void;
  insertText?(text: string): void;
  focus?(options?: { selection: { start: number; end: number } }): Promise<void>;
}

export interface ComposerInput {
  read(): string | undefined;
  sync(previous: string, next: string): void;
  focus(): void;
}

export interface AgentPrefillState {
  appliedUpdatedAt: NullableString;
  activeIndex: number;
  lastFilledPrompt: NullableString;
}

type Batch = Pick<AgentSuggestionState, "agentId" | "status" | "updatedAt" | "suggestions">;
type WriteResult = "written" | "detached" | "failed";

export function createPrefillController(
  getComposer: (agentId: AgentId) => PrefillComposerTarget | undefined,
  getInput?: (composer: PrefillComposerTarget) => ComposerInput | undefined,
) {
  const states = new Map<AgentId, AgentPrefillState>();
  const get = (agentId: AgentId) => states.get(agentId);

  const ensure = (agentId: AgentId): AgentPrefillState => {
    const existing = get(agentId);
    if (existing) return existing;
    const created = { appliedUpdatedAt: null, activeIndex: 0, lastFilledPrompt: null };
    states.set(agentId, created);
    return created;
  };

  const resetFieldsOnly = (agentId: AgentId): void => {
    const existing = get(agentId);
    if (!existing) return;
    existing.lastFilledPrompt = null;
    existing.activeIndex = 0;
  };

  const write = (
    agentId: AgentId,
    text: string,
    action: "auto" | "cycle" | "clear" | "select",
    beforeFocus?: () => void,
  ): WriteResult => {
    const expected = get(agentId)?.lastFilledPrompt;
    let input: ComposerInput | undefined;
    let current: PrefillComposerTarget | undefined;
    let insert = false;
    try {
      const composer = getComposer(agentId);
      if (!composer) return "failed";
      const previous = composer.prompt;
      input = getInput?.(composer);
      if (getInput && input?.read() !== previous) return "failed";

      const allowEmpty = action === "auto" || action === "select";
      if (previous !== expected && !(allowEmpty && previous === "")) {
        if (action !== "select") return "detached";
        insert = true;
      }
      if (insert) {
        if (!composer.insertText) return "failed";
        composer.insertText(text);
      } else {
        composer.setPrompt(text);
      }

      current = getComposer(agentId);
      if (!current) return "failed";
      const next = insert ? current.prompt : text;
      if (insert && (next === previous || !next.includes(text))) return "failed";
      if (current.prompt !== next && current.prompt !== previous) return "failed";
      if (input && previous !== next && input.read() === previous) {
        input.sync(previous, next);
        current = getComposer(agentId);
      }
      if (current?.prompt !== next || (input && input.read() !== next)) return "failed";
    } catch {
      return "failed";
    }

    if (action === "select" || action === "cycle") {
      beforeFocus?.();
      try {
        if (input) input.focus();
        else {
          const selection = { start: text.length, end: text.length };
          void current.focus?.(insert ? undefined : { selection }).catch(() => undefined);
        }
      } catch {
      }
    }
    return "written";
  };

  const clearAndReset = (agentId: AgentId): boolean => {
    if (get(agentId)?.lastFilledPrompt == null) return false;
    const result = write(agentId, "", "clear");
    if (result !== "failed") resetFieldsOnly(agentId);
    return result === "written";
  };

  const handleState = (state: Batch, autoFillEmptyComposer: boolean): "cleared" | "ready" => {
    const { agentId, updatedAt, suggestions } = state;
    const first = suggestions[0];
    if (state.status !== "ready" || !first) {
      clearAndReset(agentId);
      const existing = get(agentId);
      if (existing) existing.appliedUpdatedAt = null;
      return "cleared";
    }

    const prefill = ensure(agentId);
    if (prefill.appliedUpdatedAt === updatedAt) return "ready";
    if (!autoFillEmptyComposer) {
      clearAndReset(agentId);
      if (prefill.lastFilledPrompt === null) prefill.appliedUpdatedAt = updatedAt;
      return "ready";
    }

    const result = write(agentId, first.prompt, "auto");
    if (result !== "failed") {
      prefill.appliedUpdatedAt = updatedAt;
      prefill.activeIndex = 0;
      prefill.lastFilledPrompt = result === "written" ? first.prompt : null;
    }
    return "ready";
  };

  const pruneRemoved = (activeIds: ReadonlySet<AgentId>): void => {
    for (const agentId of states.keys()) {
      if (!activeIds.has(agentId)) {
        clearAndReset(agentId);
        states.delete(agentId);
      }
    }
  };

  const cycle = (agentId: AgentId, suggestions: readonly PromptSuggestion[]) => {
    const prefill = get(agentId);
    if (suggestions.length < 2 || prefill?.lastFilledPrompt == null) return "noop";
    const nextIndex = (prefill.activeIndex + 1) % suggestions.length;
    const nextPrompt = suggestions[nextIndex].prompt;
    const result = write(agentId, nextPrompt, "cycle");
    if (result === "detached") resetFieldsOnly(agentId);
    if (result !== "written") return result;
    prefill.activeIndex = nextIndex;
    prefill.lastFilledPrompt = nextPrompt;
    return "cycled";
  };

  const select = (agentId: AgentId, prompt: string, beforeFocus?: () => void): boolean => {
    return write(agentId, prompt, "select", () => {
      resetFieldsOnly(agentId);
      beforeFocus?.();
    }) === "written";
  };

  return {
    get,
    clearAndReset,
    resetFieldsOnly,
    handleState,
    pruneRemoved,
    cycle,
    select,
    dispose: () => states.clear(),
  };
}
