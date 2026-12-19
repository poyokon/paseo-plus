import type { ComposerInput, PrefillComposerTarget } from "./next-prompt/prefill";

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
