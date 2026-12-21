import type { ComposerInput, AgentId } from "./next-prompt/prefill";

interface WorkspaceElement {
  parentElement: WorkspaceElement | null;
  closest(selector: string): WorkspaceElement | null;
  querySelector(selector: string): WorkspaceElement | null;
  querySelectorAll(selector: string): ArrayLike<WorkspaceElement>;
  getBoundingClientRect(): { top: number; right: number; bottom: number; left: number; height: number };
  appendChild(child: WorkspaceElement): void;
  contains(node: unknown): boolean;
  ownerDocument: {
    defaultView: {
      innerHeight: number;
      ResizeObserver?: new (listener: () => void) => {
        observe(node: WorkspaceElement): void;
        disconnect(): void;
      };
      addEventListener(type: "resize", listener: () => void): void;
      removeEventListener(type: "resize", listener: () => void): void;
    };
    addEventListener(type: string, listener: (event: PickerEvent) => void, capture: boolean): void;
    removeEventListener(type: string, listener: (event: PickerEvent) => void, capture: boolean): void;
  };
}

export type TopicDock = { left: number; bottom: number; height: number; above: boolean; maxHeight: number; panelLeft: number };

export function dockTopicPicker(platform: string, view: unknown, update: (dock?: TopicDock) => void) {
  if (platform !== "web" || !view) return;
  const layer = view as WorkspaceElement;
  const origin = layer.parentElement;
  const row = origin?.closest('[data-testid="new-workspace-ref-picker-row"]');
  const viewport = layer.ownerDocument?.defaultView;
  if (!origin || !row || !viewport?.ResizeObserver) return;
  let root = row.parentElement;
  const selector = '[data-testid="new-workspace-import-session"]';
  while (root) {
    if (root.querySelector('[data-testid="new-workspace-header"]')) return;
    if (root.querySelector(selector)) break;
    root = root.parentElement;
  }
  if (!root || root.querySelectorAll(selector).length !== 1 ||
      root.querySelectorAll('[data-testid="new-workspace-ref-picker-row"]').length !== 1) return;
  const form = root;
  let button = form.querySelector(selector);
  const measure = () => {
    if (!button || !form.contains(button)) {
      const replacement = form.querySelector(selector);
      if (replacement) observer.observe(replacement);
      button = replacement;
    }
    if (!button) return update();
    const bounds = form.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const above = rect.top - 20;
    const below = viewport.innerHeight - rect.bottom - 20;
    const flip = below < 264 && above > below;
    const maxHeight = Math.floor(flip ? above : below);
    const x = rect.right + 10;
    if (!rect.height || rect.top < row.getBoundingClientRect().bottom ||
        bounds.right - x < 178 || maxHeight < 166) {
      update();
      return;
    }
    update({ left: x - bounds.left, bottom: bounds.bottom - rect.bottom, height: rect.height, above: flip,
      maxHeight, panelLeft: Math.min(0, bounds.right - x - 332) });
  };
  form.appendChild(layer);
  const observer = new viewport.ResizeObserver(measure);
  if (button) observer.observe(button);
  observer.observe(form);
  viewport.addEventListener("resize", measure);
  measure();
  return () => {
    observer.disconnect();
    viewport.removeEventListener("resize", measure);
    origin.appendChild(layer);
  };
}

type PickerEvent = {
  target: unknown; key: string; isComposing?: boolean; keyCode?: number; repeat?: boolean;
  preventDefault(): void; stopPropagation(): void;
};

