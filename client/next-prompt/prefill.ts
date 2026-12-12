import type { AgentSuggestionState, PromptSuggestion } from "../../shared/next-prompt";

export type AgentId = string;
export type NullableString = string | null;

export interface PrefillComposerTarget {
  readonly prompt: string;
  setPrompt(text: string): void;
}

export interface AgentPrefillState {
  appliedUpdatedAt: NullableString;
  activeIndex: number;
  lastFilledPrompt: NullableString;
}

export function createPrefillState(): AgentPrefillState {
  return {
    appliedUpdatedAt: null,
    activeIndex: 0,
    lastFilledPrompt: null,
  };
}

export function canReplaceComposerPrompt(
  composerPrompt: string,
  lastFilledPrompt: NullableString,
): boolean {
  return (
    composerPrompt.trim().length === 0 ||
    (lastFilledPrompt !== null && composerPrompt === lastFilledPrompt)
  );
}

export function clearUnmodifiedPrefill(
  prefill: AgentPrefillState | undefined,
  composer: PrefillComposerTarget | undefined,
): boolean {
  if (!prefill) {
    return false;
  }

  let cleared = false;
  if (
    prefill.lastFilledPrompt !== null &&
    composer !== undefined &&
    composer.prompt === prefill.lastFilledPrompt
  ) {
    composer.setPrompt("");
    cleared = true;
  }

  prefill.lastFilledPrompt = null;
  prefill.activeIndex = 0;
  return cleared;
}

export function applyReadyPrefill(
  prefill: AgentPrefillState,
  state: Pick<AgentSuggestionState, "updatedAt" | "suggestions">,
  autoFillEmptyComposer: boolean,
  composer: PrefillComposerTarget | undefined,
): boolean {
  if (prefill.appliedUpdatedAt === state.updatedAt) {
    if (prefill.activeIndex >= state.suggestions.length) {
      prefill.activeIndex = 0;
    }
    return false;
  }

  const previousFilledPrompt = prefill.lastFilledPrompt;
  prefill.appliedUpdatedAt = state.updatedAt;
  prefill.activeIndex = 0;
  prefill.lastFilledPrompt = null;

  const firstPrompt = state.suggestions[0]?.prompt;
  if (
    autoFillEmptyComposer &&
    composer !== undefined &&
    firstPrompt !== undefined &&
    canReplaceComposerPrompt(composer.prompt, previousFilledPrompt)
  ) {
    composer.setPrompt(firstPrompt);
    prefill.activeIndex = 0;
    prefill.lastFilledPrompt = firstPrompt;
    return true;
  }

  if (
    !autoFillEmptyComposer &&
    previousFilledPrompt !== null &&
    composer !== undefined &&
    composer.prompt === previousFilledPrompt
  ) {
    composer.setPrompt("");
  }

  return false;
}

export function cyclePrefillSuggestion(
  prefill: AgentPrefillState,
  suggestions: readonly PromptSuggestion[],
  composer: PrefillComposerTarget | undefined,
): "cycled" | "detached" | "noop" {
  if (suggestions.length < 2) {
    return "noop";
  }

  if (
    composer === undefined ||
    !canReplaceComposerPrompt(composer.prompt, prefill.lastFilledPrompt)
  ) {
    prefill.lastFilledPrompt = null;
    prefill.activeIndex = 0;
    return "detached";
  }

  const nextIndex = (prefill.activeIndex + 1) % suggestions.length;
  const nextPrompt = suggestions[nextIndex].prompt;
  composer.setPrompt(nextPrompt);
  prefill.activeIndex = nextIndex;
  prefill.lastFilledPrompt = nextPrompt;
  return "cycled";
}

export function createPrefillController(
  getComposer: (agentId: AgentId) => PrefillComposerTarget | undefined,
) {
  const states = new Map<AgentId, AgentPrefillState>();

  const get = (agentId: AgentId): AgentPrefillState | undefined => states.get(agentId);

  const ensure = (agentId: AgentId): AgentPrefillState => {
    const existing = states.get(agentId);
    if (existing) {
      return existing;
    }
    const created = createPrefillState();
    states.set(agentId, created);
    return created;
  };

  const clearAndReset = (agentId: AgentId): boolean =>
    clearUnmodifiedPrefill(states.get(agentId), getComposer(agentId));

  const resetFieldsOnly = (agentId: AgentId): void => {
    const existing = states.get(agentId);
    if (!existing) {
      return;
    }
    existing.lastFilledPrompt = null;
    existing.activeIndex = 0;
  };

  const handleState = (
    state: Pick<AgentSuggestionState, "agentId" | "status" | "updatedAt" | "suggestions">,
    autoFillEmptyComposer: boolean,
  ): "cleared" | "ready" => {
    if (
      state.status === "idle" ||
      state.status === "error" ||
      state.status === "loading" ||
      (state.status === "ready" && state.suggestions.length === 0)
    ) {
      const existing = states.get(state.agentId);
      clearUnmodifiedPrefill(existing, getComposer(state.agentId));
      if (existing && state.status !== "ready") {
        existing.appliedUpdatedAt = null;
      }
      return "cleared";
    }

    const prefill = ensure(state.agentId);
    applyReadyPrefill(prefill, state, autoFillEmptyComposer, getComposer(state.agentId));
    return "ready";
  };

  const pruneRemoved = (activeIds: ReadonlySet<AgentId>): void => {
    for (const agentId of Array.from(states.keys())) {
      if (!activeIds.has(agentId)) {
        clearUnmodifiedPrefill(states.get(agentId), getComposer(agentId));
        states.delete(agentId);
      }
    }
  };

  const cycle = (agentId: AgentId, suggestions: readonly PromptSuggestion[]) =>
    cyclePrefillSuggestion(ensure(agentId), suggestions, getComposer(agentId));

  const dispose = (): void => {
    states.clear();
  };

  return {
    get,
    ensure,
    clearAndReset,
    resetFieldsOnly,
    handleState,
    pruneRemoved,
    cycle,
    dispose,
  };
}
