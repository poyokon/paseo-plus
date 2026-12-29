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

interface PromptEditorNode {
  readonly nodeType?: number;
  readonly nodeValue?: string | null;
  readonly textContent?: string | null;
  readonly childNodes?: ArrayLike<PromptEditorNode>;
  getAttribute?(name: string): string | null;
}

interface PromptEditorField extends PromptEditorNode {
  readonly isConnected: boolean;
  readonly isContentEditable?: boolean;
  readonly children?: ArrayLike<PromptEditorNode>;
  hasAttribute?(name: string): boolean;
  getClientRects(): { length: number };
  focus?(): void;
}

type EditableField =
  | { kind: "textarea"; element: TextField }
  | { kind: "prompt-editor"; element: PromptEditorField };

type CompositionListener = (event: { target: unknown }) => void;

interface InputRoot {
  querySelectorAll(selector: string): ArrayLike<unknown>;
  addEventListener(name: string, listener: CompositionListener, capture: boolean): void;
  removeEventListener(name: string, listener: CompositionListener, capture: boolean): void;
}

interface Anchor {
  closest?(selector: string): InputRoot | null;
}

function resolveCompositionTarget(target: unknown): object | null {
  if (!target || typeof target !== "object") return null;
  const candidate = target as {
    closest?: (selector: string) => object | null;
    parentElement?: { closest?: (selector: string) => object | null } | null;
  };
  return candidate.closest?.("[data-prompt-editor]")
    ?? candidate.parentElement?.closest?.("[data-prompt-editor]")
    ?? candidate;
}

function isPromptEditorEditable(editor: PromptEditorField): boolean {
  if (!editor.isConnected) return false;
  if (editor.getAttribute?.("aria-readonly") === "true") return false;
  const contentEditable = editor.getAttribute?.("contenteditable");
  if (contentEditable === "false") return false;
  if (typeof editor.isContentEditable === "boolean") return editor.isContentEditable;
  return contentEditable === "true" || contentEditable === "";
}

function readPromptNodeText(node: PromptEditorNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType !== undefined && node.nodeType !== 1) return "";
  const tokenSource = node.getAttribute?.("data-token-source");
  if (tokenSource != null) return tokenSource;
  if (node.childNodes) {
    let text = "";
    for (const child of Array.from(node.childNodes)) text += readPromptNodeText(child);
    return text;
  }
  return node.textContent ?? "";
}

function readPromptEditorText(editor: PromptEditorField): string {
  if (editor.hasAttribute?.("data-empty")) return "";
  if (editor.children && editor.children.length > 0) {
    return Array.from(editor.children, (child) => readPromptNodeText(child)).join("\n");
  }
  return (editor.textContent ?? "").replace(/\r\n?/g, "\n");
}

export function createComposerInputs(Platform: { OS: string }) {
  if (Platform.OS !== "web") return undefined;

  const bindings = new Map<AgentId, Map<Anchor, InputRoot>>();
  const composing = new WeakSet<object>();

  function bind(agentId: AgentId, node: unknown) {
    const anchor = node as Anchor;
    const root = anchor.closest?.('[data-testid="message-input-root"]');
    if (!root) return;
    const start: CompositionListener = ({ target }) => {
      const owner = resolveCompositionTarget(target);
      if (owner) composing.add(owner);
    };
    const end: CompositionListener = ({ target }) => {
      const owner = resolveCompositionTarget(target);
      if (owner) composing.delete(owner);
    };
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
    const fields = new Map<object, EditableField>();
    for (const root of anchors.values()) {
      for (const candidate of Array.from(root.querySelectorAll("textarea[data-composer-input]"))) {
        const field = candidate as TextField;
        if (field.isConnected && field.getClientRects().length) {
          fields.set(field, { kind: "textarea", element: field });
        }
      }
      for (const candidate of Array.from(root.querySelectorAll("[data-prompt-editor]"))) {
        const editor = candidate as PromptEditorField;
        if (editor.isConnected && editor.getClientRects().length) {
          fields.set(editor, { kind: "prompt-editor", element: editor });
        }
      }
    }
    if (fields.size !== 1) return;
    const [matched] = fields.values();
    if (matched.kind === "prompt-editor") {
      const editor = matched.element;
      const read = () => isPromptEditorEditable(editor) && !composing.has(editor)
        ? readPromptEditorText(editor) : undefined;
      return { read };
    }
    const field = matched.element;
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

const whalePath = "M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z";

type PickerStyle = { textContent: string | null; remove(): void };
interface PickerStyleDocument {
  createElement(tag: "style"): PickerStyle;
  head: { appendChild(style: PickerStyle): void };
}

export function installDeepSeekPickerIcon(platform: string, loadGlyphs?: () => Promise<{ id: string; path: string }[]>) {
  if (platform !== "web") return;
  const doc = (globalThis as { document?: PickerStyleDocument }).document;
  if (!doc?.head) return;

  const style = doc.createElement("style");
  function rule(id: string, path: string) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(id) || !/^[Mm][MmZzLlHhVvCcSsQqTtAaEe0-9., +\-]+$/.test(path)) return "";
    const bot = `:is([data-testid="model-provider-${id}"], [data-testid="model-provider-section-${id}"],
    [data-testid^="model-row-${id}-"]) svg:has(> path[d="M12 8V4H8"])`;
    return `
    @supports (d: path("M0 0")) {
      ${bot} > path[d="M12 8V4H8"] {
        d: path("${path}");
        fill: currentColor;
        fill: attr(stroke type(<color>), currentColor);
        fill-rule: evenodd;
        stroke: none;
      }
      ${bot} > :is(rect, path:not([d="M12 8V4H8"])) { display: none; }
    }`;
  }
  style.textContent = rule("dsh", whalePath);
  doc.head.appendChild(style);
  let disposed = false;
  void loadGlyphs?.().then(glyphs => {
    if (!disposed) style.textContent += glyphs.map(g => rule(g.id, g.path)).join("");
  }).catch(() => {});
  return () => { disposed = true; style.remove(); };
}