export function bindTopicPicker(platform: string, view: unknown, close: (restoreFocus: boolean) => void,
  choose: (key: "ArrowDown" | "ArrowUp" | "Enter") => void) {
  if (platform !== "web" || !view) return;
  const layer = view as WorkspaceElement;
  const owner = layer.ownerDocument;
  const outside = (event: PickerEvent) => {
    if (!layer.contains(event.target)) close(false);
  };
  const keydown = (event: PickerEvent) => {
    if (!layer.contains(event.target) || event.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if ((key === "ArrowDown" || key === "ArrowUp" || key === "Enter") &&
        event.target === layer.querySelector("input")) {
      event.preventDefault();
      event.stopPropagation();
      if (key !== "Enter" || !event.repeat) choose(key);
    }
  };
  owner.addEventListener("pointerdown", outside, true);
  owner.addEventListener("focusin", outside, true);
  owner.addEventListener("keydown", keydown, true);
  return () => {
    owner.removeEventListener("pointerdown", outside, true);
    owner.removeEventListener("focusin", outside, true);
    owner.removeEventListener("keydown", keydown, true);
  };
}

interface TextField {
  readonly value: string;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly isConnected: boolean;
  readonly ownerDocument: { defaultView: { Event: new (name: string, options: { bubbles: boolean }) => unknown } };
  getClientRects(): { length: number };
  setRangeText(text: string, start: number, end: number, mode: "end"): void;
  dispatchEvent(event: unknown): void;
  focus(): void;
}

type CompositionListener = (event: { target: TextField }) => void;

interface InputRoot {
  querySelectorAll(selector: string): ArrayLike<TextField>;
  addEventListener(name: string, listener: CompositionListener, capture: boolean): void;
  removeEventListener(name: string, listener: CompositionListener, capture: boolean): void;
}

interface Anchor {
  closest?(selector: string): InputRoot | null;
}

export function createComposerInputs(Platform: { OS: string }) {
  if (Platform.OS !== "web") return undefined;

  const bindings = new Map<AgentId, Map<Anchor, InputRoot>>();
  const composing = new WeakSet<TextField>();

  function bind(agentId: AgentId, node: unknown) {
    const anchor = node as Anchor;
    const root = anchor.closest?.('[data-testid="message-input-root"]');
    if (!root) return;
    const start: CompositionListener = ({ target }) => composing.add(target);
    const end: CompositionListener = ({ target }) => composing.delete(target);
    root.addEventListener("compositionstart", start, true);
    root.addEventListener("compositionend", end, true);
    const anchors = bindings.get(agentId) ?? new Map<Anchor, InputRoot>();
    anchors.set(anchor, root);
    bindings.set(agentId, anchors);
    return () => {
      root.removeEventListener("compositionstart", start, true);
      root.removeEventListener("compositionend", end, true);
      anchors.delete(anchor);
      if (!anchors.size) bindings.delete(agentId);
    };
  }

  function get(agentId: AgentId): ComposerInput | undefined {
    const anchors = bindings.get(agentId);
    if (!anchors) return;
    const fields = new Set<TextField>();
    for (const root of anchors.values()) {
      for (const field of Array.from(root.querySelectorAll("textarea[data-composer-input]"))) {
        if (field.isConnected && field.getClientRects().length) fields.add(field);
      }
    }
    if (fields.size !== 1) return;
    const [field] = fields;
    const read = () => field.isConnected && !field.disabled && !field.readOnly && !composing.has(field)
      ? field.value : undefined;
    return {
      read,
      sync(previous, next) {
        if (read() !== previous) return;
        const { Event } = field.ownerDocument.defaultView;
        field.setRangeText(next, 0, previous.length, "end");
        if (field.value === next) field.dispatchEvent(new Event("input", { bubbles: true }));
      },
      focus() {
        if (read() !== undefined) field.focus();
      },
    };
  }

  return { bind, get };
}

const PROJECT_PICKER_OPTION_PREFIX = "new-workspace-project-picker-option-";
const PROJECT_PICKER_OPTION_SELECTOR = '[data-testid^="new-workspace-project-picker-option-"]';
const HIDDEN_BOT_PROJECT_ATTR = "data-paseo-plus-hidden-bot-project";

export interface HiddenBotProjectTarget {
  readonly hostId: string;
  readonly projectIds: ReadonlySet<string>;
  readonly rootPaths: ReadonlySet<string>;
}

interface PickerOptionElement {
  readonly childElementCount?: number;
  readonly textContent: string | null;
  readonly style: { display: string };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelectorAll(selector: string): ArrayLike<PickerOptionElement>;
}

interface PickerObserver {
  observe(target: unknown, options: { childList: boolean; subtree: boolean }): void;
  disconnect(): void;
}

interface PickerDocument {
  readonly body?: PickerOptionElement | null;
  readonly defaultView?: {
    readonly MutationObserver?: new (listener: () => void) => PickerObserver;
  } | null;
}

function normalizePickerPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/+$/, "");
}

