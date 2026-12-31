import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { createRenderer, collectText, findAll, findPressables } = await import("../test-support/tsx-renderer");
const sharedBookmarks = await import("../shared/prompt-bookmarks");
const uiTokens = await import("./ui/tokens");
loader.deregister();

function compileLocal(relativePath: string) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), "utf8"), {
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

const theme = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F8FAFC",
    surface2: "#E2E8F0",
    border: "#CBD5E1",
    foreground: "#172033",
    foregroundMuted: "#475569",
    accent: "#166534",
    accentForeground: "#FFFFFF",
    statusWarning: "#92400E",
    statusSuccess: "#166534",
    statusDanger: "#991B1B",
  },
};

function createPromptBookmarkHarness() {
  const renderer = createRenderer();
  const cache = new Map<string, unknown>();
  const subscriptions: Array<{ hostKey: string; onEvent: (snapshot: unknown) => void }> = [];
  const recordedQueryKeys: unknown[][] = [];
  const writeCalls: Array<{ hostId: string; input: unknown }> = [];
  let activeRpcHost = "host-a";

  const snapshotsByHost: Record<string, { bookmarks: Array<{ id: string; title: string; text: string }>; revision: string; path: string }> = {
    "host-a": {
      bookmarks: [{ id: "bm-a", title: "主机 A 提示词", text: "来自主机 A" }],
      revision: "rev-a-1",
      path: "/host-a/prompt-bookmarks.json",
    },
    "host-b": {
      bookmarks: [{ id: "bm-b", title: "主机 B 提示词", text: "来自主机 B" }],
      revision: "rev-b-1",
      path: "/host-b/prompt-bookmarks.json",
    },
  };

  let latestMutationState: {
    isPending: boolean;
    error: unknown;
    variables: { bookmarks: unknown; revision: string; targetHostId: string } | undefined;
  } = { isPending: false, error: null, variables: undefined };

  const queryClient = {
    setQueryData(key: readonly unknown[], value: unknown) {
      cache.set(JSON.stringify(key), value);
    },
  };

  const modules: Record<string, unknown> = {
    react: renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": {
      Pressable: "Pressable",
      Text: "Text",
      View: "View",
      Platform: { OS: "web" },
      StyleSheet: { create: Object, hairlineWidth: 1 },
    },
    "@tanstack/react-query": {
      useQueryClient: () => queryClient,
      useQuery: (opts: { queryKey: readonly unknown[]; queryFn: () => unknown }) => {
        recordedQueryKeys.push([...opts.queryKey]);
        const serialized = JSON.stringify(opts.queryKey);
        if (!cache.has(serialized)) {
          const hostId = String(opts.queryKey[2] ?? "");
          if (snapshotsByHost[hostId]) {
            cache.set(serialized, snapshotsByHost[hostId]);
          }
        }
        return {
          isPending: false,
          isError: false,
          error: null,
          data: cache.get(serialized),
          refetch: async () => ({ data: cache.get(serialized) }),
        };
      },
      useMutation: (opts: {
        mutationFn: (vars: { bookmarks: unknown; revision: string; targetHostId: string }) => Promise<unknown>;
        onSuccess?: (data: unknown, vars: { bookmarks: unknown; revision: string; targetHostId: string }) => void;
      }) => ({
        get isPending() { return latestMutationState.isPending; },
        get error() { return latestMutationState.error; },
        get variables() { return latestMutationState.variables; },
        reset() { latestMutationState = { isPending: false, error: null, variables: undefined }; },
        async mutateAsync(vars: { bookmarks: unknown; revision: string; targetHostId: string }) {
          latestMutationState = { isPending: true, error: null, variables: vars };
          try {
            const result = await opts.mutationFn(vars);
            latestMutationState = { isPending: false, error: null, variables: vars };
            opts.onSuccess?.(result, vars);
            return result;
          } catch (error) {
            latestMutationState = { isPending: false, error, variables: vars };
            throw error;
          }
        },
      }),
    },
    "@getpaseo/plugin/client": {
      useRpc: (contract: unknown) => async (input: unknown) => {
        if (contract === sharedBookmarks.readPromptBookmarks) {
          return snapshotsByHost[activeRpcHost];
        }
        if (contract === sharedBookmarks.writePromptBookmarks) {
          const payload = input as { bookmarks: Array<{ id: string; title: string; text: string }>; revision: string };
          writeCalls.push({ hostId: activeRpcHost, input: payload });
          const next = {
            bookmarks: payload.bookmarks,
            revision: `${payload.revision}-next`,
            path: snapshotsByHost[activeRpcHost].path,
          };
          snapshotsByHost[activeRpcHost] = next;
          return next;
        }
        throw new Error("Unexpected RPC contract");
      },
      useSubscription: (_contract: unknown, _input: unknown, onEvent: (snapshot: unknown) => void) => {
        subscriptions.push({ hostKey: activeRpcHost, onEvent });
        return { status: "live" };
      },
      useComposers: () => [{ prompt: "", insertText() {}, focus: async () => {} }],
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      Modal: Object.assign(
        ({ open, children }: { open: boolean; children: unknown }) => (open ? children : null),
        { Content: "Content" },
      ),
      ScrollView: "ScrollView",
      TextInput: "TextInput",
      SettingsAction: ({ label, actionLabel, onPress }: { label: string; actionLabel: string; onPress: () => void }) =>
        renderer.reactRuntime.jsx("Pressable", { accessibilityLabel: `${label}:${actionLabel}`, onPress }),
      SettingsCard: "SettingsCard",
      SettingsInput: ({ label, initialValue, onChangeText }: { label: string; initialValue: string; onChangeText: (v: string) => void }) =>
        renderer.reactRuntime.jsx("TextInput", { accessibilityLabel: label, value: initialValue, onChangeText }),
      SettingsRow: ({ label, hint }: { label: string; hint?: string }) =>
        renderer.reactRuntime.jsxs("View", { children: [renderer.reactRuntime.jsx("Text", { children: label }), hint ? renderer.reactRuntime.jsx("Text", { children: hint }) : null] }),
      SettingsSection: ({ title, children }: { title: string; children: unknown }) =>
        renderer.reactRuntime.jsxs("View", { children: [renderer.reactRuntime.jsx("Text", { children: title }), children] }),
      useToast: () => ({ show() {}, error() {} }),
      copyText: async () => {},
    },
    "../shared/prompt-bookmarks": sharedBookmarks,
    "./ui/tokens": uiTokens,
    "./tokens": uiTokens,
  };

  const load = (relativePath: string) => {
    const exports: Record<string, unknown> = {};
    compileLocal(relativePath)(exports, (id) => {
      assert.ok(modules[id], `Missing mock module: ${id}`);
      return modules[id];
    });
    return exports;
  };

  const primitives = load("./ui/primitives.tsx");
  modules["./ui/primitives"] = primitives;
  modules["./primitives"] = primitives;
  modules["./ui/settings-page"] = load("./ui/settings-page.tsx");
  modules["./ui/composer-pill-compat"] = load("./ui/composer-pill-compat.ts");
  const storeExports = load("./prompt-bookmark-store.ts");
  modules["./prompt-bookmark-store"] = storeExports;
  const settingsExports = load("./prompt-bookmark-settings.tsx");
  const popoverExports = load("./prompt-bookmark-popover.tsx");

  return {
    renderer,
    cache,
    subscriptions,
    recordedQueryKeys,
    writeCalls,
    snapshotsByHost,
    setActiveRpcHost(hostId: string) { activeRpcHost = hostId; },
    storeExports: storeExports as {
      promptBookmarksQueryKey: (hostId: string) => readonly [string, string, string];
      usePromptBookmarks: (hostId: string) => {
        status: string;
        bookmarks?: Array<{ id: string; title: string; text: string }>;
        revision?: string;
        path?: string;
        save?: (bookmarks: Array<{ id: string; title: string; text: string }>, revision: string) => Promise<boolean>;
      };
    },
    PromptBookmarkSettings: settingsExports.PromptBookmarkSettings as (props: unknown) => unknown,
    registerPromptBookmarkPills: popoverExports.registerPromptBookmarkPills as (client: unknown) => () => void,
  };
}

