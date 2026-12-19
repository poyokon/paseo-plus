import type { ComposerInput, PrefillComposerTarget } from "./next-prompt/prefill";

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

  const bindings = new WeakMap<PrefillComposerTarget, Map<Anchor, InputRoot>>();
  const composing = new WeakSet<TextField>();

  function bind(composer: PrefillComposerTarget, node: unknown) {
    const anchor = node as Anchor;
    const root = anchor.closest?.('[data-testid="message-input-root"]');
    if (!root) return;
    const start: CompositionListener = ({ target }) => composing.add(target);
    const end: CompositionListener = ({ target }) => composing.delete(target);
    root.addEventListener("compositionstart", start, true);
    root.addEventListener("compositionend", end, true);
    const anchors = bindings.get(composer) ?? new Map<Anchor, InputRoot>();
    anchors.set(anchor, root);
    bindings.set(composer, anchors);
    return () => {
      root.removeEventListener("compositionstart", start, true);
      root.removeEventListener("compositionend", end, true);
      anchors.delete(anchor);
      if (!anchors.size) bindings.delete(composer);
    };
  }

  function get(composer: PrefillComposerTarget): ComposerInput | undefined {
    const anchors = bindings.get(composer);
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
