import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compileFunction } from "node:vm";
import ts from "typescript";

export function compileTsx(relativePath: string, parentUrl: string): (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown {
  const source = readFileSync(new URL(relativePath, parentUrl), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: relativePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return compileFunction(outputText, ["exports", "require"]) as (
    exports: Record<string, unknown>,
    require: (id: string) => unknown,
  ) => unknown;
}

export type VNode = {
  type: unknown;
  props: Record<string, unknown>;
  key: string | null;
};

const FRAGMENT = Symbol("Fragment");

export function isVNode(value: unknown): value is VNode {
  return typeof value === "object" && value !== null && "type" in value && "props" in value;
}

type HookBucket = {
  states: unknown[];
  memos: { deps: readonly unknown[] | undefined; value: unknown }[];
  refs: { current: unknown }[];
  layoutEffects: { deps: readonly unknown[]; cleanup?: () => void }[];
};

export function createTestRenderer() {
  const buckets = new Map<string, HookBucket>();
  let activePath = "root";
  let stateCursor = 0;
  let memoCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  const pendingEffects: (() => void)[] = [];
  let lastRootElement: VNode | null = null;
  let renderedTree: unknown = null;

  function bucketFor(path: string): HookBucket {
    let bucket = buckets.get(path);
    if (!bucket) {
      bucket = { states: [], memos: [], refs: [], layoutEffects: [] };
      buckets.set(path, bucket);
    }
    return bucket;
  }

  function depsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  const reactRuntime = {
    Fragment: FRAGMENT,
    jsx(type: unknown, props: Record<string, unknown>, key?: string | number) {
      return { type, props: props ?? {}, key: key !== undefined ? String(key) : null };
    },
    jsxs(type: unknown, props: Record<string, unknown>, key?: string | number) {
      return { type, props: props ?? {}, key: key !== undefined ? String(key) : null };
    },
  };

  const react = {
    Fragment: FRAGMENT,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const path = activePath;
      const index = stateCursor;
      stateCursor += 1;
      const bucket = bucketFor(path);
      if (!(index in bucket.states)) {
        bucket.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const current = bucket.states[index] as T;
        bucket.states[index] = typeof next === "function" ? (next as (prev: T) => T)(current) : next;
      };
      return [bucket.states[index] as T, setState];
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const path = activePath;
      const index = memoCursor;
      memoCursor += 1;
      const bucket = bucketFor(path);
      const cached = bucket.memos[index];
      if (cached && depsEqual(cached.deps, deps)) {
        return cached.value as T;
      }
      const value = factory();
      bucket.memos[index] = { deps, value };
      return value;
    },
    useLayoutEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const { layoutEffects } = bucketFor(activePath);
      const index = effectCursor++;
      const previous = layoutEffects[index];
      if (previous && depsEqual(previous.deps, deps)) return;
      pendingEffects.push(() => {
        previous?.cleanup?.();
        layoutEffects[index] = { deps, cleanup: effect() ?? undefined };
      });
    },
    useId() { return activePath; },
    useRef<T>(initial: T): { current: T } {
      const path = activePath;
      const index = refCursor;
      refCursor += 1;
      const bucket = bucketFor(path);
      if (!(index in bucket.refs)) {
        bucket.refs[index] = { current: initial };
      }
      return bucket.refs[index] as { current: T };
    },
  };

  function expand(node: unknown, path: string, usedPaths: Set<string>): unknown {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => expand(child, `${path}[${idx}]`, usedPaths));
    }
    if (!isVNode(node)) return node;

    const seg = node.key !== null ? `k:${node.key}` : typeof node.type === "function" ? node.type.name || "fn" : String(node.type);
    const nodePath = `${path}/${seg}`;

    if (node.type === FRAGMENT) {
      return expand(node.props.children, nodePath, usedPaths);
    }

    if (typeof node.type === "function") {
      usedPaths.add(nodePath);
      const prevPath = activePath;
      const prevState = stateCursor;
      const prevMemo = memoCursor;
      const prevRef = refCursor;
      const prevEffect = effectCursor;
      activePath = nodePath;
      stateCursor = 0;
      memoCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      let output: unknown;
      try {
        output = (node.type as (props: Record<string, unknown>) => unknown)(node.props);
      } finally {
        activePath = prevPath;
        stateCursor = prevState;
        memoCursor = prevMemo;
        refCursor = prevRef;
        effectCursor = prevEffect;
      }
      return expand(output, `${nodePath}>`, usedPaths);
    }

    const nextProps = { ...node.props };
    if ("children" in nextProps) {
      nextProps.children = expand(nextProps.children, `${nodePath}.c`, usedPaths);
    }
    if ("trailing" in nextProps && nextProps.trailing !== undefined) {
      nextProps.trailing = expand(nextProps.trailing, `${nodePath}.t`, usedPaths);
    }
    return { type: node.type, props: nextProps, key: node.key };
  }

  function render(element: VNode): unknown {
    lastRootElement = element;
    const usedPaths = new Set<string>();
    renderedTree = expand(element, "root", usedPaths);
    for (const key of [...buckets.keys()]) {
      if (!usedPaths.has(key)) {
        for (const effect of buckets.get(key)?.layoutEffects ?? []) effect.cleanup?.();
        buckets.delete(key);
      }
    }
    for (const effect of pendingEffects.splice(0)) effect();
    return renderedTree;
  }

  function rerender(): unknown {
    assert.ok(lastRootElement, "rerender called before initial render");
    return render(lastRootElement);
  }

  return { react, reactRuntime, render, rerender, getTree: () => renderedTree };
}

export function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (isVNode(node)) {
    const own = [
      typeof node.props.label === "string" ? node.props.label : "",
      typeof node.props.title === "string" ? node.props.title : "",
      typeof node.props.message === "string" ? node.props.message : "",
      typeof node.props.hint === "string" ? node.props.hint : "",
    ]
      .filter(Boolean)
      .join(" ");
    const children = collectText(node.props.children);
    const trailing = collectText(node.props.trailing);
    return [own, children, trailing].filter(Boolean).join(" ");
  }
  return "";
}

export function findAll(node: unknown, predicate: (vnode: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (!isVNode(node)) return out;
  if (predicate(node)) out.push(node);
  if ("children" in node.props) findAll(node.props.children, predicate, out);
  if ("trailing" in node.props) findAll(node.props.trailing, predicate, out);
  return out;
}
