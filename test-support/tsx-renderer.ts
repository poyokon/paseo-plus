import { readFileSync } from "node:fs";
import { compileFunction } from "node:vm";
import ts from "typescript";

type ModLoader = (exports: Record<string, unknown>, req: (id: string) => unknown) => unknown;
export const compileTsx = (file: URL, globals: Record<string, unknown> = {}): ModLoader =>
  compileFunction(
    ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file.pathname,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    ["exports", "require"],
    { contextExtensions: [globals] },
  ) as ModLoader;

export type VNode = { type: unknown; props: Record<string, unknown>; key: string | null };
type LayoutEffect = { deps?: readonly unknown[]; cleanup?: () => void };
type HookBucket = { effects: LayoutEffect[]; states: unknown[]; memos: { deps?: readonly unknown[]; value: unknown }[]; refs: { current: unknown }[] };
const FRAGMENT = Symbol("Fragment");
export const isVNode = (v: unknown): v is VNode => typeof v === "object" && v !== null && "type" in v && "props" in v;

export function createRenderer(commit?: (tree: unknown) => void) {
  const buckets = new Map<string, HookBucket>();
  const layoutEffects: (() => void)[] = [];
  let effectIndex = 0;
  let nextId = 0;
  let path = "root", sIdx = 0, mIdx = 0, rIdx = 0, rootEl: VNode | null = null;
  const bucket = (p: string) => buckets.get(p) ?? (buckets.set(p, { effects: [], states: [], memos: [], refs: [] }), buckets.get(p)!);
  const mkEl = (type: unknown, props: Record<string, unknown>, key?: string | number): VNode => ({
    type, props: props ?? {}, key: key !== undefined ? String(key) : null,
  });
  const reactRuntime = { Fragment: FRAGMENT, jsx: mkEl, jsxs: mkEl };
  const react = {
    Fragment: FRAGMENT,
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const b = bucket(path), i = sIdx++;
      if (!(i in b.states)) b.states[i] = typeof init === "function" ? (init as () => T)() : init;
      return [b.states[i] as T, (n) => { b.states[i] = typeof n === "function" ? (n as (p: T) => T)(b.states[i] as T) : n; }];
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
      const b = bucket(path), i = mIdx++, c = b.memos[i];
      if (c?.deps && deps && c.deps.length === deps.length && c.deps.every((v, k) => Object.is(v, deps[k]))) return c.value as T;
      const value = fn();
      b.memos[i] = { deps, value };
      return value;
    },
    useLayoutEffect(setup: () => void | (() => void), deps?: readonly unknown[]) {
      const b = bucket(path), i = effectIndex++;
      const previous = b.effects[i];
      const oldDeps = previous?.deps;
      if (oldDeps && deps && oldDeps.length === deps.length && deps.every((v, k) => Object.is(v, oldDeps[k]))) return;
      layoutEffects.push(() => {
        previous?.cleanup?.();
        const cleanup = setup();
        b.effects[i] = { deps, cleanup: cleanup || undefined };
      });
    },
    useId(): string {
      const b = bucket(path), i = rIdx++;
      return (b.refs[i] ??= { current: `fixture-${++nextId}` }).current as string;
    },
    useCallback<T>(callback: T, deps: readonly unknown[]): T {
      return react.useMemo(() => callback, deps);
    },
    useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, snapshot: () => T): T {
      react.useLayoutEffect(() => subscribe(() => {}), [subscribe]);
      return snapshot();
    },
    useRef<T>(init: T): { current: T } {
      const b = bucket(path), i = rIdx++;
      if (!(i in b.refs)) b.refs[i] = { current: init };
      return b.refs[i] as { current: T };
    },
  };

  function expand(node: unknown, cur: string, used: Set<string>): unknown {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${cur}[${i}]`, used));
    if (!isVNode(node)) return node;
    const next = `${cur}/${node.key !== null ? `k:${node.key}` : typeof node.type === "function" ? node.type.name || "fn" : String(node.type)}`;
    if (node.type === FRAGMENT) return expand(node.props.children, next, used);
    if (typeof node.type === "function") {
      used.add(next);
      const saved = [path, sIdx, mIdx, rIdx, effectIndex] as const;
      path = next; sIdx = mIdx = rIdx = effectIndex = 0;
      try { return expand((node.type as (p: Record<string, unknown>) => unknown)(node.props), `${next}>`, used); }
      finally { [path, sIdx, mIdx, rIdx, effectIndex] = saved; }
    }
    const props = { ...node.props };
    if ("children" in props) props.children = expand(props.children, `${next}.c`, used);
    return { type: node.type, props, key: node.key };
  }

  function render(el: VNode): unknown {
    rootEl = el;
    const used = new Set<string>();
    const tree = expand(el, "root", used);
    for (const [key, hooks] of buckets) {
      if (used.has(key)) continue;
      for (const effect of hooks.effects) effect.cleanup?.();
      buckets.delete(key);
    }
    commit?.(tree);
    for (const effect of layoutEffects.splice(0)) effect();
    return tree;
  }
  return { react, reactRuntime, render, rerender: () => render(rootEl!) };
}

export function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (!isVNode(node)) return "";
  return [node.props.label, node.props.message, collectText(node.props.children)]
    .filter((v): v is string => typeof v === "string" && v.length > 0).join(" ");
}

export function findAll(node: unknown, predicate: (vnode: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) { for (const c of node) findAll(c, predicate, out); return out; }
  if (!isVNode(node)) return out;
  if (predicate(node)) out.push(node);
  if ("children" in node.props) findAll(node.props.children, predicate, out);
  return out;
}

export function findPressables(node: unknown, match: string | RegExp, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) { for (const c of node) findPressables(c, match, out); return out; }
  if (!isVNode(node)) return out;
  if (node.type === "Pressable") {
    const label = `${collectText(node)} ${typeof node.props.accessibilityLabel === "string" ? node.props.accessibilityLabel : ""}`;
    if (typeof match === "string" ? label.includes(match) : match.test(label)) out.push(node);
  }
  if ("children" in node.props) findPressables(node.props.children, match, out);
  return out;
}