test("promptBookmarksQueryKey and usePromptBookmarks isolate TanStack Query caches and subscription updates per hostId", async () => {
  const h = createPromptBookmarkHarness();
  assert.deepEqual(h.storeExports.promptBookmarksQueryKey("host-a"), ["paseo-plus", "prompt-bookmarks", "host-a"]);
  assert.deepEqual(h.storeExports.promptBookmarksQueryKey("host-b"), ["paseo-plus", "prompt-bookmarks", "host-b"]);
  assert.notDeepEqual(
    h.storeExports.promptBookmarksQueryKey("host-a"),
    h.storeExports.promptBookmarksQueryKey("host-b"),
  );

  let latestStore: ReturnType<typeof h.storeExports.usePromptBookmarks> | undefined;
  function Probe({ hostId }: { hostId: string }) {
    latestStore = h.storeExports.usePromptBookmarks(hostId);
    return null;
  }

  h.setActiveRpcHost("host-a");
  h.renderer.render(h.renderer.reactRuntime.jsx(Probe, { hostId: "host-a" }));
  assert.equal(latestStore?.status, "ready");
  assert.equal(latestStore?.bookmarks?.[0]?.title, "主机 A 提示词");
  assert.equal(latestStore?.path, "/host-a/prompt-bookmarks.json");

  h.setActiveRpcHost("host-b");
  h.renderer.render(h.renderer.reactRuntime.jsx(Probe, { hostId: "host-b" }));
  assert.equal(latestStore?.status, "ready");
  assert.equal(latestStore?.bookmarks?.[0]?.title, "主机 B 提示词");
  assert.equal(latestStore?.path, "/host-b/prompt-bookmarks.json");

  // Subscription update pushed to host-a updates ONLY host-a cache key, never host-b
  const hostASub = h.subscriptions.find((entry) => entry.hostKey === "host-a");
  assert.ok(hostASub);
  hostASub.onEvent({
    bookmarks: [{ id: "bm-a-2", title: "主机 A 新版", text: "更新后" }],
    revision: "rev-a-2",
    path: "/host-a/prompt-bookmarks.json",
  });
  h.renderer.render(h.renderer.reactRuntime.jsx(Probe, { hostId: "host-b" }));
  assert.equal(latestStore?.bookmarks?.[0]?.title, "主机 B 提示词");

  h.renderer.render(h.renderer.reactRuntime.jsx(Probe, { hostId: "host-a" }));
  assert.equal(latestStore?.bookmarks?.[0]?.title, "主机 A 新版");

  // Save on host-a writes to host-a cache key only
  h.setActiveRpcHost("host-a");
  const ok = await latestStore?.save?.([{ id: "bm-a-3", title: "保存给 A", text: "内容 A" }], "rev-a-2");
  assert.equal(ok, true);
  h.renderer.render(h.renderer.reactRuntime.jsx(Probe, { hostId: "host-b" }));
  assert.equal(latestStore?.bookmarks?.[0]?.title, "主机 B 提示词");
});

