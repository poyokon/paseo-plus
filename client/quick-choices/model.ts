import {
  formatChoicesSubmissionReply,
  formatSingleChoiceReply,
  type ChoicesAnswersMap,
  type NormalizedChoicesSpec,
  type NormalizedChoiceQuestion,
} from "../../shared/quick-choices";

export type QuickChoicesStorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
};

export type QuickChoicesPersistence = {
  read(key: string): string | null;
  write(key: string, value: string): void;
};

export type QuickChoicesInteractionState = {
  answers: ChoicesAnswersMap;
  otherOpen: Record<string, boolean>;
  submitting: boolean;
  pendingOptionKey: string | null;
  submittedSummary: string | null;
};

export type QuickChoicesSubmissionBuild =
  | { ok: true; reply: string; nextState: QuickChoicesInteractionState }
  | { ok: false };

export type QuickChoicesAnsweredCount = {
  answered: number;
  total: number;
};

const defaultMemoryStore = new Map<string, string>();

function isStorageLike(value: unknown): value is QuickChoicesStorageLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<QuickChoicesStorageLike>;
  return typeof candidate.getItem === "function" && typeof candidate.setItem === "function";
}

function resolvePlatformStorage(): QuickChoicesStorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: unknown }).localStorage;
    return isStorageLike(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function createQuickChoicesPersistence(
  storage?: QuickChoicesStorageLike | null,
  memory: Map<string, string> = new Map(),
): QuickChoicesPersistence {
  return {
    read(key: string): string | null {
      if (memory.has(key)) {
        return memory.get(key) ?? null;
      }
      const target = storage === undefined ? resolvePlatformStorage() : storage;
      if (!target) return null;
      try {
        const stored = target.getItem(key);
        if (typeof stored === "string" && stored.length > 0) {
          memory.set(key, stored);
          return stored;
        }
      } catch {
        return null;
      }
      return null;
    },
    write(key: string, value: string): void {
      memory.set(key, value);
      const target = storage === undefined ? resolvePlatformStorage() : storage;
      if (!target) return;
      try {
        target.setItem(key, value);
      } catch {
        return;
      }
    },
  };
}

const defaultPersistence = createQuickChoicesPersistence(undefined, defaultMemoryStore);

export function buildQuickChoicesStorageKey(
  agentId: string,
  messageId: string | undefined,
  timestamp: Date | number | string,
  fenceIndex: number,
): string {
  const scope = messageId ?? (timestamp instanceof Date ? timestamp.getTime() : timestamp);
  return `paseo-plus:quick-choices:${agentId}:${scope}:${fenceIndex}`;
}

export function readSubmittedChoice(
  key: string,
  persistence: QuickChoicesPersistence = defaultPersistence,
): string | null {
  return persistence.read(key);
}

export function writeSubmittedChoice(
  key: string,
  summary: string,
  persistence: QuickChoicesPersistence = defaultPersistence,
): void {
  persistence.write(key, summary);
}

export function resetDefaultQuickChoicesMemory(): void {
  defaultMemoryStore.clear();
}

export function createQuickChoicesState(
  submittedSummary: string | null = null,
): QuickChoicesInteractionState {
  return {
    answers: {},
    otherOpen: {},
    submitting: false,
    pendingOptionKey: null,
    submittedSummary,
  };
}

export function isImmediateSingleSelectSpec(spec: NormalizedChoicesSpec): boolean {
  return spec.questions.length === 1 && spec.questions[0]?.mode === "single";
}

function findQuestion(
  spec: NormalizedChoicesSpec,
  questionId: string,
): NormalizedChoiceQuestion | undefined {
  return spec.questions.find((question) => question.id === questionId);
}

export function toggleChoiceOption(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
  questionId: string,
  optionKey: string,
): QuickChoicesInteractionState {
  if (state.submitting || state.submittedSummary !== null) return state;
  const question = findQuestion(spec, questionId);
  if (!question) return state;
  if (!question.options.some((option) => option.key === optionKey)) return state;

  const existing = state.answers[questionId] ?? { selectedKeys: [] };
  const currentSet = new Set(existing.selectedKeys);

  let nextKeys: string[];
  if (question.mode === "single") {
    nextKeys = currentSet.size === 1 && currentSet.has(optionKey) ? [] : [optionKey];
  } else {
    if (currentSet.has(optionKey)) {
      currentSet.delete(optionKey);
    } else {
      currentSet.add(optionKey);
    }
    nextKeys = question.options
      .filter((option) => currentSet.has(option.key))
      .map((option) => option.key);
  }

  return {
    ...state,
    answers: {
      ...state.answers,
      [questionId]: {
        ...existing,
        selectedKeys: nextKeys,
      },
    },
  };
}

export function setChoiceOtherOpen(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
  questionId: string,
  open: boolean,
): QuickChoicesInteractionState {
  if (state.submitting || state.submittedSummary !== null) return state;
  const question = findQuestion(spec, questionId);
  if (!question || !question.allowOther) return state;
  if (Boolean(state.otherOpen[questionId]) === open) return state;
  return {
    ...state,
    otherOpen: {
      ...state.otherOpen,
      [questionId]: open,
    },
  };
}

export function setChoiceOtherText(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
  questionId: string,
  text: string,
): QuickChoicesInteractionState {
  if (state.submitting || state.submittedSummary !== null) return state;
  const question = findQuestion(spec, questionId);
  if (!question || !question.allowOther) return state;
  const existing = state.answers[questionId] ?? { selectedKeys: [] };
  return {
    ...state,
    answers: {
      ...state.answers,
      [questionId]: {
        ...existing,
        otherText: text,
      },
    },
  };
}

export function countAnsweredQuestions(
  spec: NormalizedChoicesSpec,
  answers: ChoicesAnswersMap,
): QuickChoicesAnsweredCount {
  let answered = 0;
  for (const question of spec.questions) {
    const answer = answers[question.id];
    if (!answer) continue;
    const validKeys = new Set(question.options.map((option) => option.key));
    const hasSelected = answer.selectedKeys.some((key) => validKeys.has(key));
    const hasOther = question.allowOther && (answer.otherText?.trim().length ?? 0) > 0;
    if (hasSelected || hasOther) {
      answered += 1;
    }
  }
  return { answered, total: spec.questions.length };
}

export function canSubmitQuickChoices(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
): boolean {
  if (state.submitting || state.submittedSummary !== null) return false;
  return formatChoicesSubmissionReply(spec, state.answers).length > 0;
}

export function canSubmitImmediateOther(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
): boolean {
  if (!isImmediateSingleSelectSpec(spec)) return false;
  if (state.submitting || state.submittedSummary !== null) return false;
  const question = spec.questions[0];
  if (!question || !question.allowOther) return false;
  return (state.answers[question.id]?.otherText?.trim().length ?? 0) > 0;
}

export function buildImmediateOptionSubmission(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
  optionKey: string,
): QuickChoicesSubmissionBuild {
  if (!isImmediateSingleSelectSpec(spec)) return { ok: false };
  if (state.submitting || state.submittedSummary !== null) return { ok: false };
  const question = spec.questions[0];
  if (!question) return { ok: false };
  const option = question.options.find((candidate) => candidate.key === optionKey);
  if (!option) return { ok: false };

  const reply = formatSingleChoiceReply(option);
  return {
    ok: true,
    reply,
    nextState: {
      ...state,
      submitting: true,
      pendingOptionKey: option.key,
      answers: {
        ...state.answers,
        [question.id]: {
          selectedKeys: [option.key],
          otherText: state.answers[question.id]?.otherText,
        },
      },
    },
  };
}

export function buildImmediateOtherSubmission(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
): QuickChoicesSubmissionBuild {
  if (!canSubmitImmediateOther(spec, state)) return { ok: false };
  const question = spec.questions[0];
  if (!question) return { ok: false };
  const otherText = state.answers[question.id]?.otherText?.trim() ?? "";
  const reply = formatChoicesSubmissionReply(spec, {
    [question.id]: { selectedKeys: [], otherText },
  });
  if (!reply) return { ok: false };
  return {
    ok: true,
    reply,
    nextState: {
      ...state,
      submitting: true,
      pendingOptionKey: null,
    },
  };
}

export function buildFormSubmission(
  spec: NormalizedChoicesSpec,
  state: QuickChoicesInteractionState,
): QuickChoicesSubmissionBuild {
  if (state.submitting || state.submittedSummary !== null) return { ok: false };
  const reply = formatChoicesSubmissionReply(spec, state.answers);
  if (!reply) return { ok: false };
  return {
    ok: true,
    reply,
    nextState: {
      ...state,
      submitting: true,
      pendingOptionKey: null,
    },
  };
}

export function completeQuickChoicesSubmission(
  state: QuickChoicesInteractionState,
  summary: string,
): QuickChoicesInteractionState {
  return {
    ...state,
    submitting: false,
    pendingOptionKey: null,
    submittedSummary: summary,
  };
}

export function failQuickChoicesSubmission(
  state: QuickChoicesInteractionState,
): QuickChoicesInteractionState {
  return {
    ...state,
    submitting: false,
    pendingOptionKey: null,
  };
}

export type QuickChoicesSendRunnerOptions = {
  storageKey: string;
  submission: QuickChoicesSubmissionBuild;
  inFlight: { current: boolean };
  applyState(updater: (current: QuickChoicesInteractionState) => QuickChoicesInteractionState): void;
  send(reply: string): Promise<void>;
  onError(message: string): void;
  persistence?: QuickChoicesPersistence;
};

export async function runQuickChoicesSubmission({
  storageKey,
  submission,
  inFlight,
  applyState,
  send,
  onError,
  persistence = defaultPersistence,
}: QuickChoicesSendRunnerOptions): Promise<boolean> {
  if (!submission.ok || inFlight.current) return false;
  inFlight.current = true;
  applyState(() => submission.nextState);
  try {
    await send(submission.reply);
    persistence.write(storageKey, submission.reply);
    applyState((current) => completeQuickChoicesSubmission(current, submission.reply));
    return true;
  } catch (error) {
    applyState((current) => failQuickChoicesSubmission(current));
    const message = error instanceof Error && error.message.trim().length > 0
      ? error.message
      : "发送选择失败，请重试";
    onError(message);
    return false;
  } finally {
    inFlight.current = false;
  }
}

export function formatRawChoicesFallbackMarkdown(code: string): string {
  const runs = code.match(/`+/g);
  const longest = runs ? Math.max(...runs.map((run) => run.length)) : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}choices\n${code}\n${fence}`;
}
