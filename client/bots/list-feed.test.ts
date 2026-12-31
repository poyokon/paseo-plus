import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { PluginClientContext } from "@getpaseo/plugin/client";

const loader = registerLocalTs();
after(() => loader.deregister());
const { createBotListFeed } = await import("./list-feed");
const { registerBotHost, botHosts } = await import("./host-registry");
const { buildBotHostIndexes, resolveWorkspaceBot, resolveBotProjectDisplayName, newBotDraft } = await import("./model");
const { botRecordSchema, BOT_ID_METADATA_KEY } = await import("../../shared/bots");
const { botWorkspaceThreadGroup, shouldHideBotWorkspace } = await import("../sidebar-view/model");
const { upstreamSections } = await import("../sidebar-view/upstream");
const { taskOwnerLookup } = await import("../../shared/bot-workspaces");
const { compileTsx, createRenderer, collectText, findAll } = await import("../../test-support/tsx-renderer");

function fixture() {
  const streams: { push: (value: unknown) => void; close: () => void; releases: number }[] = [];
  const feed = createBotListFeed({
    subscribe: ((_contract: unknown, _input: unknown, push: (value: unknown) => void, options: { onClosed: (event: object) => void }) => {
      const stream = { push, close: () => options.onClosed({}), releases: 0 };
      streams.push(stream);
      return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => { stream.releases++; } });
    }) as PluginClientContext["subscribe"],
  });
  return { feed, streams };
}

const snapshot = { hostId: "a", bots: [], error: null };

test("sidebar and repeated route mounts read the same live list without empty frames", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { feed, streams } = fixture();
  const leave = feed.subscribe(() => {});
  streams[0].push(snapshot);
  for (let i = 0; i < 100; i++) {
    assert.equal(feed.read().snapshot, snapshot);
    feed.subscribe(() => {})();
  }
  leave();
  t.mock.timers.tick(100);
  const unmount = feed.subscribe(() => {});
  assert.equal(feed.read().snapshot, snapshot);
  assert.equal(streams.length, 1);
  unmount();
  t.mock.timers.tick(301);
  assert.equal(streams[0].releases, 1);
  assert.equal(feed.read().snapshot, null);
  streams[0].push(snapshot);
  assert.equal(feed.read().snapshot, null);
});

test("list feeds isolate clients, clear data on failure and ignore events from a superseded connection", () => {
  const a = fixture(), b = fixture();
  for (const { feed } of [a, b]) feed.subscribe(() => {});
  a.streams[0].push(snapshot);
  assert.equal(b.feed.read().snapshot, null);
  b.streams[0].push({ ...snapshot, hostId: "b" });
  a.streams[0].close();
  assert.equal(a.feed.read().snapshot, null);
  assert.ok(a.feed.read().error);
  a.feed.retry();
  a.streams[1].push(snapshot);
  a.streams[0].close();
  a.streams[0].push({ ...snapshot, hostId: "old" });
  assert.equal(a.feed.read().snapshot, snapshot);
  assert.equal(b.feed.read().snapshot?.hostId, "b");
  a.streams[1].push({ ...snapshot, error: "offline" });
  assert.equal(a.feed.read().snapshot, null);
  for (const { feed, streams } of [a, b]) {
    feed.dispose();
    assert.ok(streams.every(stream => stream.releases === 1));
    assert.equal(feed.read().snapshot, null);
  }
});

test("first frame timeout releases the list and manual retry accepts only fresh data", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { feed, streams } = fixture();
  feed.subscribe(() => {});
  t.mock.timers.tick(10001);
  assert.match(feed.read().error ?? "", /超时/);
  assert.equal(streams[0].releases, 1);
  feed.retry();
  streams[0].push(snapshot);
  assert.equal(feed.read().snapshot, null);
  streams[1].push(snapshot);
  assert.equal(feed.read().snapshot, snapshot);
  feed.dispose();
});