test("PromptBookmarkSettings resets editing state and switches query cache when host changes", () => {
  const h = createPromptBookmarkHarness();
  h.setActiveRpcHost("host-a");
  const treeA = h.renderer.render(
    h.renderer.reactRuntime.jsx(h.PromptBookmarkSettings, {
      host: { id: "host-a", label: "Host A" },
      theme,
      layout: { compact: false, platform: "web" },
    }),
  );
  assert.match(collectText(treeA), /\/host-a\/prompt-bookmarks\.json/);
  // Open editor on host-a
  const editButton = findPressables(treeA, "主机 A 提示词:编辑")[0];
  assert.ok(editButton);
  (editButton.props.onPress as () => void)();
  const editingA = h.renderer.rerender();
  assert.equal(findAll(editingA, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "提示词名称")[0]?.props.value, "主机 A 提示词");

  // Switch to host-b -> editor must close and show host-b bookmarks, not host-a draft
  h.setActiveRpcHost("host-b");
  const treeB = h.renderer.render(
    h.renderer.reactRuntime.jsx(h.PromptBookmarkSettings, {
      host: { id: "host-b", label: "Host B" },
      theme,
      layout: { compact: false, platform: "web" },
    }),
  );
  assert.match(collectText(treeB), /\/host-b\/prompt-bookmarks\.json/);
  assert.equal(findAll(treeB, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "提示词名称").length, 0);
  assert.equal(findPressables(treeB, "主机 B 提示词:编辑").length, 1);
});

test("PromptBookmarkPopover scopes cache and resets search state when host changes", async () => {
  const h = createPromptBookmarkHarness();
  let PopoverComponent: ((props: unknown) => unknown) | undefined;
  const cleanup = h.registerPromptBookmarkPills({
    addComposerPill(spec: { button: { behavior: { Content: (props: unknown) => unknown } } }) {
      PopoverComponent = spec.button.behavior.Content;
      return { update() {}, remove() {} };
    },
    paseo: {
      agents: {
        async list() {
          return {
            entries: [],
            subscription: {
              subscribe(handlers: { snapshot: (data: { entries: Array<{ agent: { id: string; workspaceId: string } }> }) => void }) {
                handlers.snapshot({ entries: [{ agent: { id: "ag-1", workspaceId: "ws-1" } }] });
                return () => {};
              },
              release: async () => {},
            },
          };
        },
      },
    },
  });
  await Promise.resolve();
  assert.ok(PopoverComponent);

  try {
    h.setActiveRpcHost("host-a");
    const popA = h.renderer.render(
      h.renderer.reactRuntime.jsx(PopoverComponent, {
        context: "agent",
        agentId: "ag-1",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Host A" },
        theme,
        layout: { compact: false, platform: "web" },
        close() {},
      }),
    );
    assert.match(collectText(popA), /主机 A 提示词/);

    h.setActiveRpcHost("host-b");
    const popB = h.renderer.render(
      h.renderer.reactRuntime.jsx(PopoverComponent, {
        context: "agent",
        agentId: "ag-1",
        workspaceId: "ws-1",
        host: { id: "host-b", label: "Host B" },
        theme,
        layout: { compact: false, platform: "web" },
        close() {},
      }),
    );
    assert.match(collectText(popB), /主机 B 提示词/);
    assert.doesNotMatch(collectText(popB), /主机 A 提示词/);
  } finally {
    cleanup();
  }
});