function matchesHiddenBotProjectOption(element: PickerOptionElement, target: HiddenBotProjectTarget): boolean {
  const testId = element.getAttribute("data-testid") ?? "";
  if (!testId.startsWith(PROJECT_PICKER_OPTION_PREFIX)) return false;
  const viewKey = testId.slice(PROJECT_PICKER_OPTION_PREFIX.length);
  if (target.projectIds.size > 0 && viewKey.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(viewKey);
      if (Array.isArray(parsed)) {
        if (
          parsed.length === 2 &&
          parsed[0] === target.hostId &&
          typeof parsed[1] === "string" &&
          target.projectIds.has(parsed[1])
        ) {
          return true;
        }
        if (
          parsed.length >= 3 &&
          parsed[0] === "placement" &&
          parsed[1] === target.hostId &&
          typeof parsed[2] === "string" &&
          target.projectIds.has(parsed[2])
        ) {
          return true;
        }
      }
    } catch {
      // Non-JSON equivalence viewKey falls through to rootPath check below.
    }
  }
  if (target.rootPaths.size === 0) return false;
  const descendants = Array.from(element.querySelectorAll("*"));
  const leaves = descendants.length > 0
    ? descendants.filter((node) => (node.childElementCount ?? 0) === 0)
    : [element];
  for (const leaf of leaves) {
    const rawText = leaf.textContent?.trim();
    if (!rawText) continue;
    const normalized = normalizePickerPath(rawText);
    if (normalized && target.rootPaths.has(normalized)) {
      return true;
    }
  }
  return false;
}

export function hideNewWorkspaceBotProjects(
  platform: string,
  anchor: unknown,
  target: HiddenBotProjectTarget,
): (() => void) | undefined {
  if (platform !== "web" || !anchor) return;
  if (target.projectIds.size === 0 && target.rootPaths.size === 0) return;
  const owner = (anchor as { ownerDocument?: PickerDocument }).ownerDocument;
  const body = owner?.body;
  if (!body) return;
  const hidden = new Map<PickerOptionElement, string>();

  const restore = (element: PickerOptionElement, previousDisplay: string) => {
    element.style.display = previousDisplay;
    element.removeAttribute(HIDDEN_BOT_PROJECT_ATTR);
    hidden.delete(element);
  };

  const apply = () => {
    const matched = new Set<PickerOptionElement>();
    for (const option of Array.from(body.querySelectorAll(PROJECT_PICKER_OPTION_SELECTOR))) {
      if (!matchesHiddenBotProjectOption(option, target)) continue;
      matched.add(option);
      if (!hidden.has(option)) {
        hidden.set(option, option.style.display ?? "");
        option.style.display = "none";
        option.setAttribute(HIDDEN_BOT_PROJECT_ATTR, "1");
      }
    }
    for (const [element, previousDisplay] of hidden) {
      if (!matched.has(element)) {
        restore(element, previousDisplay);
      }
    }
  };

  apply();
  const MutationObserverCtor = owner.defaultView?.MutationObserver;
  const observer = MutationObserverCtor ? new MutationObserverCtor(apply) : null;
  observer?.observe(body, { childList: true, subtree: true });
  return () => {
    observer?.disconnect();
    for (const [element, previousDisplay] of [...hidden.entries()]) {
      restore(element, previousDisplay);
    }
  };
}