test("two host clients isolate colliding workspace, topic, Bot and avatar IDs and release registrations", async t => {
  const now = new Date().toISOString();
  function mount(id: string, name: string) {
    const { feed, streams } = fixture();
    const bot = botRecordSchema.parse({ ...newBotDraft(), name, id: "same", runtime: { provider: "codex", model: "fast" },
      threads: [{ agentId: "topic", workspaceId: "home", createdAt: now }], createdAt: now, updatedAt: now });
    let released = 0;
    const client = {
      rpc: async (contract: { name: string }) => contract.name === "bots.avatar.read" ? { image: name }
        : { status: "ready", values: { workspaceRoot: "/" + name, projectId: name } },
      paseo: { observeEvents: () => ({
        ready: Promise.resolve(), subscribe: () => () => {}, release: async () => { released++; },
      }) },
    } as unknown as PluginClientContext;
    const unregister = registerBotHost(client, feed);
    streams[0].push({ hostId: id, bots: [bot], error: null });
    const dispose = () => { unregister(); feed.dispose(); };
    t.after(dispose);
    return { dispose, streams, released: () => released };
  }
  const a = mount("a", "Mac"), b = mount("b", "GPU");
  await Promise.resolve();
  const hosts = botHosts.read();
  const indexes = buildBotHostIndexes(hosts);
  assert.equal(indexes.size, 2);
  const renderer = createRenderer();
  const ownerModule: Record<string, unknown> = {};
  const modules: Record<string, unknown> = {
    react: renderer.react, "../../shared/bots": { BOT_ID_METADATA_KEY }, "../../shared/bot-workspaces": { taskOwnerLookup },
    "@getpaseo/plugin/client": { useWorkspaces: () => [{ key: "same", items: ["a", "b"].map(hostId => ({ hostId, id: "home" })) }] },
  };
  compileTsx(new URL("./use-task-owner.ts", import.meta.url))(ownerModule, key => modules[key]);
  const lookup = (ownerModule.useTaskOwner as typeof import("./use-task-owner").useTaskOwner)([], null, indexes);
  for (const [hostId, name] of [["a", "Mac"], ["b", "GPU"]]) {
    const host = indexes.get(hostId)!;
    const ws = { hostId, ref: { key: JSON.stringify([hostId, "home"]) }, metadata: { [BOT_ID_METADATA_KEY]: "same" } };
    assert.equal(resolveWorkspaceBot(ws, host.lookup, hostId)?.name, name);
    assert.equal(resolveWorkspaceBot({ ...ws, metadata: {} }, host.lookup, hostId)?.name, name);
    assert.equal(resolveBotProjectDisplayName({ hostId, displayName: "same", rootPath: "/" + name + "/same" }, host.projects, hostId), "bots/" + name);
    assert.equal(resolveBotProjectDisplayName({ hostId, displayName: "bot-workspaces", rootPath: "/srv/bot-workspaces" }, host.projects, hostId), "bots/共享");
    assert.equal(host.projects.sharedProjectId, name);
    assert.equal((await hosts.get(hostId)!.readAvatar("avatar")).image, name);
    assert.equal(botWorkspaceThreadGroup({ hostId, id: "topic", background: false, labels: {}, parentAgentId: null }, host.agents, hostId), "bot-thread");
    assert.ok(shouldHideBotWorkspace(ws, hostId, new Set(), new Set()));
    assert.ok(!shouldHideBotWorkspace(ws, hostId, new Set(), new Set([ws.ref.key])));
    const task = { hostId, background: false, metadata: { "paseo-plus.workspaceSource": "supervisor" },
      parentAgent: null, parentWorkspace: { kind: "workspace" as const, hostId, id: "home", key: ws.ref.key } };
    assert.equal(lookup(task)?.bot.name, name);
    assert.equal(lookup({ ...task, hostId: hostId === "a" ? "b" : "a" }), null);
  }
  const avatar: Record<string, unknown> = {};
  const queries: { queryKey: unknown[]; queryFn(): Promise<{ image: string }>; enabled: boolean }[] = [];
  Object.assign(modules, {
    "react/jsx-runtime": renderer.reactRuntime, "react-native": { Image: "Image" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "@getpaseo/plugin/client": { useRpc: () => () => assert.fail("unexpected local RPC") },
    "./store": { useBotList: () => ({ snapshot }), useBotHosts: botHosts.read },
    "@tanstack/react-query": { useQuery: (query: typeof queries[number]) => { queries.push(query); return {}; } },
  });
  compileTsx(new URL("./generated-avatar.tsx", import.meta.url))(avatar, key => modules[key]);
  for (const hostId of ["a", "b", "missing"]) renderer.render({
    type: avatar.GeneratedAvatar, props: { hostId, id: "avatar", accent: "#123456", size: 30 }, key: hostId,
  });
  assert.notDeepEqual(queries[0].queryKey, queries[1].queryKey);
  assert.equal((await queries[1].queryFn()).image, "GPU");
  assert.equal(queries[2].enabled, false);
  const next = mount("a", "replacement");
  a.dispose();
  a.dispose();
  a.streams[0].push(snapshot);
  assert.equal(a.released(), 1);
  assert.equal(a.streams[0].releases, 1);
  assert.equal(botHosts.read().get("a")?.bots[0].name, "replacement");
  next.dispose();
  assert.deepEqual([...botHosts.read().keys()], ["b"]);
  b.streams[0].close();
  assert.equal(botHosts.read().size, 0);
});

test("upstream feed reconciles pages, live updates and reconnects independently of sidebar mounts", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { feed, streams } = fixture();
  const calls: Array<{ page: { limit: number; cursor?: string }; signal: AbortSignal;
    filter: unknown; sort: unknown; subscribe?: object }> = [];
  const labels = { "paseo-bots.bot": "demo" };
  const chat = { id: "same", labels, workspaceId: "shared", title: "phone", updatedAt: "2026-01-05",
    status: "closed", requiresAttention: true };
  const page = (items: object[], nextCursor: string | null = null) =>
    ({ entries: items.map(agent => ({ agent })), pageInfo: { nextCursor } });
  let resolvePage!: (value: ReturnType<typeof page>) => void;
  const next = new Promise<ReturnType<typeof page>>(resolve => { resolvePage = resolve; });
  let observer!: { snapshot(data: unknown): void; update(message: unknown): void; error(): void };
  let push!: (event: object) => void;
  let releases = 0, stops = 0, unlistens = 0;
  const first = page([chat, { ...chat, id: "other", labels: {} }], "p2");
  const subscription = {
    subscribe(value: typeof observer) { observer = value; value.snapshot(first); return () => stops++; },
    async release() { releases++; },
  };
  const client = { rpc: async () => [], paseo: {
    observeEvents: () => ({ ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} }),
    agents: {
      list: async (opts: typeof calls[number]) => {
        calls.push(opts);
        return opts.page.cursor ? next : { ...first, subscription };
      },
      subscribe(listener: typeof push) { push = listener; return () => unlistens++; },
    },
  } } as unknown as PluginClientContext;
  const unregister = registerBotHost(client, feed);
  t.after(() => { unregister(); feed.dispose(); });
  streams[0].push(snapshot);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].filter, { includeBackground: true, includeArchived: false });
  assert.deepEqual(calls[0].sort, [{ key: "updated_at", direction: "desc" }]);
  assert.deepEqual(calls[0].subscribe, {});
  assert.deepEqual(calls[1].page, { cursor: "p2", limit: 100 });
  assert.equal(calls[1].subscribe, undefined);
  const read = () => botHosts.read().get("a")!.sessions;
  const tick = () => t.mock.timers.tick(50);
  tick();
  assert.equal(read().get("same")?.closed, true);
  assert.equal(read().has("other"), false);
  push({ kind: "remove", agentId: "same", subscriptionId: "other-query" });
  tick();
  assert.ok(read().get("same"));
  push({ kind: "upsert", agent: { ...chat, id: "new" } });
  observer.update({ type: "agent_update", payload: { kind: "remove", agentId: "same" } });
  resolvePage(page([chat, { ...chat, id: "new", title: "old" }, { ...chat, id: "older" }]));
  await new Promise(resolve => setImmediate(resolve));
  tick();
  assert.equal(read().get("same"), null);
  assert.equal(read().get("new")?.title, "phone");
  assert.ok(read().get("older"));
  for (const patch of [{ archivedAt: "today" }, { labels: {} }, { background: true }]) {
    push({ kind: "upsert", agent: { ...chat, ...patch, id: "new" } });
    tick();
    assert.equal(read().get("new"), null);
    push({ kind: "upsert", agent: { ...chat, id: "new" } });
    tick();
    assert.ok(read().get("new"));
  }
  const open = { ...chat, id: "new", status: "running", requiresAttention: false };
  for (const pendingPermissions of [[], [{ id: "p" }], []]) {
    push({ kind: "upsert", agent: { ...open, pendingPermissions } });
    tick();
    const row = read().get("new")!;
    assert.deepEqual([row.indicator, row.unread, row.running], pendingPermissions.length
      ? ["needs_input", true, false] : ["running", false, true]);
  }
  observer.snapshot(page([chat]));
  tick();
  assert.equal(read().get("older"), null);
  assert.ok(read().get("same"));
  assert.equal(calls.length, 2);
  observer.error();
  assert.deepEqual([releases, stops, unlistens], [1, 1, 1]);
  t.mock.timers.tick(1001);
  await Promise.resolve();
  unregister();
  unregister();
  tick();
  assert.equal(botHosts.read().size, 0);
  assert.deepEqual([releases, stops, unlistens], [2, 2, 2]);
  assert.ok(calls.every(call => call.signal.aborted));
});

test("background child permissions bubble only through live, acyclic Bot parents", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { feed, streams } = fixture();
  const root = { id: "root", workspaceId: "background", status: "running", updatedAt: "2026-01-05",
    labels: { "paseo-bots.bot": "demo" }, title: "root" };
  const child = { ...root, id: "child", background: true, parentAgentId: "root", labels: {} };
  const leaf = { ...child, id: "leaf", parentAgentId: null, labels: { "paseo.parent-agent-id": "child" },
    pendingPermissions: [{ id: "p" }] };
  const page = (...agents: object[]) => ({ entries: agents.map(agent => ({ agent })), pageInfo: {} });
  let push!: (event: object) => void;
  let observer!: { snapshot(data: unknown): void };
  const client = { rpc: async () => [], paseo: {
    observeEvents: () => ({ ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} }),
    agents: {
      list: async () => ({ ...page(leaf, root, child), subscription: {
        subscribe(value: typeof observer) { observer = value; return () => {}; }, release: async () => {},
      } }),
      subscribe(listener: typeof push) { push = listener; return () => {}; },
    },
  } } as unknown as PluginClientContext;
  const unregister = registerBotHost(client, feed);
  t.after(() => { unregister(); feed.dispose(); });
  streams[0].push(snapshot);
  await Promise.resolve();
  const put = (agent: object) => push({ kind: "upsert", agent });
  const check = (waiting: boolean) => {
    t.mock.timers.tick(50);
    const rows = upstreamSections([], null, [], botHosts.read());
    assert.deepEqual(Object.values(rows).flat().map(row => row.ref.id), ["root"]);
    assert.equal(rows.unread.length, Number(waiting));
    assert.equal(rows.running.length, Number(!waiting));
    const matches = upstreamSections([], null, [], botHosts.read(), ["子代理待确认"]).unread;
    assert.equal(matches.length, Number(waiting));
    if (waiting) assert.deepEqual([matches[0].running, matches[0].indicator], [false, "needs_input"]);
  };
  check(true);
  put({ ...leaf, pendingPermissions: [] });
  check(false);
  put({ ...child, attentionReason: "permission" });
  check(true);
  put(child);
  check(false);
  for (const patch of [{ status: "closed" }, { archivedAt: "now" }, { parentAgentId: "leaf" },
    { labels: { "paseo.parent-server-id": "other" } }]) {
    put(leaf);
    put({ ...child, ...patch });
    check(false);
    put(child);
    check(true);
  }
  push({ kind: "remove", agentId: "leaf" });
  check(false);
  put(leaf);
  check(true);
  observer.snapshot(page(root, child));
  check(false);
});

test("bot avatar key status and CompanionPicker isolate React Query keys per hostId", async () => {
  const renderer = createRenderer();
  const seenQueryKeys: unknown[][] = [];
  const writtenCache: Array<{ key: unknown[]; data: unknown }> = [];
  const theme = {
    colors: {
      surface0: "#000", surface1: "#111", surface2: "#222", border: "#333",
      foreground: "#fff", foregroundMuted: "#aaa", accent: "#09f", accentForeground: "#fff",
      statusWarning: "#fa0", statusSuccess: "#0a0", statusDanger: "#f00",
    },
  };
  const baseModules: Record<string, unknown> = {
    react: renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Image: "Image", Pressable: "Pressable", Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {
      useRpc: () => async () => ({ source: "none", id: "job-1", state: "ready", image: "webpdata" }),
      useSettings: () => ({ status: "loading" }),
      usePaseo: () => ({}),
      useProject: () => null,
      useProjects: () => [],
      useWorkspace: () => null,
      useWorkspaces: () => [],
    },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "SettingsCard", SettingsSwitch: "SettingsSwitch", SettingsInput: "SettingsInput",
      SettingsSection: "SettingsSection", useToast: () => ({ show() {}, error() {} }),
      Modal: Object.assign(() => null, { Content: "Content" }), ScrollView: "ScrollView", TextInput: "TextInput",
    },
    "@tanstack/react-query": {
      useQueryClient: () => ({
        cancelQueries: async () => {},
        setQueryData: (key: unknown[], data: unknown) => { writtenCache.push({ key, data }); },
      }),
      useQuery: (opts: { queryKey: unknown[] }) => {
        seenQueryKeys.push(opts.queryKey);
        return { data: { source: "none", state: "ready", image: "webpdata" }, isError: false };
      },
    },
    "../../shared/bots": await import("../../shared/bots"),
    "../ui/primitives": { Button: "Button", Notice: "Notice", SegmentedControl: "SegmentedControl", row: {} },
    "../ui/settings-page": { SettingsFeedback: "SettingsFeedback" },
    "../ui/tokens": { fieldStyle: () => ({}), font: { body: 14, small: 12 }, radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12, lg: 16 } },
    "./upstream-settings": { UpstreamSettings: () => null },
    "./model": { formatBotRpcError: () => "err" },
    "./identity": { BotAvatar: "BotAvatar" },
    "./store": { useBotList: () => ({ snapshot: null }), useBotHosts: botHosts.read },
  };

  const settingsExports: Record<string, unknown> = {};
  compileTsx(new URL("./settings-screen.tsx", import.meta.url))(settingsExports, key => baseModules[key]);
  const avatarKeyStatusQueryKey = settingsExports.avatarKeyStatusQueryKey as (hostId: string) => readonly unknown[];
  assert.deepEqual(avatarKeyStatusQueryKey("host-a"), ["bots", "avatar-key-status", "host-a"]);
  assert.notDeepEqual(avatarKeyStatusQueryKey("host-a"), avatarKeyStatusQueryKey("host-b"));

  const modalExports: Record<string, unknown> = {};
  compileTsx(new URL("./bot-editor-modal.tsx", import.meta.url))(modalExports, key => baseModules[key]);
  const CompanionPicker = modalExports.CompanionPicker;
  const applied: Array<{ hostId: string; id: string }> = [];
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  for (const hostId of ["host-a", "host-b"]) {
    const props = {
      theme,
      hostId,
      role: "dev",
      accent: "#09f",
      busy: false,
      onApply: (id: string) => { applied.push({ hostId, id }); },
    };
    const initialTree = renderer.render({ type: CompanionPicker, props, key: hostId });
    assert.deepEqual(seenQueryKeys.at(-1), ["bot-avatar-preview", hostId, ""]);

    const generateButton = findAll(initialTree, node => node.type === "Button" && node.props.label === "AI 生成头像")[0];
    assert.ok(generateButton, `expected generate button for ${hostId}`);
    (generateButton.props.onPress as () => void)();
    await flush();

    const previewTree = renderer.render({ type: CompanionPicker, props, key: hostId });
    assert.deepEqual(seenQueryKeys.at(-1), ["bot-avatar-preview", hostId, "job-1"]);

    const previewImage = findAll(previewTree, node => node.type === "Image" && node.props.accessibilityLabel === "白色伙伴头像预览")[0];
    assert.ok(previewImage, `expected preview image for ${hostId}`);
    (previewImage.props.onLoad as () => void)();

    const readyTree = renderer.render({ type: CompanionPicker, props, key: hostId });
    const applyButton = findAll(readyTree, node => node.type === "Button" && node.props.label === "使用此头像")[0];
    assert.ok(applyButton, `expected apply button for ${hostId}`);
    assert.equal(applyButton.props.disabled, false);
    (applyButton.props.onPress as () => void)();
    await flush();
  }

  assert.deepEqual(applied, [
    { hostId: "host-a", id: "job-1" },
    { hostId: "host-b", id: "job-1" },
  ]);
  assert.deepEqual(writtenCache, [
    { key: ["bot-avatar", "host-a", "job-1"], data: { image: "webpdata" } },
    { key: ["bot-avatar", "host-b", "job-1"], data: { image: "webpdata" } },
  ]);
});

test("BotsSettingsScreen resets draft, uncontrolled workspace input, and child state when switching hosts with the same revision", async () => {
  const renderer = createRenderer();
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const theme = {
    colors: {
      surface0: "#000", surface1: "#111", surface2: "#222", border: "#333",
      foreground: "#fff", foregroundMuted: "#aaa", accent: "#09f", accentForeground: "#fff",
      statusWarning: "#fa0", statusSuccess: "#0a0", statusDanger: "#f00",
    },
  };

  type HostSettingsData = {
    revision: string;
    values: {
      workspaceRoot: string;
      hideSidebarEntry: boolean;
      projectMode: "shared" | "per_bot";
      projectId: string;
    };
  };
  const hostSettings: Record<string, HostSettingsData> = {
    "host-a": {
      revision: "1",
      values: { workspaceRoot: "/srv/a", hideSidebarEntry: false, projectMode: "shared", projectId: "proj-a" },
    },
    "host-b": {
      revision: "1",
      values: { workspaceRoot: "/srv/b", hideSidebarEntry: true, projectMode: "per_bot", projectId: "proj-b" },
    },
  };
  let activeHostId = "host-a";
  const savedCalls: Array<{ hostId: string; values: unknown; revision: string }> = [];
  const upstreamSnapshots: Array<{ hostId: string; mountedFor: string }> = [];

  function MockSettingsInput(props: {
    ref?: (handle: { getText(): string; replaceText(text: string): void } | null) => void;
    label?: string;
    initialValue?: string;
    onChangeText?: (text: string) => void;
  }) {
    const textRef = renderer.react.useRef(props.initialValue ?? "");
    const handleRef = renderer.react.useRef({
      getText: () => textRef.current,
      replaceText: (next: string) => { textRef.current = next; },
    });
    if (typeof props.ref === "function") props.ref(handleRef.current);
    return renderer.reactRuntime.jsx("MockSettingsInput", {
      label: props.label,
      initialValue: props.initialValue,
      currentText: textRef.current,
      onChangeText: (next: string) => {
        textRef.current = next;
        props.onChangeText?.(next);
      },
    });
  }

  function MockUpstreamSettings(props: { hostId: string }) {
    const [mountedFor] = renderer.react.useState(props.hostId);
    upstreamSnapshots.push({ hostId: props.hostId, mountedFor });
    return renderer.reactRuntime.jsx("MockUpstreamSettings", { hostId: props.hostId, mountedFor });
  }

  const modules: Record<string, unknown> = {
    react: renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {
      useRpc: () => async () => ({ source: "none" }),
      useSettings: () => {
        const hostId = activeHostId;
        const current = hostSettings[hostId];
        return {
          status: "ready" as const,
          revision: current.revision,
          values: current.values,
          saving: false,
          saveError: null,
          reload: async () => {},
          save: async (values: unknown, revision: string) => {
            savedCalls.push({ hostId, values, revision });
            return true;
          },
        };
      },
    },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "SettingsCard",
      SettingsSwitch: "SettingsSwitch",
      SettingsInput: MockSettingsInput,
      SettingsSection: "SettingsSection",
      useToast: () => ({ show() {}, error() {} }),
    },
    "@tanstack/react-query": {
      useQueryClient: () => ({ cancelQueries: async () => {}, setQueryData: () => {} }),
      useQuery: () => ({ data: { source: "none" }, isError: false }),
    },
    "../../shared/bots": await import("../../shared/bots"),
    "../ui/primitives": { Button: "Button", Notice: "Notice", SegmentedControl: "SegmentedControl", row: {} },
    "../ui/settings-page": { SettingsFeedback: "SettingsFeedback" },
    "../ui/tokens": { font: { body: 14, small: 12 }, space: { xs: 4, sm: 8, md: 12, lg: 16 } },
    "./upstream-settings": { UpstreamSettings: MockUpstreamSettings },
    "./model": { formatBotRpcError: () => "err" },
  };

  const settingsExports: Record<string, unknown> = {};
  compileTsx(new URL("./settings-screen.tsx", import.meta.url))(settingsExports, key => modules[key]);
  const BotsSettingsScreen = settingsExports.BotsSettingsScreen;

  const renderForHost = (hostId: string) => {
    activeHostId = hostId;
    return renderer.render({
      type: BotsSettingsScreen,
      props: { theme, host: { id: hostId, label: hostId } },
      key: null,
    });
  };
  const getWorkspaceInput = (tree: unknown) =>
    findAll(tree, node => node.type === "MockSettingsInput" && node.props.label === "默认工作区目录")[0];
  const getSaveButton = (tree: unknown) =>
    findAll(tree, node => node.type === "Button" && node.props.label === "保存 Bot 设置")[0];
  const getHideSwitch = (tree: unknown) =>
    findAll(tree, node => node.type === "SettingsSwitch")[0];
  const getProjectModeControl = (tree: unknown) =>
    findAll(tree, node => node.type === "SegmentedControl")[0];

  const hostAInitial = renderForHost("host-a");
  assert.equal(getWorkspaceInput(hostAInitial).props.currentText, "/srv/a");
  assert.equal(getHideSwitch(hostAInitial).props.value, false);
  assert.equal(getProjectModeControl(hostAInitial).props.value, "shared");
  assert.equal(getSaveButton(hostAInitial).props.disabled, true);

  (getWorkspaceInput(hostAInitial).props.onChangeText as (next: string) => void)("/srv/a-custom");
  (getHideSwitch(hostAInitial).props.onValueChange as (next: boolean) => void)(true);
  (getProjectModeControl(hostAInitial).props.onChange as (next: "shared" | "per_bot") => void)("per_bot");

  const hostADirty = renderForHost("host-a");
  assert.equal(getWorkspaceInput(hostADirty).props.currentText, "/srv/a-custom");
  assert.equal(getSaveButton(hostADirty).props.disabled, false);
  assert.match(collectText(hostADirty), /有未保存的更改/);

  const hostBTree = renderForHost("host-b");
  assert.equal(getWorkspaceInput(hostBTree).props.initialValue, "/srv/b");
  assert.equal(getWorkspaceInput(hostBTree).props.currentText, "/srv/b");
  assert.equal(getHideSwitch(hostBTree).props.value, true);
  assert.equal(getProjectModeControl(hostBTree).props.value, "per_bot");
  assert.equal(getSaveButton(hostBTree).props.disabled, true);
  assert.doesNotMatch(collectText(hostBTree), /有未保存的更改/);
  assert.deepEqual(upstreamSnapshots.at(-1), { hostId: "host-b", mountedFor: "host-b" });
  assert.equal(savedCalls.length, 0);

  (getWorkspaceInput(hostBTree).props.onChangeText as (next: string) => void)("/srv/b-custom");
  const hostBDirty = renderForHost("host-b");
  assert.equal(getSaveButton(hostBDirty).props.disabled, false);
  (getSaveButton(hostBDirty).props.onPress as () => void)();
  await flush();

  assert.deepEqual(savedCalls, [{
    hostId: "host-b",
    revision: "1",
    values: {
      workspaceRoot: "/srv/b-custom",
      hideSidebarEntry: true,
      openMode: "native",
      projectMode: "per_bot",
      projectId: "proj-b",
    },
  }]);
});
