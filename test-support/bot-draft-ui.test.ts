import { z } from "zod";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as tick } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { registerLocalTs } from "./local-ts.mjs";
import type { VNode } from "./tsx-renderer";
import type { TopicDraft } from "../client/bots/launch";

const loader = registerLocalTs();
const { compileTsx, createRenderer, collectText, findAll } = await import("./tsx-renderer");
const { mockBotHost } = await import("./bot-host");
const { BotService, registerBots } = await import("../server/bots/service");
const { BotStore } = await import("../server/bots/store");
const shared = await import("../shared/bots");
const upstreamContracts = await import("../shared/upstream-bots");
const botMessages = await import("../shared/bot-messages");
const factory = await import("../shared/factory");
const cards = await import("../shared/factory-card");
const choices = await import("../shared/quick-choices");
const rich = await import("../shared/rich-reply");
const choiceModel = await import("../client/quick-choices/model");
const model = await import("../client/bots/model");
const tokens = await import("../client/ui/tokens");
loader.deregister();

const light: PluginHostProps["theme"] = { colors: {
  surface0: "#FFFFFF", surface1: "#F8FAFC", surface2: "#E2E8F0", border: "#CBD5E1",
  foreground: "#172033", foregroundMuted: "#475569", accent: "#166534", accentForeground: "#FFFFFF",
  statusWarning: "#92400E", statusSuccess: "#166534", statusDanger: "#991B1B",
} };
const dark: PluginHostProps["theme"] = { colors: {
  surface0: "#0D0E11", surface1: "#14161B", surface2: "#1C1F28", border: "#23262E",
  foreground: "#F3F4F6", foregroundMuted: "#9BA1AE", accent: "#5E6AD2", accentForeground: "#FFFFFF",
  statusWarning: "#F59E0B", statusSuccess: "#10B981", statusDanger: "#EF4444",
} };
const runtimeControls = [
  { type: "toggle", key: "fast", label: "加速" },
  { type: "select", key: "size", label: "规模", choices: [{ value: "large", label: "大" }, { value: "small", label: "小" }] },
];
const models = [
  { id: "wide", label: "A deliberately long model display name for the isolated UI", aliases: ["wide-alias"],
    defaultThinkingOptionId: "high", thinkingOptions: [{ id: "high" }, { id: "medium" }] },
  { id: "fast", label: "Fast", defaultThinkingOptionId: "low", thinkingOptions: [{ id: "low" }] },
];
type Commit = Parameters<InstanceType<typeof BotService>["commitDraft"]>[0];
type Selection = { start: number; end: number };
type Key = { key: string; shiftKey?: boolean; repeat?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number };
type Action = (...args: unknown[]) => unknown;
type KeyListener = (event: Key & { target: unknown; preventDefault(): void }) => void;

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    const result = read();
    if (result !== undefined) return result;
    await tick(2);
  }
  throw new Error("UI fixture did not reach the expected state");
}

async function setup(t: TestContext, theme = light, width = 375, nativeChat = true, web = true) {
  const root = await mkdtemp(join(tmpdir(), "bot-draft-ui-"));
  let disposeUi: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await disposeUi?.(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const persistence = new BotStore(join(root, "bots.json"), root);
  const service = new BotService(persistence);
  const provider = mockBotHost();
  type Rpc = (input: Commit, context: { paseo: typeof provider.paseo }) => Promise<
    Awaited<ReturnType<typeof service.commitDraft>> | { status: "unstarted"; error: string }
  >;
  let commit!: Rpc;
  type Chat = typeof service.chat;
  let chat!: (input: Parameters<Chat>[0], context: { paseo: typeof provider.paseo }) => Promise<
    Awaited<ReturnType<Chat>> | { status: "unstarted"; agentId: string; error: string } | { status: "ended"; agentId: string }>;
  const unregister = registerBots({
    addHook: () => () => {},
    handle(contract: { name: string }, handler: Rpc) {
      if (contract.name === shared.commitBotDraftRpc.name) commit = handler;
      if (contract.name === shared.botChatRpc.name) chat = handler as unknown as typeof chat;
    },
  } as unknown as Parameters<typeof registerBots>[0], persistence);
  disposeUi = unregister;
  assert.ok(commit);
  const bot = await service.create(shared.botDraftSchema.parse({
    name: "Preview 草稿验收", roleTitle: "Isolated provider",
    avatar: { kind: "icon", value: "Bot", accent: "#166534" },
    persona: { systemPrompt: "Fixture", tone: "" },
    runtime: { provider: "codex", model: "wide-alias", thinkingOptionId: "high" },
    scope: { mode: "selected_projects", projectIds: ["allowed"], defaultWorkspaceId: "project-workspace" },
  }));
  const requests: Commit[] = [];
  const opened: { agentId: string; serverId: string }[] = [];
  const verified: { id: string; hostId: string }[] = [];
  const pending = new Set<Promise<unknown>>();
  const track = <T,>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  const gates = new Set<() => void>();
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => {
      release = () => { gates.delete(release); resolve(); };
    });
    gates.add(release);
    return { promise, release };
  }

  let beforeRequest: (() => Promise<void>) | undefined;
  let afterRequest: (() => Promise<void>) | undefined;
  let mode: "screen" | "shortcut" | "new-workspace" = "screen";
  let params: Record<string, string> = {};
  const route = new EventTarget();
  const location = { href: "http://fixture.invalid/bots" };
  const body = {};
  const managementButton = {};
  const otherButton = {};
  let sidebar = false;
  let settingsPage = false;
  const errors: string[] = [];
  const reloads: string[] = [];
  const displayPrefs = { status: "ready", values: shared.botChatDisplaySettings.schema.parse({}), revision: "device",
    async save(values: { mode: string }, revision: string) {
      assert.equal(revision, "device");
      this.values = shared.botChatDisplaySettings.schema.parse(values);
      return true;
    }, async reload() { reloads.push("display"); }, async reset() { reloads.push("reset"); return true; } };
  const prefs = { status: "ready", values: shared.botsSettings.schema.parse({}), revision: "test", async reload() { reloads.push("reload"); },
    async save(values: typeof shared.DEFAULT_BOTS_SETTINGS) {
      z.json().parse(values);
      this.values = values;
      return true;
    } };
  let inputReady = true;
  const keyboard = new Set<KeyListener>();
  type PasteListener = (event: unknown) => void;
  const pasteListeners = new Set<PasteListener>();
  const elements = new Map<string, {
    addEventListener(name: string, listener: PasteListener): void;
    removeEventListener(name: string, listener: PasteListener): void;
    querySelector(): unknown; closest(): { setAttribute(name: string, value: string): void } }>();
  let selection: Selection | undefined;
  let inputValue = "";
  const webDocument = {
    hidden: false, activeElement: body, body,
    getElementById: (id: string) => elements.get(id),
    addEventListener(name: string, fn: KeyListener) { if (name === "keydown") keyboard.add(fn); },
    removeEventListener(name: string, fn: KeyListener) { if (name === "keydown") keyboard.delete(fn); },
  };
  const inputElement = {
    get value() { return inputValue; },
    offsetWidth: width - 32, offsetHeight: 120, getClientRects: () => inputReady ? [{}] : [],
    get selectionStart() { return selection?.start ?? null; },
    get selectionEnd() { return selection?.end ?? null; },
    focus() { webDocument.activeElement = inputElement; },
    setSelectionRange(start: number, end: number) { selection = { start, end }; },
  };
  function navigate(next: Record<string, string> = {}, target: typeof mode = "screen", focus = body) {
    params = next;
    mode = target;
    webDocument.activeElement = focus;
    location.href = "http://fixture.invalid/" + (mode === "screen" ? "bots" : "new") + "?" + new URLSearchParams(params);
    route.dispatchEvent(new Event("currententrychange"));
  }
  const anchor = { x: 90, y: 710 };
  const failures = { modes: false, providers: false, empty: false, controls: false, defaultModeId: undefined as string | undefined };
  const renderer = createRenderer(tree => {
    for (const node of findAll(tree, item => item.type === "Pressable" && !!item.props.ref)) {
      (node.props.ref as { current: unknown }).current = {
        measureInWindow: (callback: Action) => callback(anchor.x, anchor.y, 120, 34),
      };
    }
    elements.clear();
    for (const node of findAll(tree, item => typeof item.props.nativeID === "string")) {
      const input = findAll(node, item => item.type === "TextInput")[0];
      if (input?.props.accessibilityLabel === "首条消息") inputValue = String(input.props.value);
      const button = findAll(tree, item => item.type === "Pressable" && findAll(item, child => child === node).length > 0)[0];
      elements.set(node.props.nativeID as string, {
        addEventListener(name, listener) { if (name === "paste" && input) pasteListeners.add(listener); },
        removeEventListener(name, listener) { if (name === "paste") pasteListeners.delete(listener); },
        querySelector: () => input ? inputElement : null,
        closest: () => ({ setAttribute: (name, value) => { if (button) button.props[name] = value; } }),
      });
    }
  });
  let catalogReads = 0;
  let failCatalog = true;
  let source = "";
  const composer = { context: "new-workspace", get prompt() { return source; }, setPrompt(text: string) { source = text; } };
  let native: ReturnType<typeof makeNative> | undefined;
  let composerSnapshot: readonly unknown[] = [];
  function attach(value?: ReturnType<typeof makeNative>) {
    native = value;
    composerSnapshot = value ? [value] : [];
  }
  const host = { id: "test-host", label: "Mac Studio" };
  const hosts = [{ serverId: host.id, label: host.label }];
  const allBots = [bot];
  const liveAgents: { waitingOn?: number; parentAgentId?: string; labels?: Record<string,string>; model?: string; id: string; hostId: string; title: string; status: string; workspaceId: string; archivedAt?: string; attentionReason?: string; requiresAttention?: boolean; currentModeId?: string; lastActivityAt?: string; background?: boolean }[] = [];
  const probes = { lists: 0, individual: 0 };
  let delayTopics = false;
  const store = {
    create: service.create.bind(service),
    hostId: host.id as string | null, get bots() { return [...allBots]; }, loading: false, error: null,
    async update({ id, patch }: { id: string; patch: { avatar?: typeof bot.avatar; pinned?: boolean } }) {
      assert.equal(id, bot.id);
      if (patch.avatar) bot.avatar = patch.avatar;
      if (patch.pinned !== undefined) bot.pinned = patch.pinned;
      return bot;
    },
    chat: (input: Parameters<typeof service.chat>[0]) => track(chat(input, { paseo: provider.paseo })),
    handoff: (input: Parameters<typeof service.handoff>[0]) => track(service.handoff(input, provider.paseo).then(result => {
      Object.assign(bot, result.bot);
      return result;
    })),
    closeThread: (input: Parameters<typeof service.closeThread>[0]) => track(service.closeThread(input, provider.paseo)),
    selectThread: async ({ agentId }: { agentId: string }) => ({ agentId }),
    findAgent: async () => { throw new Error("Unexpected quick-start send"); },
    commitDraft(input: Commit) {
      requests.push(input);
      return track((async () => {
        await beforeRequest?.();
        const result = await commit(input, { paseo: provider.paseo });
        if (!delayTopics && result.status === "sent") Object.assign(bot, (await service.list()).bots[0]);
        await afterRequest?.();
        return result;
      })());
    },
  };
  const queries = new Map<string, { data?: unknown; error?: unknown; isFetching: boolean; isPending: boolean; isError: boolean; refetch(): Promise<void> }>();
  function useQuery(options: { queryKey: unknown; enabled?: boolean; queryFn(): Promise<unknown> }) {
    const key = JSON.stringify(options.queryKey);
    const cached = queries.get(key);
    if (cached) {
      if (options.enabled !== false && cached.isPending && !cached.isFetching) void cached.refetch();
      return cached;
    }
    const state = {
      data: undefined as unknown, error: undefined as unknown, isFetching: false, isPending: true, isError: false,
      refetch: async () => {
        state.isFetching = true;
        try { state.data = await options.queryFn(); state.error = undefined; state.isError = false; }
        catch (error) { state.error = error; state.isError = true; }
        finally { state.isFetching = false; state.isPending = false; }
      },
    };
    queries.set(key, state);
    if (options.enabled !== false) void state.refetch();
    return state;
  }
  const pointers = new Map<string, (event: { clientX: number }) => void>();
  const storage = new Map<string, string>();
  const scope = { globalThis: { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }, document: web ? webDocument : undefined, location, navigation: route,
    addEventListener(name: string, callback: (event: { clientX: number }) => void) { pointers.set(name, callback); },
    removeEventListener(name: string, callback: (event: { clientX: number }) => void) {
      if (pointers.get(name) === callback) pointers.delete(name);
    },
  },
    FileReader: class {
      result = "";
      onload?: () => void;
      readAsDataURL(file: { type: string; data: string }) {
        this.result = "data:" + file.type + ";base64," + file.data;
        queueMicrotask(() => this.onload?.());
      }
    },
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    setTimeout: (fn: () => void, delay: number) => {
      return setTimeout(fn, Math.min(delay, 5));
    },
  };
  const widget = (type: string) => (props: VNode["props"]): VNode => ({ type, props, key: null });
  const widgets = (names: string[]) => Object.fromEntries(names.map(name => [name, widget(name)]));
  let loadCommands = async () => [{ name: "explain", kind: "skill", description: "Explain", argumentHint: "" }];
  const watched = new Set<string>();
  let watchedStarts = 0;
  let richMessages = false;
  let failedTool = false;
  let missingHandle = false;
  const handles = new Map<string, unknown>();
  type QueueItem = { id: string; text: string };
  const queueListeners = new Map<string, (value: { held: boolean; items: QueueItem[] }) => void>();
  const refreshTimeline = new Map<string, () => void>();
  const projected = { distinctIds: false, limit: Infinity, calls: [] as string[] };
  function useBotHandle(id: string, hostId: string) {
    assert.equal(hostId, host.id);
    if (missingHandle) return null;
    if (!handles.has(id)) {
      const handle = provider.paseo.agents.ref(id);
      handles.set(id, {
        ...handle, id,
        commands: async () => ({ agentId: id, commands: await loadCommands() }),
        subscribe: () => () => {},
        queue: { subscribe(listener: (value: { held: boolean; items: QueueItem[] }) => void) {
          queueListeners.set(id, listener);
          return () => queueListeners.delete(id);
        } },
        timeline: {
          subscribe(listener: (value: { event: { type: string } }) => void) {
            watchedStarts++;
            watched.add(id);
            refreshTimeline.set(id, () => listener({ event: { type: "append" } }));
            return Object.assign(() => { watched.delete(id); refreshTimeline.delete(id); }, { ready: Promise.resolve() });
          },
          async refetch({ direction, cursor, projection }: { direction: string; cursor?: { seq: number }; projection: string }) {
            assert.equal(projection, "projected");
            projected.calls.push(direction);
            const page = await handle.timeline.refetch();
            const rows = page.entries.map(({ item }, i) => ({ seqStart: i, seqEnd: i,
              item: projected.distinctIds && item.type === "user_message" ? { ...item, clientMessageId: item.messageId, messageId: "provider-" + i } : item }));
            const end = direction === "before" ? cursor!.seq : rows.length;
            const start = direction === "after" ? cursor!.seq + 1 : Math.max(0, end - projected.limit);
            const entries: unknown[] = rows.slice(start, end);
            if (failedTool) entries.push({ seqStart: end, seqEnd: end, item: { type: "tool_call", name: "shell", status: "failed" } });
            return { ...page, agentId: id, epoch: "fixture", entries, hasOlder: start > 0,
              startCursor: rows.length ? { epoch: "fixture", seq: start } : null,
              endCursor: rows.length ? { epoch: "fixture", seq: end - 1 } : null };
          },
        },
      });
    }
    return handles.get(id);
  }
  const bindings = new Map<string, import("../shared/upstream-bots").UpstreamBinding>();
  let avatarKeySource: "saved" | "environment" | "none" = "saved";
  const avatarKeyCalls: Array<string | null> = [];
  const mods: Record<string, unknown> = {
    "../../shared/upstream-bots": upstreamContracts,
    react: { ...renderer.react, memo: <T,>(component: T) => component }, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { ...widgets(["Modal", "Image", "ScrollView", "Text", "View", "Pressable", "ActivityIndicator", "KeyboardAvoidingView", "Switch"]),
      StyleSheet: { hairlineWidth: 1 }, TextInput: widget("TextInput"),
      Platform: { OS: "web", select: (options: { web: string }) => options.web },
      Animated: { View: widget("AnimatedView"), Value: class { interpolate() { return "0deg"; } setValue() {} },
        loop: () => ({ start() {}, stop() {} }), timing() {} }, Easing: { linear() {} },
      useWindowDimensions: () => ({ width, height: 812 }) },
    "@getpaseo/plugin/client/ui": {
      ...(nativeChat ? widgets(["AgentChat"]) : {}),
      ...widgets(["Combobox", "Icon", "ProviderIcon", "TextInput", "ScrollView", "SettingsCard", "SettingsSelect", "SettingsSection", "SettingsInput", "SettingsSwitch"]),
      SidebarRow: ({ id, icon, label, onPress, active, trailing }: VNode["props"]) => ({
        type: "SidebarRow", key: null, props: { id, icon, label, active, children: [
          { type: "Pressable", key: null, props: { onPress, accessibilityLabel: label, children: label } }, trailing,
        ] },
      }),
      Modal: Object.assign(widget("Modal"), { Content: widget("ModalContent") }),
      useToast: () => ({ show() {}, error(message: string) { errors.push(message); } }),
    },
    "@getpaseo/plugin/client": {
      useHosts: () => hosts, useProjects: () => [], useWorkspaces: () => [], useProject: () => null, useWorkspace: () => null,
      useSettings: (contract: unknown) => contract === shared.botChatDisplaySettings ? displayPrefs : prefs,
      useAgents: (query: { hosts: string[]; where(agent: typeof liveAgents[number]): boolean; groupBy(agent: typeof liveAgents[number]): unknown }) => {
        probes.lists++;
        assert.deepEqual(query.hosts, store.hostId ? [store.hostId] : []);
        const matches = liveAgents.map(a => {
          const owner = allBots.find(entry => entry.threads.some(thread => thread.agentId === a.id));
          return { metadata: { [shared.BOT_ID_METADATA_KEY]: owner?.id }, ...a };
        }).filter(a => query.where(a));
        return matches.map(agent => query.groupBy(agent));
      },
      useRpc: (contract: { name: string }) => async (input: unknown) => {
        if (contract.name === "bots.upstream.list") return { bots: [{ id: "original", name: "原版助手", provider: "codex" }], bindings: [...bindings.values()] };
        if (contract.name === "bots.upstream.save") {
          const binding = upstreamContracts.upstreamBindingSchema.parse(input);
          bindings.set(binding.botId, binding);
          return binding;
        }
        if (contract.name === "bots.upstream.delete") return bindings.delete((input as { botId: string }).botId);
        if (contract.name === "bots.avatar.generate") return { id: "b".repeat(32) };
        if (contract.name === "bots.avatar.preview") return { state: "ready", image: "fixture" };
        if (contract.name === "bots.avatar.apply") return { id: "b".repeat(32) };
        if (contract.name === shared.avatarKeyStatusRpc.name) return { source: avatarKeySource };
        if (contract.name === shared.saveAvatarKeyRpc.name) {
          const next = (input as { key: string | null }).key;
          avatarKeyCalls.push(next);
          avatarKeySource = next ? "saved" : "none";
          return { source: avatarKeySource };
        }
        throw new Error("Unexpected RPC");
      },
      useComposer: () => composer, useComposers: () => composerSnapshot, useNewWorkspace: () => ({ host }),
      usePaseo: () => ({
        providers: {
          snapshot: async () => ({ entries: [{ provider: "codex", label: "OpenAI Codex", defaultModeId: failures.defaultModeId }, { provider: "antigravity" }] }),
          listAvailable: async () => failures.providers ? { providers: [], error: "offline" } :
            ({ providers: failures.empty ? [] : [{ provider: "codex", available: true }, { provider: "antigravity", available: true }] }),
          listControls: async (input: { provider: string }) => {
            assert.match(input.provider, /^(codex|antigravity)\//);
            if (failures.controls) return { error: "offline" };
            return { controls: runtimeControls, options: { fast: false } };
          },
          listModes: async () => failures.modes ? { error: "offline" } :
            { modes: [{ id: "full-access", description: "所有操作无需确认", icon: "shield-alert" }, { id: "ask", label: "ask" }] },
          listModels: async (id: string) => {
            if (id === "antigravity") return { models: [{ id: "gemini", label: "Gemini", defaultThinkingOptionId: "medium", thinkingOptions: [{ id: "high" }, { id: "medium" }] }] };
            assert.equal(id, "codex");
            catalogReads++;
            if (failCatalog) throw new Error("fixture catalog unavailable");
            return { models };
          },
        },
        agents: { ref: (ref: { id: string; hostId: string }) => {
          verified.push(ref);
          assert.equal(ref.hostId, host.id);
          return provider.paseo.agents.ref(ref.id);
        } },
      }),
    },
    "@tanstack/react-query": {
      useQuery,
      useQueryClient: () => ({
        async cancelQueries() {},
        setQueryData(queryKey: unknown, data: unknown) {
          const cached = queries.get(JSON.stringify(queryKey));
          if (cached) cached.data = data;
        },
      }),
    },
    "../../shared/factory": factory, "../../shared/factory-card": cards,
    "../../shared/quick-choices": choices, "../../shared/rich-reply": rich, "../quick-choices/model": choiceModel,
    "../rich-reply/card": { RichReplyCardContent: widget("RichCard") },
    "../factory/conversation-card": { ConversationCard: widget("FactoryCard") },
    "../insights/projects": { useVisibleProjects: () => [] },
    "../factory/store": { useFactoryFeed: () => ({ runs: [] }) },
    "./management-tabs": { BotMemoryTab: widget("Memory"), BotSchedulesTab: widget("Schedules") },
    "../../shared/bot-messages": botMessages, "../../shared/bots": shared, "./tokens": tokens, "../ui/tokens": tokens,
    "../ui/settings-page": { SettingsFeedback: widget("SettingsFeedback") },
    "./store": { useBots: () => store, useBotHandle }, "./chat-transcript": { ChatTranscript: (props: VNode["props"]) => {
      if (!richMessages) return widget("Transcript")(props);
      const render = props.renderAssistant as Action;
      const children = [
        ...(props.messages as unknown[]).map(item => (props.actions as Action)(item)),
        render({ id: "rich", role: "assistant", text: '~~~reply\n{"summary":"Summary"}\n~~~\n~~~choices\n{"options":[{"label":"继续"},{"label":"暂停"}]}\n~~~' }, false),
        render({ id: "factory", role: "assistant", text: '```factory\n{"runId":"run-1"}\n```' }, false),
      ];
      return widget("Transcript")({ ...props, children });
    } }, "./model": model,
    "../factory/model": { formatCompactTime: () => "" },
    "./identity": { BotIdentity: widget("Identity"), BotAvatar: widget("Avatar"), botRuns: () => [], useBotAgent: () => { probes.individual++; return null; } },
    "./task-workspaces": { TaskWorkspaces: widget("TaskWorkspaces") },
    "./adopt-modal": { AdoptModal: widget("AdoptModal") },
  };
  function load(name: string, path: string) {
    const exports: Record<string, unknown> = {};
    compileTsx(new URL(path, import.meta.url), scope)(exports, id => {
      assert.ok(id in mods, `Unexpected fixture import: ${id}`);
      return mods[id];
    });
    mods[name] = exports;
    return exports;
  }
  load("../ui/primitives", "../client/ui/primitives.tsx");
  for (const name of ["logic", "native", "theme", "columns"]) load("./" + name, "../client/bots/" + name + ".ts");
  const launch = load("./launch", "../client/bots/launch.ts") as { createBotLauncher: typeof import("../client/bots/launch").createBotLauncher };
  const editor = load("./bot-editor-modal", "../client/bots/bot-editor-modal.tsx");
  const actualEditor = editor.BotEditorModal;
  let submitEditor!: (value: typeof bot) => Promise<void>;
  editor.BotEditorModal = (props: VNode["props"]) => {
    submitEditor = props.onSave as typeof submitEditor;
    return { type: actualEditor, key: null, props };
  };
  load("./chat-display", "../client/bots/chat-display.ts");
  load("./chat-stream", "../client/bots/chat-stream.ts");
  for (const name of ["Options", "Composer", "ChatPaneFrame", "FindBar", "Stream"]) load("./" + name, "../client/bots/" + name + ".tsx");
  load("./topic-model", "../client/bots/topic-model.tsx");
  load("./UserBubble", "../client/bots/UserBubble.tsx");
  load("./draft", "../client/bots/draft.tsx");
  load("./use-open-topic", "../client/bots/use-open-topic.ts");
  load("./inspector-pane", "../client/bots/inspector-pane.tsx");
  load("./activity", "../client/bots/activity.tsx");
  const { BotsSidebarItem } = load("./panel-header", "../client/bots/panel-header.tsx");
  load("./DispatchProgress", "../client/bots/DispatchProgress.tsx");
  load("./chat-pane", "../client/bots/chat-pane.tsx");
  for (const name of ["BotPanel", "BotSidebar", "BotsSurface"]) load("./" + name, "../client/bots/" + name + ".tsx");
  mods["../outline/panel"] = { OutlinePanel: widget("OutlinePanel") };
  load("./panel", "../client/bots/panel.tsx");
  load("./use-upstream", "../client/bots/use-upstream.ts");
  load("./upstream-settings", "../client/bots/upstream-settings.tsx");
  const { BotsSettingsScreen } = load("./settings-screen", "../client/bots/settings-screen.tsx");
  const { BotsScreen } = load("./screen", "../client/bots/screen.tsx");
  load("../web", "../client/web.ts");
  load("./topic-picker", "../client/bots/topic-picker.tsx");
  const { BotComposer, BotShortcuts } = load("./quick-start", "../client/bots/quick-start.tsx");
  let deferDraftRoute = false;
  const openScreen = (next: { params?: Record<string, string> }) => {
    const open = () => navigate(next.params, "screen", webDocument.activeElement === managementButton ? managementButton : body);
    if (deferDraftRoute && next.params?.draftId) queueMicrotask(open);
    else open();
  };
  const launcher = launch.createBotLauncher(openScreen as Parameters<typeof launch.createBotLauncher>[0]);
  const screenProps = { host, theme, layout: { compact: width <= 375, platform: "web" }, launcher, openScreen: launcher.openScreen, openSettings() {},
      composers: ({ agentId }: { agentId: string }) => native && native.agent.id === agentId ? composerSnapshot : [],
      navigation: { openAgent(target: typeof opened[number]) { opened.push(target); navigate(); } },
  };
  const render = () => renderer.render({
    type: renderer.reactRuntime.Fragment, key: null, props: { children: [
      sidebar && { type: BotsSidebarItem, key: "sidebar", props: { ...screenProps, currentScreen: mode === "screen" && !settingsPage ? { screenId: "bots", params } : undefined } },
      { key: null, type: settingsPage ? BotsSettingsScreen : mode === "screen" ? BotsScreen : mode === "new-workspace" ? BotShortcuts : BotComposer,
        props: { ...screenProps, params } },
    ] },
  });
  const buttons = (label: string) => findAll(render(), node => node.type === "Pressable" &&
    (node.props.accessibilityLabel === label || collectText(node).trim() === label));
  const button = (label: string) => buttons(label)[0];
  const press = (label: string) => {
    const target = button(label);
    assert.ok(target, `Missing button: ${label} in ${collectText(render())}`);
    assert.notEqual(target.props.disabled, true, label);
    (target.props.onPress as Action)();
  };
  const input = () => findAll(render(), node => node.type === "TextInput" && node.props.accessibilityLabel === "首条消息")[0];
  const change = (text: string) => {
    const onChangeText = input().props.onChangeText as Action;
    inputValue = text;
    onChangeText(text);
  };
  const select = () => button("本话题模型");
  const draft = (): TopicDraft => {
    const value = launcher.getDraft(host.id, bot.id, params.draftId);
    assert.ok(value);
    return value;
  };
  disposeUi = async () => {
    for (const release of [...gates]) release();
    navigate(); renderer.render({ type: renderer.reactRuntime.Fragment, key: null, props: {} });
    await Promise.allSettled([...pending]);
    await unregister();
  };
  return {
    launcher, provider, host, hosts, bot, service, requests, opened, watched, verified, probes, allBots, liveAgents, store,
    commands(callback: typeof loadCommands) { loadCommands = callback; },
    projected, refreshTimeline,
    emitQueue(id: string, items: QueueItem[]) {
      const emit = queueListeners.get(id);
      assert.ok(emit);
      emit({ held: false, items });
    },
    pointers, watchedStarts: () => watchedStarts, withMessages() { richMessages = true; }, withFailure() { failedTool = true; },
    bindings, avatarKeyCalls, prefs, displayPrefs, errors, reloads, settings() { settingsPage = true; }, getParams: () => params,
    showSidebar() { sidebar = true; },
    submitEditor: (value: typeof bot) => submitEditor(value),
    delayTopics() { delayTopics = true; },
    delayDraftRoute() { deferDraftRoute = true; },
    setMissingHandle(value: boolean) { missingHandle = value; },
    anchor, failures, gate, attach, navigate, render, button, press, input, change, select, draft,
    openDraft() {
      webDocument.activeElement = otherButton;
      const active = launcher.getActive(host.id, bot.id);
      press(active?.text && !active.fork && !active.operation ? bot.name + " · 草稿 · " + active.text : "新话题 " + bot.name);
      render();
    },
    pause(hook?: () => Promise<void>) { beforeRequest = hook; },
    afterRequest(hook?: () => Promise<void>) { afterRequest = hook; },
    catalogReady() { failCatalog = false; },
    reads: () => catalogReads,
    source: () => source,
    setSource(value: string) { source = value; },
    selection: () => selection,
    paste(files: { type: string; data: string; size: number }[], items = true) {
      render();
      let prevented = false;
      const clipboardData = { files, items: items ? files.map(file => ({
        kind: "file", type: file.type, getAsFile: () => file,
      })) : [{ kind: "string", type: "text/plain" }] };
      assert.ok(pasteListeners.size <= 1);
      for (const listener of pasteListeners) listener({ clipboardData, preventDefault() { prevented = true; } });
      return prevented;
    },
    key(event: Key) {
      let prevented = false;
      for (const listener of keyboard) listener({ ...event, target: inputElement, preventDefault() { prevented = true; } });
      return prevented;
    },
    active: () => webDocument.activeElement === inputElement,
    selectRange(start: number, end: number) { inputElement.setSelectionRange(start, end); },
    typeIntoFocusedDraft(text: string) {
      assert.equal(webDocument.activeElement, inputElement);
      const value = draft().text;
      const { start, end } = selection ?? { start: value.length, end: value.length };
      inputElement.setSelectionRange(start + text.length, start + text.length);
      change(value.slice(0, start) + text + value.slice(end));
    },
    focusTarget: () => webDocument.activeElement === inputElement ? "textarea" :
      webDocument.activeElement === managementButton ? "management" : webDocument.activeElement === otherButton ? "other" : "body",
    openSidebarManagement() {
      sidebar = true;
      webDocument.activeElement = managementButton;
      press("Bots");
      render();
    },
    backToDraft(draft: TopicDraft) {
      navigate({ hostId: draft.hostId, botId: draft.botId, draftId: draft.id }, "screen", webDocument.activeElement);
      render();
    },
    backToManagement(onRouteChanged?: () => void) {
      navigate({}, "screen", body);
      onRouteChanged?.();
      render();
    },
    setInputReady(ready: boolean) { inputReady = ready; },
    focusOther() { webDocument.activeElement = otherButton; },
  };
}

function makeNative(agentId: string, botId: string, initial = "", onFocus?: () => void) {
  const writes: string[] = [], selections: Selection[] = [];
  return {
    context: "agent", agent: { id: agentId, metadata: { [shared.BOT_ID_METADATA_KEY]: botId } },
    prompt: initial, writes, selections, focusCalls: 0,
    setPrompt(text: string) { this.prompt = text; writes.push(text); },
    async focus(options?: { selection: Selection }) {
      this.focusCalls++;
      if (options) selections.push(options.selection);
      onFocus?.();
    },
  };
}

function geometry(button: VNode) {
  const iconSize = button.props.accessibilityLabel === "添加附件" ? 14 : 16;
  const { minHeight, minWidth, paddingHorizontal, paddingVertical, gap, maxWidth } =
    (button.props.style as (state: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
  const slot = findAll(button, node => node.type === "View" && typeof node.props.style === "object" &&
    (node.props.style as { width?: number }).width === iconSize)[0];
  assert.ok(slot, "icon and spinner share a fixed slot");
  return { minHeight, minWidth, paddingHorizontal, paddingVertical, gap, maxWidth, slot: slot.props.style };
}

function observeBusy(h: Awaited<ReturnType<typeof setup>>, label: string, expected: ReturnType<typeof geometry>, progress: string) {
  const button = h.button(label);
  assert.ok(button, label);
  assert.deepEqual(geometry(button), expected);
  assert.equal(expected.minHeight, label === "添加附件" ? 36 : 44);
  assert.equal(button.props.disabled, true);
  assert.equal((button.props.accessibilityState as { busy: boolean }).busy, true);
  assert.equal(button.props["aria-busy"], "true");
  assert.equal(findAll(button, node => node.type === "ActivityIndicator").length, 1);
  assert.equal(findAll(button, node => node.type === "Icon").length, 0);
  assert.match(collectText(h.render()), new RegExp(progress));
  return button;
}

function style(node: VNode) {
  return node.props.style as Record<string, unknown>;
}

test("an uncached upstream sidebar click uses host navigation exactly once, including across hosts", async t => {
  const h = await setup(t);
  const ref = { kind: "agent" as const, hostId: "remote", id: "phone", key: '["remote","phone"]' };
  h.launcher.openUpstream(ref);
  const route = h.getParams();
  assert.deepEqual(Object.keys(route), ["upstreamRequest"]);
  h.render();
  assert.deepEqual(h.opened, [{ serverId: ref.hostId, agentId: ref.id }]);
  h.render();
  h.navigate(route);
  h.render();
  assert.equal(h.opened.length, 1);
  assert.deepEqual(h.errors, []);
});

test("panel avatar preview only updates the avatar after explicit confirmation", async t => {
  const h = await setup(t, light, 1000);
  const before = h.bot.avatar;
  h.press("操作菜单 " + h.bot.name);
  h.press("查看档案 " + h.bot.name);
  h.press(`为 ${h.bot.name} 生成头像`);
  const modal = findAll(h.render(), node => node.type === "Modal")[0];
  const generate = findAll(modal, node => node.type === "Pressable" && collectText(node).trim() === "AI 生成头像")[0];
  (generate.props.onPress as Action)();
  const preview = await until(() => findAll(h.render(), node => node.type === "Image")[0]);
  assert.equal(h.bot.avatar, before);
  assert.equal(h.button("使用并保存").props.disabled, true);
  (preview.props.onLoad as Action)();
  h.press("使用并保存");
  await until(() => h.bot.avatar.kind === "generated" ? true : undefined);
  assert.deepEqual(h.bot.avatar, { ...before, kind: "generated", value: "b".repeat(32) });
});

test("host sidebar has one Bots row and opens the panel even with pinned Bots and legacy preferences", async t => {
  const h = await setup(t, dark, 1024);
  h.showSidebar();
  h.bot.pinned = true;
  h.allBots.push({ ...h.bot, id: "second", name: "Other" });
  h.prefs.values.companionLimit = 1;
  h.navigate({}, "new-workspace");
  const rows = () => findAll(h.render(), n => n.type === "SidebarRow");
  assert.deepEqual(rows().map(({ props }) => [props.id, props.icon, props.label, props.active]),
    [[undefined, "Bot", "Bots", false]]);
  assert.equal(h.probes.lists, 0);
  h.press("Bots");
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  assert.ok(h.button("收起 Other 的话题"));
  h.navigate({ botId: h.bot.id, action: "profile" });
  h.probes.lists = 0;
  const [row] = rows();
  assert.equal(h.probes.lists, 1);
  assert.equal(row.props.active, true);
  assert.deepEqual(findAll(row, n => n.type === "Pressable").map(n => n.props.accessibilityLabel), ["Bots"]);
  assert.equal(findAll(row, n => n.type === "Icon").length, 0);
  assert.equal(h.button("折叠 Bots"), undefined);
  assert.equal(h.button("展开 Bots"), undefined);
  assert.equal(h.button(h.bot.name + " 更多操作"), undefined);
  h.press("Bots");
  assert.deepEqual(h.getParams(), {});
});

test("multi-host sidebar and panel identify their host and keep the other host inactive", async t => {
  const h = await setup(t, light, 1100);
  h.hosts.push({ serverId: "remote", label: "A7800" });
  h.showSidebar();
  h.navigate({ hostId: "remote" });
  const row = () => findAll(h.render(), n => n.type === "SidebarRow")[0];
  assert.equal(row().props.active, false);
  assert.equal(row().props.id, undefined);
  h.press("Bots · Mac Studio");
  assert.equal(h.getParams().hostId, h.host.id);
  assert.equal(row().props.active, true);
  const headings = () => findAll(h.render(), n => n.props.accessibilityRole === "header").map(collectText);
  assert.ok(headings().some(text => text.includes("Mac Studio") && text.includes(h.bot.name)));
  h.hosts[0].label = "A7800 Lab";
  assert.equal(row().props.label, "Bots · A7800 Lab");
  assert.ok(headings().some(text => text.includes("A7800 Lab")));
});

test("compact Bot editor uses a tall sheet, clear placeholders and explicit confirmation by default", async t => {
  const h = await setup(t, light, 390);
  h.press("新建 Bot");
  const form = h.render();
  assert.ok(findAll(form, n => n.type === "View" && style(n)?.height === "92%").length);
  for (const placeholder of ["例如：阿明、小禾", "例如：研发助理、代码审查员"]) {
    assert.ok(findAll(form, n => n.type === "TextInput" && n.props.placeholder === placeholder).length);
  }
  h.press("展开高级设置");
  assert.equal((h.button("逐项确认").props.accessibilityState as { selected: boolean }).selected, true);
  assert.match(collectText(h.render()), /自动交接/);
  const memory = () => h.button("注入长期记忆");
  assert.equal(memory().props.accessibilityRole, "switch");
  h.press("注入长期记忆");
  assert.equal((memory().props.accessibilityState as { checked: boolean }).checked, false);
  assert.doesNotMatch(collectText(h.render()), /记忆注入字符上限/);
  h.press("取消");
});

test("Bots settings omit legacy sidebar controls and preserve legacy values when saving", async t => {
  const h = await setup(t);
  h.settings();
  const legacy = { companionLimit: 4, companionOrder: [h.bot.id], companionsCollapsed: true };
  Object.assign(h.prefs.values, legacy);
  const tree = h.render();
  assert.equal(findAll(tree, n => n.type === "SettingsSection" && n.props.title === "Bots 侧栏").length, 0);
  assert.doesNotMatch(collectText(tree), /显示的置顶 Bot 数量|置顶的 Bot 会显示/);
  const before = { ...h.prefs.values };
  h.press("每个 Bot 独立项目");
  h.press("保存 Bot 设置");
  await tick(0);
  assert.deepEqual(h.prefs.values, { ...before, projectMode: "per_bot" });
});

async function panelFixture(t: TestContext) {
  const h = await setup(t, dark, 220);
  h.bot.pinned = true;
  h.showSidebar();
  const add = (id: string, status: string, time: string) => {
    h.bot.threads.push({ agentId: id, createdAt: new Date().toISOString(), workspaceId: "ws" });
    const agent = { id, hostId: h.host.id, workspaceId: "ws", title: id, status, lastActivityAt: time };
    h.liveAgents.push(agent);
    return h.liveAgents.at(-1)!;
  };
  const resume = () => {
    const target = findAll(h.render(), n => n.type === "Pressable" &&
      String(n.props.accessibilityLabel).startsWith("继续 " + h.bot.name + "，"))[0];
    assert.ok(target);
    (target.props.onPress as Action)();
  };
  return { ...h, add, resume };
}

test("panel ignores stale topic selections and rejects mismatched results", async t => {
  const h = await panelFixture(t);
  h.add("one", "idle", "1");
  const gate = h.gate();
  h.store.selectThread = async () => { await gate.promise; return { agentId: "one" }; };
  h.resume();
  h.store.hostId = null;
  h.render();
  gate.release();
  await tick(0);
  h.store.hostId = h.host.id;
  assert.deepEqual(h.getParams(), {});
  h.store.selectThread = async () => ({ agentId: "other" });
  h.resume();
  await tick(0);
  assert.match(collectText(h.render()), /话题归属已变化/);
  assert.deepEqual(h.getParams(), {});
});

test("Bots list resumes latest valid chat, expands a specific chat and starts a draft without sending", async t => {
  const h = await panelFixture(t);
  h.resume();
  const draft = h.draft();
  h.press("Bots");
  h.resume();
  assert.equal(h.draft(), draft);
  assert.equal(h.requests.length, 0);
  h.navigate();
  h.add("older", "idle", "2026-01-01");
  h.add("newer", "running", "2026-01-02");
  h.add("excluded", "idle", "2026-01-03").background = true;
  h.resume();
  h.launcher.leave();
  await tick(0);
  assert.equal(h.opened.length, 0);
  h.resume();
  await tick(0);
  assert.equal(h.opened.length, 0);
  assert.equal(h.getParams().chatId, "newer");
  h.press("Bots");
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  assert.equal(h.button("进入会话 excluded"), undefined);
  assert.ok(findAll(h.render(), n => n.type === "Pressable" && String(n.props.accessibilityLabel).includes("会话归属不匹配") && !n.props.disabled).length);
  h.press("进入会话 older");
  await tick(0);
  assert.equal(h.opened.length, 0);
  assert.equal(h.getParams().chatId, "older");
  h.press("Bots");
  h.press("收起 " + h.bot.name + " 的话题");
  assert.equal(h.button("进入会话 older"), undefined);
});

test("stale draft links do not prevent resuming a pinned Bot", async t => {
  const h = await panelFixture(t);
  h.add("latest", "idle", "2026-01-01");
  h.navigate({ botId: h.bot.id, draftId: "expired" });
  h.press("Bots");
  h.resume();
  await tick(0);
  h.render();
  assert.equal(h.opened.length, 0);
  assert.equal(h.getParams().chatId, "latest");
});

test("profile and expanded list agree on fallback titles and invalid activity", async t => {
  const h = await setup(t, dark, 1000);
  h.bot.threads.push({ agentId: "invalid", createdAt: new Date().toISOString(), workspaceId: "ws" });
  h.liveAgents.push({ id: "invalid", hostId: h.host.id, workspaceId: "ws", status: "running", title: "invalid" });
  h.liveAgents[0].workspaceId = "other";
  h.bot.threads.push({ agentId: "saved", createdAt: new Date().toISOString(), workspaceId: "ws" });
  const fallback = model.threadDisplayTitle(h.bot.threads[1], 1);
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  assert.ok(h.button("进入会话 " + fallback));
  h.navigate({ botId: h.bot.id, action: "profile" });
  assert.ok(h.button("打开话题 " + fallback));
  for (const prefix of ["进入会话 ", "打开话题 "]) {
    const entry = h.button(prefix + "invalid，话题工作区不匹配");
    assert.equal(entry.props.disabled, false);
    assert.equal(findAll(entry, node => node.props.accessibilityLabel === "运行中").length, 0);
  }
});

test("pinning stays in the panel and moves the Bot above unpinned entries", async t => {
  const h = await setup(t, light, 1024);
  h.showSidebar();
  h.bot.pinned = false;
  h.allBots.push({ ...h.bot, id: "other", name: "000" });
  const order = () => findAll(h.render(), n => n.type === "Pressable" &&
    String(n.props.accessibilityLabel).startsWith("收起 ")).map(n => n.props.accessibilityLabel);
  const original = order();
  assert.equal(original[0], "收起 000 的话题");
  h.press("操作菜单 " + h.bot.name);
  h.press("置顶");
  await tick(0);
  assert.deepEqual(order(), [...original].reverse());
  assert.equal(findAll(h.render(), n => n.type === "SidebarRow").length, 1);
  h.press("操作菜单 " + h.bot.name);
  h.press("取消置顶");
  await tick(0);
  assert.deepEqual(order(), original);
});

test("Bots panel projects 100 topics in one host-scoped query and drops stale signals", async t => {
  const h = await setup(t, dark, 1024);
  for (let i = 0; i < 10; i++) {
    const bot = i ? { ...h.bot, id: "bot-" + i, name: "Other " + i, threads: [] } : h.bot;
    if (i) h.allBots.push(bot);
    for (let j = 0; j < 10; j++) {
      const id = i + "-" + j;
      bot.threads.push({ agentId: id, workspaceId: "ws", createdAt: new Date().toISOString() });
      h.liveAgents.push({ id, hostId: h.host.id, workspaceId: "ws", title: "Live " + id, status: "idle" });
    }
  }
  h.liveAgents.push({ ...h.liveAgents[0], hostId: "foreign", title: "Wrong host", attentionReason: "permission", currentModeId: "full-access" });
  h.probes.lists = h.probes.individual = 0;
  h.navigate({ botId: h.bot.id, action: "profile" });
  const body = collectText(h.render());
  assert.deepEqual(h.probes, { lists: 1, individual: 0 });
  assert.match(body, /Live /);
  assert.doesNotMatch(body, /Wrong host|待审批|权限不一致/);
  for (const agent of h.liveAgents) agent.workspaceId = "other";
  assert.match(collectText(h.render()), /工作区不匹配/);
  h.store.hostId = null;
  assert.doesNotMatch(collectText(h.render()), /Live |工作区不匹配/);
  h.store.hostId = h.host.id;
  h.liveAgents.length = 0;
  assert.doesNotMatch(collectText(h.render()), /Live |工作区不匹配/);
});

test("Bots panel searches topics, changes layout and opens only the requested thread", async t => {
  const h = await setup(t, dark, 1024);
  const topic = { agentId: "example", title: "检查自动命名", workspaceId: "ws", createdAt: new Date().toISOString() };
  h.bot.threads.push(topic, { ...topic, agentId: "second", title: "置顶示例", pinned: true });
  const layout = (width: number) => {
    const root = findAll(h.render(), n => n.type === "View" && !!n.props.onLayout)[0];
    (root.props.onLayout as Action)({ nativeEvent: { layout: { width } } });
  };
  layout(1024);
  h.press("操作菜单 " + h.bot.name);
  h.press("查看档案 " + h.bot.name);
  const titles = findAll(h.render(), n => n.type === "Pressable" && String(n.props.accessibilityLabel).startsWith("打开话题 "))
    .map(n => n.props.accessibilityLabel);
  assert.deepEqual(titles, ["打开话题 置顶示例", "打开话题 检查自动命名"]);
  assert.ok(h.button(`为 ${h.bot.name} 生成头像`));
  assert.ok(h.button("取消置顶话题 置顶示例"));
  const field = findAll(h.render(), node => node.type === "TextInput" && node.props.accessibilityLabel === "搜索话题")[0];
  (field.props.onChangeText as Action)("自动命名");
  assert.equal(h.button("打开话题 置顶示例"), undefined);
  assert.ok(h.button("打开话题 检查自动命名"));
  layout(350);
  h.press("Bots");
  h.press("操作菜单 " + h.bot.name);
  const item = findAll(h.render(), node => node.type === "Pressable" && String(node.props.accessibilityLabel).startsWith("查看档案 "))[0];
  assert.ok(item);
  (item.props.onPress as Action)();
  assert.deepEqual(h.opened, []);
  h.press("打开话题 检查自动命名");
  await tick(0);
  assert.deepEqual(h.opened, []);
  assert.equal(h.getParams().chatId, topic.agentId);
});

for (const width of [1440, 375]) {
  test(`sidebar management back restores the draft selection at ${width}px without stealing Tab focus`, async t => {
    const h = await setup(t, dark, width);
    h.openDraft();
    h.change("v184本地草稿");
    const draft = h.draft();
    const selection = { start: 4, end: 6 };
    await until(() => h.active() ? true : undefined);
    h.selectRange(selection.start, selection.end);
    h.openSidebarManagement();
    assert.equal(h.focusTarget(), "management");
    h.backToDraft(draft);
    await until(() => { h.render(); return h.active() ? true : undefined; });
    assert.deepEqual(h.selection(), selection);
    h.typeIntoFocusedDraft("续写");
    assert.equal(h.input().props.value, "v184续写草稿");
    assert.equal(h.key({ key: "Tab" }), false);

    h.openSidebarManagement();
    h.setInputReady(false);
    h.backToDraft(draft);
    h.render();
    h.focusOther();
    h.setInputReady(true);
    // Drain the two animation frames scheduled by the draft.
    await new Promise<void>(resolve => setTimeout(() => setTimeout(resolve, 0), 0));
    assert.equal(h.focusTarget(), "other");
    assert.equal(h.requests.length + h.provider.calls.create + h.provider.sent.length, 0);
  });

  for (const replace of [false, true]) {
    test(`double back restores the second draft view's ${replace ? "range" : "caret"} at ${width}px`, async t => {
      const h = await setup(t, dark, width);
      h.openDraft();
      h.change("前续写尾");
      const draft = h.draft();
      await until(() => h.active() ? true : undefined);
      h.selectRange(3, 3);
      h.openSidebarManagement();
      h.openDraft();
      assert.strictEqual(h.draft(), draft);
      await until(() => { h.render(); return h.active() ? true : undefined; });
      assert.deepEqual(h.selection(), { start: 3, end: 3 });
      h.typeIntoFocusedDraft("双");
      assert.equal(h.input().props.value, "前续写双尾");
      if (replace) h.selectRange(1, 3);
      const selection = replace ? { start: 1, end: 3 } : { start: 4, end: 4 };
      assert.deepEqual(h.selection(), selection);

      // Simulate a host clearing the departing editor's DOM selection between
      // the history notification and React's cleanup, without a select event.
      h.backToManagement(() => h.selectRange(3, 3));
      h.backToDraft(draft);
      await until(() => { h.render(); return h.active() ? true : undefined; });
      assert.deepEqual(h.selection(), selection);
      h.typeIntoFocusedDraft("验");
      assert.equal(h.input().props.value, replace ? "前验双尾" : "前续写双验尾");
      assert.equal(h.requests.length + h.provider.calls.create + h.provider.sent.length, 0);
    });
  }
}

test("rendered draft retries the catalog and sends the selected model once via keyboard while protecting IME", async t => {
  const h = await setup(t, dark, 1440);
  h.openDraft();
  h.change("  模型首发原文  ");
  await until(() => { h.render(); return h.reads() || undefined; });
  assert.equal(h.button("重试模型目录"), undefined);
  h.press("本话题模型");
  await until(() => h.button("重试模型目录"));
  assert.equal(h.provider.calls.create + h.provider.calls.workspaces, 0);
  h.catalogReady();
  h.press("重试模型目录");
  await until(() => h.select()?.props.accessibilityHint === models[0].label ? true : undefined);
  assert.equal(h.reads(), 2);
  h.press("关闭模型选择");
  assert.equal(h.select().props.accessibilityHint, models[0].label);
  await until(() => h.button("加速"));
  h.press("加速");
  assert.deepEqual(h.draft().options, { fast: true });
  h.press("本话题模型");
  const options = findAll(h.render(), n => n.type === "Pressable" && models.some(m => m.label === n.props.accessibilityLabel));
  assert.deepEqual(options.map(n => n.props.accessibilityLabel), models.map(m => m.label));
  assert.equal((options[0].props.accessibilityState as { selected: boolean }).selected, true);
  h.press(models[1].label);
  assert.equal(h.draft().thinkingOptionId, "low");
  assert.equal(h.draft().options, undefined);
  assert.equal(h.bot.runtime.thinkingOptionId, "high");
  assert.equal(h.bot.runtime.model, "wide-alias");
  assert.equal(style(h.input()).fontSize, 16);
  assert.equal(style(h.input()).backgroundColor, dark.colors.surface1);
  await until(() => h.active() ? true : undefined);
  assert.equal(h.key({ key: "Enter", ctrlKey: true, isComposing: true }), false);
  assert.equal(h.key({ key: "Enter", metaKey: true, keyCode: 229 }), false);
  assert.equal(h.key({ key: "Enter", shiftKey: true }), false);
  assert.equal(h.key({ key: "Enter", repeat: true }), false);
  assert.equal(h.requests.length, 0);

  const wait = h.gate();
  h.pause(() => wait.promise);
  const send = h.button("发送");
  const dimensions = geometry(send);
  assert.equal(h.key({ key: "Enter" }), true);
  (send.props.onPress as Action)();
  observeBusy(h, "发送", dimensions, "正在创建话题并发送首条消息");
  assert.equal(h.requests.length, 1);
  assert.equal(h.provider.calls.create, 0);
  wait.release();
  await until(() => h.getParams().chatId);
  assert.deepEqual(h.opened, []);
  assert.equal(h.provider.calls.create, 1);
  assert.equal(h.provider.sent.length, 1);
  assert.equal(h.provider.sent[0].text, "  模型首发原文  ");
  assert.equal(JSON.parse(h.provider.calls.config).provider, "codex/fast");
  assert.equal(JSON.parse(h.provider.calls.config).thinkingOptionId, "low");
  assert.equal(JSON.parse(h.provider.calls.config).options, undefined);
  assert.equal(h.getParams().chatId, h.provider.sent[0].agentId);
});

test("New workspace starts a separate topic and sends only to the newly created agent", async t => {
  const h = await setup(t, dark, 1060);
  const previous = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  assert.equal(h.bot.activeAgentId, previous.agentId);
  h.catalogReady();
  h.setSource("工作区原文");
  h.navigate({}, "new-workspace");
  const picker = findAll(h.render(), node => node.type === "Combobox")[0];
  await (picker.props.onSelect as Action)({ item: { id: h.bot.id, label: h.bot.name } });
  assert.equal(h.input().props.value, "");
  assert.equal(h.source(), "工作区原文");
  assert.equal(h.opened.length + h.requests.length + h.provider.sent.length, 0);
  assert.equal(h.provider.calls.create, 1);
  h.change("新话题首条消息");
  await until(() => h.select()?.props.accessibilityHint === models[0].label ? true : undefined);
  h.press("发送");
  const target = { agentId: await until(() => h.getParams().chatId) };
  assert.deepEqual(h.opened, []);
  assert.notEqual(target.agentId, previous.agentId);
  assert.equal(h.provider.calls.create, 2);
  assert.deepEqual(h.provider.sent.map(({ agentId, text }) => [agentId, text]), [[target.agentId, "新话题首条消息"]]);
  assert.equal(h.source(), "工作区原文");
});

test("rendered quick start keeps the source and old draft until the user confirms transfer", async t => {
  const h = await setup(t, light, 1440);
  h.openDraft();
  h.change("已有文字");
  await until(() => h.active() ? true : undefined);
  h.selectRange(1, 3);
  (h.input().props.onSelectionChange as Action)({ nativeEvent: { selection: { start: 1, end: 3 } } });
  const original = h.draft();
  h.setSource("快捷入口原文");
  const choose = () => {
    h.navigate({}, "shortcut");
    const picker = findAll(h.render(), node => node.type === "Combobox")[0];
    (picker.props.onSelect as Action)({ item: { id: h.bot.id, label: h.bot.name } });
    h.press(`仅发送文字给 ${h.bot.name}`);
    assert.match(collectText(h.render()), /快捷入口原文/);
    assert.ok(h.button("打开已有草稿"));
  };
  choose();
  h.press("打开已有草稿");
  assert.strictEqual(h.draft(), original);
  assert.equal(h.source(), "快捷入口原文");
  assert.equal(h.input().props.value, "已有文字");
  await until(() => {
    h.render();
    return h.active() && h.selection()?.start === 1 ? true : undefined;
  });
  assert.deepEqual(h.selection(), { start: 1, end: 3 });

  choose();
  h.press("移到新草稿");
  assert.notEqual(h.draft().id, original.id);
  assert.equal(h.input().props.value, "快捷入口原文");
  assert.equal(h.source(), "");
  assert.equal(original.text, "已有文字");
  assert.equal(h.requests.length, 0);
});

test("light 320px recovery renders stable check and continue controls through pending, uncertain and a late receipt", async t => {
  const h = await setup(t, light, 320);
  h.openDraft();
  h.change("recover original");
  assert.equal(h.paste([screenshot]), true);
  await h.draft().reading;
  h.provider.onBeforeAgentCreate(async () => { throw new Error("fixture create timeout"); });
  h.press("发送");
  await until(() => h.button("核对请求结果")?.props.disabled === false ? true : undefined);
  assert.match(collectText(h.render()), /fixture create timeout/);
  assert.equal(h.provider.calls.create, 0);

  const blockCheck = h.gate();
  h.pause(() => blockCheck.promise);
  const checkSize = geometry(h.button("核对请求结果"));
  h.press("核对请求结果");
  observeBusy(h, "核对请求结果", checkSize, "正在核对请求结果");
  blockCheck.release();
  await until(() => h.draft().result?.status === "pending" && !h.draft().busy ? true : undefined);
  h.pause();
  assert.doesNotMatch(collectText(h.render()), /fixture create timeout/);
  assert.equal(h.input().props["aria-describedby"], undefined);
  assert.equal(h.input().props.value, "recover original");
  assert.equal(style(h.input()).backgroundColor, light.colors.surface1);
  const recovery = findAll(h.render(), node => node.type === "View" && style(node)?.flexWrap === "wrap" &&
    /复制草稿.*返回 Bot 管理台.*放弃草稿/.test(collectText(node)))[0];
  assert.ok(recovery);
  assert.equal(style(recovery).gap, 8);
  const checkColors = (h.button("继续首发").props.style as (state: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
  assert.equal(checkColors.backgroundColor, light.colors.accent);
  assert.equal(geometry(h.button("继续首发")).minHeight, 44);

  const slow = h.gate();
  h.provider.onBeforeAgentCreate(() => slow.promise);
  let acknowledge!: () => void;
  let deliveries = 0;
  h.provider.onSend(async (agentId, text, messageId) => {
    deliveries++;
    acknowledge = () => { h.provider.sent.push({ agentId, text, messageId }); };
    throw new Error("fixture send timeout");
  });
  const continueSize = geometry(h.button("继续首发"));
  h.press("继续首发");
  observeBusy(h, "继续首发", continueSize, "正在继续首发");
  slow.release();
  await until(() => h.draft().result?.status === "uncertain" && !h.draft().busy ? true : undefined);
  assert.ok(h.button("打开原生会话"));
  assert.ok(h.button("核对请求结果"));
  assert.equal(h.provider.calls.create, 1);
  assert.equal(h.button("移除图片 1").props.disabled, true);
  assert.equal(h.paste([screenshot]), false);
  assert.equal(deliveries, 1);
  assert.equal(h.provider.sent.length, 0);
  h.press("核对请求结果");
  await until(() => h.draft().result?.status === "uncertain" && !h.draft().busy ? true : undefined);
  assert.equal(deliveries, 1);
  acknowledge();

  const late = h.gate();
  h.afterRequest(() => late.promise);
  const saved = h.draft();
  h.press("核对请求结果");
  h.press("返回 Bot 管理台");
  late.release();
  await until(() => !saved.busy || undefined);
  assert.equal(h.opened.length, 0);
  assert.equal(h.provider.sent.length, 1);
  assert.equal(h.provider.sent[0].text, "recover original");
  assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, saved.id), undefined);
  assert.equal(saved.images, undefined);
  assert.ok(h.requests.every(request => request.submission.images?.[0].data === screenshot.data));
  assert.doesNotMatch(collectText(h.render()), /查看首发回执|关闭回执|首条消息已确认发送/);
});

test("light attachment views show progress and recover ready after a lost create reply without overwriting native input", async t => {
  const h = await setup(t);
  h.openDraft();
  h.change("交给附件输入框");
  const create = h.gate();
  h.provider.onAgentCreate(async () => {
    await create.promise;
    throw new Error("fixture attachment creation reply lost");
  });
  const attachmentSize = geometry(h.button("添加附件"));
  h.press("添加附件");
  observeBusy(h, "添加附件", attachmentSize, "正在准备原生会话");
  create.release();
  await until(() => h.button("核对请求结果")?.props.disabled === false ? true : undefined);
  h.press("核对请求结果");
  await until(() => h.draft().result?.status === "ready" && !h.draft().busy ? true : undefined);
  assert.doesNotMatch(collectText(h.render()), /fixture attachment creation reply lost/);
  const agentId = h.draft().result!.agentId;
  const occupied = makeNative(agentId, h.bot.id, "原生选区保持");
  occupied.selections.push({ start: 1, end: 3 });
  h.attach(occupied);
  h.press("继续原生接管");
  await until(() => h.draft().error);
  assert.equal(occupied.prompt, "原生选区保持");
  assert.deepEqual(occupied.selections, [{ start: 1, end: 3 }]);
  assert.deepEqual(occupied.writes, []);
  assert.equal(h.input().props.value, "交给附件输入框");

  const foreign = makeNative(agentId, "foreign-bot");
  let foreignOwnershipReads = 0;
  Object.defineProperty(foreign.agent.metadata, shared.BOT_ID_METADATA_KEY, {
    get() {
      foreignOwnershipReads++;
      return "foreign-bot";
    },
  });
  const finalComposer = makeNative(agentId, h.bot.id);
  const replacement = makeNative(agentId, h.bot.id);
  const setPrompt = replacement.setPrompt.bind(replacement);
  replacement.setPrompt = text => {
    setPrompt(text);
    h.attach(finalComposer);
  };
  const broken = makeNative(agentId, h.bot.id, "", () => {
    h.attach(replacement);
    throw new Error("native composer remounted during focus");
  });
  h.attach(foreign);
  const continueSize = geometry(h.button("继续原生接管"));
  h.press("继续原生接管");
  observeBusy(h, "继续原生接管", continueSize, "正在继续原生接管");
  await until(() => foreignOwnershipReads > 0 ? true : undefined);
  assert.equal(h.draft().busy, "resume");
  h.attach(broken);
  await until(() => {
    h.render();
    return !h.launcher.getActive(h.host.id, h.bot.id) ? true : undefined;
  });
  assert.deepEqual(broken.writes, []);
  assert.deepEqual(replacement.writes, ["交给附件输入框"]);
  assert.deepEqual(replacement.selections, []);
  assert.deepEqual(finalComposer.writes, ["交给附件输入框"]);
  const end = "交给附件输入框".length;
  assert.deepEqual(finalComposer.selections, [{ start: end, end }]);
  assert.equal(foreign.prompt, "");
  assert.deepEqual(foreign.writes, []);
  assert.equal(foreign.focusCalls, 0);
  assert.deepEqual(foreign.selections, []);
  assert.equal(h.verified.at(-1)?.hostId, h.host.id);
  assert.equal(h.verified.at(-1)?.id, agentId);
  assert.equal(h.provider.calls.create, 1);
  assert.equal(h.provider.sent.length, 0);
});

test("rendered unstarted preflight keeps the text editable and allows Ctrl+Enter on the same draft", async t => {
  const h = await setup(t);
  h.openDraft();
  h.change("keep me");
  h.provider.setProvidersSnapshot(async () => ({ entries: [] }));
  h.press("发送");
  await until(() => h.draft().error);
  assert.equal(h.input().props.editable, true);
  assert.equal(h.input().props.value, "keep me");
  assert.equal(typeof h.input().props["aria-describedby"], "string");
  assert.equal(h.provider.calls.create, 0);
  assert.equal(h.provider.sent.length, 0);
  const id = h.draft().id;
  h.change("edit me");
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready", enabled: true }] }));
  assert.equal(h.key({ key: "Enter", ctrlKey: true }), true);
  await until(() => h.getParams().chatId);
  assert.deepEqual(h.opened, []);
  assert.equal(h.requests[1].draftId, id);
  assert.equal(h.provider.sent[0].text, "edit me");
  assert.equal(JSON.parse(h.provider.calls.config).provider, "codex/wide-alias");
  assert.equal(JSON.parse(h.provider.calls.config).thinkingOptionId, "high");
});

test("desktop chat keeps drafts on search, isolates topics and returns to A without a stale navigation or duplicate send", async t => {
  const h = await setup(t, dark, 1100);
  const a = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  const b = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  for (const [topic, title] of [[a, "A"], [b, "B"]] as const) {
    h.liveAgents.push({ id: topic.agentId, hostId: h.host.id, title, workspaceId: topic.workspaceId, status: "idle" });
  }
  h.navigate({ hostId: h.host.id, botId: h.bot.id, chatId: a.agentId });
  const field = (label = "会话消息") => findAll(h.render(), n => n.type === "TextInput" && n.props.accessibilityLabel === label)[0];
  const type = (text: string, label?: string) => (field(label).props.onChangeText as Action)(text);
  const ready = () => until(() => {
    const transcript = findAll(h.render(), n => n.type === "Transcript")[0];
    return transcript && !transcript.props.loading && !transcript.props.error ? transcript : undefined;
  });
  const switchTo = async (title: string) => {
    h.press("进入会话 " + title);
    await tick(0);
    await ready();
  };
  await ready();
  assert.deepEqual([...h.watched], [a.agentId]);
  type("A draft");
  type("no match", "搜索 Bot");
  assert.equal(field().props.value, "A draft");
  type("", "搜索 Bot");
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  await switchTo("B");
  assert.deepEqual([...h.watched], [b.agentId]);
  assert.equal(field().props.value, "");
  type("B draft");
  await switchTo("A");
  assert.equal(field().props.value, "A draft");
  const block = h.gate();
  const chat = h.store.chat;
  h.store.chat = async input => {
    const result = await chat(input);
    if (input.submission) await block.promise;
    return result;
  };
  const send = h.button("发送").props.onPress as Action;
  send();
  send();
  const visible = () => (findAll(h.render(), n => n.type === "Transcript")[0].props.messages as {text: string; delivery?: string}[]);
  assert.deepEqual(visible().map(m => [m.text, m.delivery]), [["A draft", "发送中…"]]);
  await switchTo("B");
  assert.deepEqual(visible(), []);
  assert.equal(field().props.value, "B draft");
  block.release();
  await until(() => h.provider.sent[0]);
  assert.deepEqual(h.provider.sent.map(item => [item.agentId, item.text]), [[a.agentId, "A draft"]]);
  assert.equal(h.getParams().chatId, b.agentId);
  assert.equal(field().props.value, "B draft");
  await switchTo("A");
  assert.equal(field().props.value, "");
  const transcript = await ready();
  assert.equal((transcript.props.messages as { text: string }[])[0].text, "A draft");
  assert.deepEqual(visible().map(m => [m.text, m.delivery]), [["A draft", undefined]]);
  assert.deepEqual(h.opened, []);
  h.press("打开原生会话");
  assert.deepEqual(h.opened, [{ agentId: a.agentId, serverId: h.host.id }]);
});

test("unfinished drafts appear once inside their host's Bot group and follow search and collapse", async t => {
  const h = await setup(t, light, 1120);
  const other = await h.service.create({ ...h.bot, name: "Other" });
  h.allBots.push(other);
  const add = (hostId = h.host.id) => {
    h.launcher.openDraft(hostId, h.bot.id, h.bot.runtime, "saved", true);
    return h.launcher.getActive(hostId, h.bot.id)!;
  };
  add("foreign");
  const fork = add();
  fork.fork = { quote: "quoted", count: 1, shortened: false };
  fork.text = "";
  Object.assign(add(), { operation: "text", busy: "submit" });
  Object.assign(add(), { operation: "text", busy: "check" });
  const uncertain = Object.assign(add(), { operation: "text", checkRequired: true });
  Object.assign(add(), { operation: "text", result: { status: "pending" } });
  Object.assign(add(), { operation: "attachment", busy: "submit" });
  Object.assign(add(), { operation: "attachment", result: { status: "ready", agentId: "native" } });
  add();
  h.navigate();
  const labels = ["分叉草稿", ...["发送中", "核对中", "待核对", "继续首发", "准备接管中", "继续原生接管", "草稿"].map(label => label + " · saved")];
  const entries = (node: VNode) => findAll(node, n => n.type === "Pressable" && String(n.props.accessibilityLabel).startsWith(h.bot.name + " · "))
    .map(n => collectText(n).trim());
  const group = (id: string) => findAll(h.render(), n => n.props.testID === "bot-group-" + id)[0];
  assert.deepEqual(entries(group(h.bot.id)), labels);
  assert.deepEqual(entries(group(other.id)), []);
  const search = (value: string) => {
    const field = findAll(h.render(), n => n.props.accessibilityLabel === "搜索 Bot" && n.type === "TextInput")[0];
    (field.props.onChangeText as Action)(value);
  };
  const list = () => findAll(h.render(), n => n.props.testID === "bots-chat-list")[0];
  assert.deepEqual(entries(list()), labels);
  h.press("收起 " + h.bot.name + " 的话题");
  assert.deepEqual(entries(list()), []);
  search(other.name);
  assert.deepEqual(entries(list()), []);
  search(h.bot.name);
  assert.deepEqual(entries(list()), labels);
  h.press(h.bot.name + " · 待核对 · saved");
  assert.equal(h.draft(), uncertain);
  assert.ok(h.button("核对请求结果"));
  assert.deepEqual(entries(group(h.bot.id)), labels);
  assert.deepEqual(h.button("待核对 · saved").props.accessibilityState, { selected: true });
});

test("editing keeps distinct single-line draft summaries in place and selects only the open draft", async t => {
  const h = await setup(t, dark, 1120);
  const group = () => findAll(h.render(), n => n.props.testID === "bot-group-" + h.bot.id)[0];
  const rows = () => findAll(group(), n => n.type === "Pressable" && String(n.props.accessibilityLabel).startsWith(h.bot.name + " · "));
  const titles = () => rows().map(n => collectText(n).trim());
  h.openDraft();
  assert.deepEqual(titles(), []);
  const first = h.draft();
  const edits: string[] = [];
  const unsubscribe = first.subscribeText(() => edits.push(first.text));
  h.change("  First\t  topic   \r\nhidden line");
  assert.deepEqual(edits, [first.text]);
  assert.deepEqual(titles(), ["草稿 · First topic"]);
  assert.doesNotMatch(collectText(group()), /暂无话题|hidden line/);
  assert.deepEqual(rows()[0].props.accessibilityState, { selected: true });
  assert.equal(findAll(rows()[0], n => n.type === "Text")[0].props.numberOfLines, 1);
  h.press("新话题 " + h.bot.name);
  assert.deepEqual(titles(), ["草稿 · First topic"]);
  h.change("Second topic");
  const labels = ["草稿 · First topic", "草稿 · Second topic"];
  assert.deepEqual(titles(), labels);
  assert.deepEqual(rows().map(n => n.props.accessibilityState), [{ selected: false }, { selected: true }]);
  h.press(h.bot.name + " · " + labels[0]);
  assert.equal(h.draft(), first);
  assert.equal(h.input().props.value, first.text);
  assert.deepEqual(titles(), labels);
  assert.deepEqual(rows().map(n => n.props.accessibilityState), [{ selected: true }, { selected: false }]);
  h.change("Edited");
  assert.deepEqual(titles(), ["草稿 · Edited", labels[1]]);
  h.change("");
  assert.deepEqual(titles(), [labels[1]]);
  assert.deepEqual(edits.slice(1), ["Edited", ""]);
  unsubscribe();
});

test("new topic stays beside the list and a late first receipt cannot replace a different Bot", async t => {
  const h = await setup(t, light, 1120);
  const other = await h.service.create({ ...h.bot, name: "Other" });
  const target = await h.service.createThread({ id: other.id }, h.provider.paseo);
  Object.assign(other, (await h.service.list()).bots.find(item => item.id === other.id));
  h.allBots.push(other);
  h.liveAgents.push({ id: target.agentId, hostId: h.host.id, title: "Other topic", workspaceId: target.workspaceId, status: "idle" });
  h.openDraft();
  h.change("original");
  h.press("新话题 " + h.bot.name);
  assert.equal(h.input().props.value, "");
  h.press(h.bot.name + " · 草稿 · original");
  assert.equal(h.input().props.value, "original");
  for (let i = 0; i < 2; i++) {
    if (i) {
      h.openDraft();
      h.change("original");
    }
    const saved = h.draft();
    const late = h.gate();
    h.afterRequest(() => late.promise);
    h.press("发送");
    assert.deepEqual(h.button("发送中 · original").props.accessibilityState, { selected: true });
    assert.match(collectText(h.render()), /original/);
    await until(() => h.provider.sent[i]);
    const otherRow = findAll(h.render(), n => n.type === "Pressable" && String(n.props.accessibilityLabel).startsWith("继续 Other，"))[0];
    (otherRow.props.onPress as Action)();
    await until(() => h.getParams().chatId === target.agentId || undefined);
    h.render();
    late.release();
    await until(() => !saved.busy || undefined);
    assert.equal(h.getParams().chatId, target.agentId);
    assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, saved.id), undefined);
    assert.deepEqual(h.launcher.recoveries(h.host.id), []);
    assert.doesNotMatch(collectText(h.render()), /查看首发回执|关闭回执/);
    assert.deepEqual(h.opened, []);
    assert.equal(h.provider.sent.length, i + 1);
  }
});

for (const entry of ["发送中", "核对中", "打开已有草稿"]) {
  test(`reopening an in-flight draft via ${entry} enters the confirmed topic exactly once`, async t => {
    const h = await setup(t, light, 1120);
    h.delayTopics();
    h.openDraft();
    h.change("send once");
    const draft = h.draft();
    const late = h.gate();
    if (entry === "核对中") {
      h.afterRequest(async () => { throw new Error("lost reply"); });
      h.press("发送");
      await until(() => h.button("核对请求结果"));
    }
    h.afterRequest(() => late.promise);
    h.press(entry === "核对中" ? "核对请求结果" : "发送");
    if (entry === "打开已有草稿") {
      h.setSource("keep source");
      h.navigate({}, "shortcut");
      const picker = findAll(h.render(), node => node.type === "Combobox")[0];
      (picker.props.onSelect as Action)({ item: { id: h.bot.id, label: h.bot.name } });
      h.press(`仅发送文字给 ${h.bot.name}`);
      h.press(entry);
      assert.equal(h.source(), "keep source");
    } else {
      h.press("返回 Bot 管理台");
      h.press(h.bot.name + " · " + entry + " · send once");
    }
    assert.equal(h.input().props.editable, false);
    assert.strictEqual(h.draft(), draft);
    const revision = h.launcher.revision();
    late.release();
    await until(() => !draft.busy || undefined);
    assert.equal(h.provider.calls.create, 1);
    assert.equal(h.provider.sent.length, 1);
    assert.deepEqual(h.requests.map(req => req.checkOnly), entry === "核对中" ? [false, true] : [false]);
    assert.ok(h.requests.every(req => req.draftId === draft.id));
    assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, draft.id), undefined);
    assert.deepEqual(h.launcher.recoveries(h.host.id), []);
    assert.doesNotMatch(collectText(h.render()), /链接已失效|查看首发回执|关闭回执/);
    assert.equal(h.getParams().chatId, h.provider.sent[0].agentId);
    assert.equal(h.launcher.revision(), revision + 1);
    assert.match(collectText(h.render()), /等待宿主同步/);
  });
}

test("a first receipt after the deferred draft route reopens but before its view mounts still opens the topic", async t => {
  const h = await setup(t, light, 1120);
  h.openDraft();
  h.change("send once");
  const draft = h.draft();
  const late = h.gate();
  h.afterRequest(() => late.promise);
  h.press("发送");
  await until(() => h.provider.sent[0]);
  h.press("返回 Bot 管理台");
  h.delayDraftRoute();
  h.press(h.bot.name + " · 发送中 · send once");
  await Promise.resolve();
  // The URL has changed, but React has not committed the new draft view yet.
  assert.equal(h.getParams().draftId, draft.id);
  late.release();
  await until(() => !draft.busy || undefined);
  assert.doesNotMatch(collectText(h.render()), /链接已失效|查看首发回执|关闭回执/);
  assert.equal(h.getParams().chatId, h.provider.sent[0].agentId);
  assert.equal(h.provider.sent.length, 1);
  assert.deepEqual(h.launcher.recoveries(h.host.id), []);
});

for (const mounted of [false, true]) {
  test(`leaving a reopened draft ${mounted ? "after" : "before"} mount suppresses the late navigation`, async t => {
    const h = await setup(t, light, 1120);
    h.openDraft();
    h.change("leaving again");
    const draft = h.draft();
    const late = h.gate();
    h.afterRequest(() => late.promise);
    h.press("发送");
    h.press("返回 Bot 管理台");
    h.press(h.bot.name + " · 发送中 · leaving again");
    if (mounted) h.render();
    const revision = h.launcher.revision();
    h.navigate({}, "shortcut");
    late.release();
    await until(() => !draft.busy || undefined);
    assert.equal(h.launcher.revision(), revision);
    assert.deepEqual(h.getParams(), {});
    assert.deepEqual(h.launcher.recoveries(h.host.id), []);
    assert.equal(h.provider.sent.length, 1);
  });
}

test("last same-Bot selection wins while the first send holds the Bot lock, even across draft disposal", t =>
  selectDuringFirstSend(t, false));

test("selecting an old topic from a reopened in-flight draft supersedes its late receipt", t =>
  selectDuringFirstSend(t, true));

async function selectDuringFirstSend(t: TestContext, reopen: boolean) {
  const h = await inlineFixture(t);
  const b = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  for (const [topic, title] of [[h.a, "Old A"], [b, "Old B"]] as const) {
    h.liveAgents.push({ id: topic.agentId, hostId: h.host.id, title, workspaceId: topic.workspaceId, status: "idle" });
  }
  const send = h.gate();
  const select = h.gate();
  let sends = 0;
  h.provider.onSend(() => { sends++; return send.promise; });
  // Both RPCs must share the same BotService lock.
  h.store.commitDraft = input => h.service.commitDraft(input, h.provider.paseo);
  const selections: string[] = [];
  h.store.selectThread = async ({ agentId }) => {
    selections.push(agentId);
    const result = await h.service.selectThread({ id: h.bot.id, agentId }, h.provider.paseo);
    await select.promise;
    return result;
  };
  h.openDraft();
  const draft = h.draft();
  h.change("send once");
  h.press("发送");
  await until(() => sends || undefined);
  if (reopen) {
    h.press("返回 Bot 管理台");
    h.press(h.bot.name + " · 发送中 · send once");
    h.render();
  }
  const before = h.launcher.revision();
  h.press("进入会话 Old A");
  assert.ok(h.launcher.revision() > before);
  h.press("进入会话 Old B");
  send.release();
  await until(() => !draft.busy || undefined);
  assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, draft.id), undefined);
  assert.equal(h.getParams().chatId, undefined);
  assert.match(collectText(h.render()), /正在切换话题/);
  assert.doesNotMatch(collectText(h.render()), /暂无可用话题/);
  select.release();
  await until(() => h.getParams().chatId);
  assert.equal(h.getParams().chatId, b.agentId);
  assert.equal((await h.service.list()).bots[0].activeAgentId, b.agentId);
  assert.deepEqual(selections, [h.a.agentId, b.agentId]);
  assert.deepEqual(h.button("进入会话 Old B").props.accessibilityState, { selected: true });
  assert.equal(sends, 1);
  assert.equal(h.provider.sent.length, 1);
}

test("clicking the open in-flight draft row on non-web preserves topic entry directly and when canceling a switch", async t => {
  for (const cancelSwitch of [false, true]) {
    const h = await setup(t, light, 1120, true, false);
    const old = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
    Object.assign(h.bot, (await h.service.list()).bots[0]);
    h.liveAgents.push({ id: old.agentId, hostId: h.host.id, title: "Old topic", workspaceId: old.workspaceId, status: "idle" });
    const select = h.gate();
    h.store.selectThread = async ({ agentId }) => {
      await select.promise;
      return { agentId };
    };
    const late = h.gate();
    h.afterRequest(() => late.promise);
    h.openDraft();
    const draft = h.draft();
    h.change("non-web send");
    h.press("发送");
    const revisionBefore = h.launcher.revision();
    if (cancelSwitch) {
      h.press("进入会话 Old topic");
      assert.ok(h.launcher.revision() > revisionBefore);
    }
    const revisionAfterClick = h.launcher.revision();
    h.press(h.bot.name + " · 发送中 · non-web send");
    if (cancelSwitch) assert.ok(h.launcher.revision() > revisionAfterClick);
    else assert.equal(h.launcher.revision(), revisionBefore);
    late.release();
    await until(() => !draft.busy || undefined);
    select.release();
    assert.equal(h.getParams().chatId, h.provider.sent[0].agentId);
    assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, draft.id), undefined);
    assert.doesNotMatch(collectText(h.render()), /链接已失效/);
  }
});

test("clicking the open attachment draft row during preparation does not abort native takeover", async t => {
  const h = await setup(t, light, 1120);
  h.openDraft();
  const draft = h.draft();
  h.change("交给附件输入框");
  const create = h.gate();
  h.afterRequest(() => create.promise);
  h.press("添加附件");
  const revision = h.launcher.revision();
  h.press(h.bot.name + " · 准备接管中 · 交给附件输入框");
  assert.equal(h.launcher.revision(), revision);
  create.release();
  const agentId = await until(() => draft.result?.agentId);
  const nativeComposer = makeNative(agentId, h.bot.id);
  h.attach(nativeComposer);
  await until(() => !draft.busy || undefined);
  assert.deepEqual(nativeComposer.writes, ["交给附件输入框"]);
  assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, draft.id), undefined);
  assert.equal(h.provider.calls.create, 1);
  assert.equal(h.provider.sent.length, 0);
});

test("chat unmounts on loss of access, ignores foreign routes and disables sending during approvals", async t => {
  const h = await setup(t, light, 1100);
  const target = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  h.liveAgents.push({ id: target.agentId, hostId: h.host.id, title: "Approval", workspaceId: target.workspaceId,
    status: "running", attentionReason: "permission" });
  const params = { botId: h.bot.id, chatId: target.agentId, hostId: h.host.id };
  const chat = h.store.chat;
  let reads = 0;
  h.store.chat = input => { reads++; return chat(input); };
  h.navigate({ ...params, hostId: "foreign" });
  h.render();
  assert.equal(reads, 0);
  h.navigate(params);
  await until(() => h.button("前往原生会话审批")?.props.disabled === false ? true : undefined);
  const input = findAll(h.render(), n => n.props.accessibilityLabel === "会话消息")[0];
  (input.props.onChangeText as Action)("pending");
  assert.equal(h.button("发送").props.disabled, true);
  Object.assign(h.store, { error: "offline" });
  assert.equal(h.button("发送"), undefined);
  assert.deepEqual([...h.watched], []);
  Object.assign(h.store, { error: null, hostId: "different-host" });
  h.render();
  assert.equal(reads, 1);
  assert.equal(h.provider.sent.length, 0);
});

async function inlineFixture(t: TestContext, nativeChat = true, theme = light) {
  const h = await setup(t, theme, 1100, nativeChat);
  const a = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  const params = { hostId: h.host.id, botId: h.bot.id, chatId: a.agentId };
  const field = () => findAll(h.render(), node => node.props.accessibilityLabel === "会话消息")[0];
  const type = (text: string) => (field().props.onChangeText as Action)(text);
  const ready = () => until(() => field()?.props.editable ? true : undefined);
  return { ...h, a, params, field, type, ready };
}

test("typing updates only the reply editor and keeps history row props stable", async t => {
  const h = await inlineFixture(t);
  h.provider.sent.push({ agentId: h.a.agentId, text: "history", messageId: "1" });
  h.navigate(h.params);
  await h.ready();
  const reply = h.launcher.reply(h.host.id, h.bot.id, h.a.agentId);
  const transcript = () => findAll(h.render(), node => node.type === "Transcript")[0].props;
  const before = transcript();
  assert.ok((before.messages as unknown[]).length);
  const activity = reply.activitySnapshot();
  const version = reply.snapshot();
  let historyUpdates = 0;
  const stop = reply.subscribe(() => { if (reply.activitySnapshot() !== activity) historyUpdates++; });
  for (const text of ["a", "ab", "abc"]) {
    h.type(text);
    assert.equal(h.field().props.value, text);
    const after = transcript();
    for (const key of ["messages", "actions", "renderAssistant"]) assert.equal(after[key], before[key], key);
  }
  assert.equal(reply.snapshot(), version + 3);
  assert.equal(historyUpdates, 0);
  assert.equal(h.button("发送").props.disabled, false);
  stop();
});

test("automatic selection falls back in the same Bot only for an invalid, unedited topic", async t => {
  for (const mode of ["automatic", "edited", "explicit"]) {
    const h = await inlineFixture(t);
    const b = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
    Object.assign(h.bot, (await h.service.list()).bots[0]);
    h.bot.threads.find(item => item.agentId === h.a.agentId)!.createdAt = "2030-01-01T00:00:00.000Z";
    if (mode === "explicit") h.navigate(h.params);
    await h.ready();
    assert.deepEqual([...h.watched], [h.a.agentId]);
    if (mode === "edited") h.type("A only");
    h.liveAgents.push({ id: h.a.agentId, hostId: h.host.id, title: "Invalid", workspaceId: "other", status: "idle" },
      { id: b.agentId, hostId: h.host.id, title: "Healthy", workspaceId: b.workspaceId, status: "idle" });
    if (mode === "automatic") {
      await h.ready();
      assert.deepEqual([...h.watched], [b.agentId]);
    } else {
      assert.equal(h.field(), undefined);
      assert.equal(h.watched.size, 0);
      assert.equal(h.launcher.reply(h.host.id, h.bot.id, b.agentId).text, "");
    }
  }
});

test("draft cancellation stays with B, deleted drafts are hidden and newly sent topics wait for the host", async t => {
  const h = await inlineFixture(t);
  await h.ready();
  const b = await h.service.create(shared.botDraftSchema.parse({ ...h.bot, name: "Second" }));
  h.allBots.push(b);
  h.press("新话题 Second");
  h.press("放弃草稿");
  assert.equal(h.getParams().botId, b.id);
  h.press("新话题 Second");
  h.change("removed draft");
  h.allBots.pop();
  assert.equal(h.input(), undefined);
  assert.doesNotMatch(collectText(h.render()), /removed draft/);
  h.launcher.expectSync(h.host.id, h.bot.id, "awaiting");
  h.navigate({ hostId: h.host.id, botId: h.bot.id, chatId: "awaiting" });
  assert.match(collectText(h.render()), /等待宿主同步/);
  assert.equal(h.button("新话题 " + h.bot.name).props.disabled, true);
  assert.equal(h.field(), undefined);
});

test("known refusal stays editable, ambiguous sends can be checked during approval and never reissued", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  const agent = { ...h.provider.agents.get(h.a.agentId)!, pendingPermissions: [{}] };
  h.provider.agents.set(h.a.agentId, agent);
  h.type("rejected");
  h.press("发送");
  await until(() => collectText(h.render()).includes("处理审批") ? true : undefined);
  assert.equal(h.button("核对发送回执"), undefined);
  assert.equal(h.field().props.editable, true);
  assert.equal(h.field().props.value, "rejected");
  Object.assign(agent, { pendingPermissions: [] });
  let sends = 0;
  let acknowledge!: () => void;
  h.provider.onSend(async (agentId, text, messageId) => {
    sends++;
    acknowledge = () => h.provider.sent.push({ agentId, text, messageId });
    throw new Error("timeout");
  });
  h.type("ambiguous");
  assert.equal(h.paste([screenshot]), true);
  await h.launcher.reply(h.host.id, h.bot.id, h.a.agentId).reading;
  h.press("发送");
  await until(() => h.button("核对发送回执"));
  h.liveAgents.push({ id: h.a.agentId, hostId: h.host.id, title: "Waiting", workspaceId: h.a.workspaceId,
    status: "running", attentionReason: "permission" });
  Object.assign(agent, { pendingPermissions: [{}] });
  assert.equal(h.button("发送").props.disabled, true);
  const reply = h.launcher.reply(h.host.id, h.bot.id, h.a.agentId);
  const request = reply.uncertain;
  assert.ok(request);
  h.press("核对发送回执");
  await until(() => !reply.busy ? true : undefined);
  assert.equal(reply.uncertain, request);
  assert.equal(h.button("移除图片 1").props.disabled, true);
  assert.equal(h.paste([screenshot]), false);
  assert.equal(reply.images?.length, 1);
  assert.equal(h.field().props.value, "ambiguous");
  acknowledge();
  h.press("核对发送回执");
  await until(() => !reply.busy ? true : undefined);
  assert.equal(reply.uncertain, undefined);
  assert.equal(reply.images, undefined);
  assert.equal(h.field().props.value, "");
  assert.equal(sends, 1);
});

test("missing handle is retryable, edits notify only that chat and repeated navigation refreshes stale handlers", async t => {
  const h = await inlineFixture(t);
  h.setMissingHandle(true);
  h.navigate(h.params);
  h.render();
  assert.equal(h.field().props.editable, false);
  const transcript = findAll(h.render(), n => n.type === "Transcript")[0];
  assert.match(String(transcript.props.error), /重试/);
  h.setMissingHandle(false);
  (transcript.props.onRetry as Action)();
  await h.ready();
  const version = h.launcher.snapshot();
  h.type("local");
  assert.equal(h.launcher.snapshot(), version);
  const stale = h.button("发送").props.onPress as Action;
  h.launcher.open(h.a.agentId, h.host.id, h.bot.id);
  assert.ok(h.launcher.snapshot() > version);
  stale();
  const afterNavigation = h.launcher.snapshot();
  h.launcher.leave();
  assert.ok(h.launcher.snapshot() > afterNavigation);
  assert.equal(h.provider.sent.length, 0);
  h.press("发送");
  await until(() => h.provider.sent[0]);
  assert.equal(h.provider.sent.length, 1);
});

test("only a local sent topic waits, expires and recovers after late watch while foreign or stale links stay actionable", async t => {
  const h = await setup(t, light, 1024);
  const other = await h.service.create(shared.botDraftSchema.parse({ ...h.bot, name: "Other" }));
  const topic = await h.service.createThread({ id: other.id }, h.provider.paseo);
  Object.assign(other, (await h.service.list()).bots.find(item => item.id === other.id));
  h.allBots.push(other);
  const route = { botId: h.bot.id, hostId: h.host.id };
  for (const chatId of ["missing", topic.agentId]) {
    h.navigate({ ...route, chatId });
    assert.match(collectText(h.render()), /链接已失效/);
    assert.equal(h.button("新话题 " + h.bot.name).props.disabled, false);
    assert.equal(h.watched.size, 0);
  }
  h.delayTopics();
  h.press("新话题 " + h.bot.name);
  h.change("delayed");
  h.press("发送");
  const id = await until(() => h.getParams().chatId);
  assert.match(collectText(h.render()), /等待宿主同步/);
  assert.equal(h.launcher.pendingSync("foreign", route.botId, id), undefined);
  assert.equal(h.launcher.pendingSync(route.hostId, other.id, id), undefined);
  await tick(12);
  assert.match(collectText(h.render()), /链接已失效/);
  assert.equal(h.button("新话题 " + h.bot.name).props.disabled, false);
  Object.assign(h.bot, (await h.service.list()).bots.find(item => item.id === h.bot.id));
  await until(() => {
    h.render();
    return h.watched.has(id) ? true : undefined;
  });
  assert.equal(h.provider.sent.length, 1);
});

test("create before watch shows a scoped transition then opens the new draft, deletion invalidates immediately", async t => {
  const h = await setup(t, dark, 1100);
  h.press("新建 Bot");
  h.render();
  await h.submitEditor({ ...h.bot, name: "Created" });
  const { hostId, botId, draftId } = h.getParams();
  assert.equal(hostId, h.host.id);
  assert.ok(h.launcher.getDraft(hostId, botId, draftId));
  assert.match(collectText(h.render()), /同步新 Bot/);
  assert.doesNotMatch(collectText(h.render()), /失效/);
  h.navigate({ hostId: "other", botId, draftId });
  assert.match(collectText(h.render()), /其他宿主/);
  h.navigate({ hostId, botId, draftId });
  h.allBots.push((await h.service.list()).bots.find(item => item.id === botId)!);
  assert.ok(h.input());
  assert.equal(h.launcher.pendingSync(hostId, botId), undefined);
  h.allBots.pop();
  assert.match(collectText(h.render()), /失效/);
  assert.equal(h.input(), undefined);
  assert.equal(h.provider.sent.length, 0);
});

test("cancelling a new draft restores the manually selected older topic", async t => {
  const h = await inlineFixture(t);
  const recent = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  h.liveAgents.push({ id: recent.agentId, workspaceId: recent.workspaceId, hostId: h.host.id,
    title: "recent", status: "idle", lastActivityAt: "2030-01-01T00:00:00Z" });
  h.navigate(h.params);
  await h.ready();
  h.press("新话题 " + h.bot.name);
  h.press("放弃草稿");
  assert.deepEqual(h.getParams(), h.params);
  await h.ready();
  assert.deepEqual([...h.watched], [h.a.agentId]);
});

test("sleeping topic opens from the list, reads history and sends on the original handle", async t => {
  const h = await inlineFixture(t, false);
  const { agentId, workspaceId } = h.a;
  h.provider.agents.get(agentId)!.status = "closed";
  h.provider.sent.push({ agentId, text: "history", messageId: "past" });
  h.liveAgents.push({ id: agentId, hostId: h.host.id, workspaceId, title: "Sleeping", status: "closed" });
  h.navigate({ botId: h.bot.id, action: "profile" });
  h.press("进入会话 Sleeping");
  await tick(0);
  assert.equal(h.getParams().chatId, agentId);
  await h.ready();
  const transcript = findAll(h.render(), n => n.type === "Transcript")[0];
  assert.equal((transcript.props.messages as { text: string }[])[0].text, "history");
  h.type("resume");
  h.press("发送");
  await until(() => h.provider.sent[1]);
  assert.equal(h.provider.sent[1].agentId, agentId);
  assert.equal(h.provider.sent[1].text, "resume");
  assert.equal(h.provider.calls.create, 1);
});

test("native provider and full-access changes keep sidebar, history and chat writable", async t => {
  const h = await inlineFixture(t);
  const { agentId, workspaceId } = h.a;
  h.provider.sent.push({ agentId, text: "previous", messageId: "prior" });
  const currentModeId = "full-access";
  Object.assign(h.provider.agents.get(agentId)!, { provider: "antigravity", model: "gemini", currentModeId });
  h.liveAgents.push({ id: agentId, workspaceId, hostId: h.host.id, title: "Restricted", status: "idle", currentModeId });
  h.navigate({ botId: h.bot.id, action: "profile" });
  h.press("进入会话 Restricted");
  await until(() => h.getParams().chatId === agentId || undefined);
  await h.ready();
  assert.doesNotMatch(collectText(h.render()), /配置不一致|仅可查看历史/);
  const transcript = findAll(h.render(), n => n.type === "Transcript")[0];
  assert.equal((transcript.props.messages as { text: string }[])[0].text, "previous");
  h.type("continue");
  h.press("发送");
  await until(() => h.provider.sent[1]);
  assert.equal(h.provider.sent[1].agentId, agentId);
  await h.ready();
  h.press("打开原生会话");
  assert.deepEqual(h.opened, [{ agentId, serverId: h.host.id }]);
  h.navigate(h.params);
  h.press("Bot 档案与配置");
  h.press("话题与历史");
  const closed = t.mock.method(h.store, "closeThread");
  h.press("结束话题");
  h.press("确认结束");
  await until(() => closed.mock.calls[0]?.result);
  assert.ok((await h.service.list()).bots[0].threads[0].endedAt);
  assert.equal(h.provider.agents.get(agentId)!.archivedAt, undefined);
});

test("archived and mismatched rows explain the issue without opening history or changing selection", async t => {
  for (const archived of [true, false]) {
    const h = await inlineFixture(t);
    const { agentId, workspaceId } = h.a;
    const patch = archived ? { archivedAt: new Date().toISOString() } : { background: true };
    h.liveAgents.push({ id: agentId, workspaceId, hostId: h.host.id, title: "Original", status: "closed", ...patch });
    Object.assign(h.provider.agents.get(agentId)!, patch);
    h.bot.threads[0].title = "Saved";
    let calls = 0;
    h.store.selectThread = async () => { calls++; return { agentId }; };
    h.store.chat = async () => { calls++; throw new Error("unexpected read"); };
    h.navigate({ botId: h.bot.id, action: "profile" });
    const reason = archived ? "会话已归档" : "会话归属不匹配";
    const row = h.button("进入会话 Saved，" + reason);
    assert.equal(row.props.disabled, false);
    assert.ok(findAll(row, node => node.props.name === "TriangleAlert").length);
    h.press((archived ? "进入会话 " : "打开话题 ") + "Saved，" + reason);
    assert.equal(h.getParams().chatId, agentId);
    assert.ok(collectText(h.render()).includes(reason));
    assert.equal(h.field(), undefined);
    assert.equal(h.button("前往原生会话"), undefined);
    assert.equal(h.watched.size, 0);
    assert.equal(calls, 0);
    assert.equal(h.button("为 " + h.bot.name + " 新建话题").props.disabled, false);
    if (archived) {
      h.press("结束话题");
      await until(() => h.getParams().action === "profile" ? true : undefined);
      assert.ok((await h.service.list()).bots[0].threads[0].endedAt);
    } else {
      assert.equal(h.button("结束话题"), undefined);
      h.press("为 " + h.bot.name + " 新建话题");
      assert.ok(h.draft());
    }
  }
});

test("an archived topic missing from the live index still opens a recovery view after selection fails", async t => {
  const h = await inlineFixture(t);
  h.bot.threads[0].title = "Gone";
  h.provider.agents.get(h.a.agentId)!.archivedAt = new Date().toISOString();
  h.store.selectThread = async ({ agentId }) => h.service.selectThread({ id: h.bot.id, agentId }, h.provider.paseo);
  h.navigate({ botId: h.bot.id, action: "profile" });
  h.press("进入会话 Gone");
  await until(() => h.getParams().chatId);
  await until(() => h.button("为 " + h.bot.name + " 新建话题"));
  const transcript = findAll(h.render(), n => n.type === "Transcript")[0];
  assert.match(String(transcript.props.error), /已归档/);
  assert.equal(h.watched.size, 0);
  assert.equal(h.field(), undefined);
});

test("archived and missing agents offer a new draft, ownership remains mandatory after native mode changes", async t => {
  const h = await inlineFixture(t);
  const agent = h.provider.agents.get(h.a.agentId)!;
  const input = { id: h.bot.id, agentId: agent.id, hostId: h.host.id };
  h.provider.agents.set(agent.id, { ...agent, archivedAt: new Date().toISOString(), status: "closed" });
  assert.equal((await h.store.chat(input)).status, "ended");
  h.provider.agents.delete(agent.id);
  assert.equal((await h.store.chat(input)).status, "ended");
  h.provider.agents.set(agent.id, { ...agent, metadata: {} });
  await assert.rejects(h.store.chat(input), /归属/);
  h.provider.agents.set(agent.id, { ...agent, currentModeId: "full-access" });
  assert.equal((await h.store.chat(input)).status, "ready");
  assert.equal(h.provider.sent.length, 0);
});

test("drawer separates identity, permissions and ended topic metadata without loading history", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  h.bot.threads.push({ agentId: "ended", workspaceId: "past", title: "只读往期话题",
    createdAt: new Date().toISOString(), endedAt: new Date().toISOString() });
  h.press("Bot 档案与配置");
  h.press("身份与指令");
  assert.match(collectText(h.render()), /系统指令/);
  assert.doesNotMatch(collectText(h.render()), /授权档位|项目作用域/);
  h.press("返回设置");
  h.press("模型与权限");
  assert.match(collectText(h.render()), /服务商.*授权档位.*自动交接/s);
  h.press("返回设置");
  h.press("话题与历史");
  assert.match(collectText(h.render()), /只读往期话题/);
  assert.equal(h.button("查看预览"), undefined);
  assert.deepEqual([...h.watched], [h.a.agentId]);
});

test("resizing through three columns, drawer and stacked settings retains chat, subscription and input", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  h.type("preserved");
  const subscriptions = h.watchedStarts();
  h.press("Bot 档案与配置");
  const settings = findAll(h.render(), n => n.type === "TextInput" && n.props.accessibilityLabel === "搜索设置")[0];
  (settings.props.onChangeText as Action)("记忆");
  assert.ok(h.button("记忆"));
  assert.equal(h.button("模型与权限"), undefined);
  h.press("记忆");
  for (const [width, expected] of [[840, "panel"], [839, "drawer"], [600, "drawer"], [599, "level"], [320, "level"], [1024, "panel"]] as const) {
    const root = findAll(h.render(), n => n.type === "View" && !!n.props.onLayout)[0];
    (root.props.onLayout as Action)({ nativeEvent: { layout: { width } } });
    assert.equal(findAll(h.render(), n => n.props.testID === "bots-" + expected).length, 1, String(width));
    assert.ok(h.button("返回设置"));
    assert.equal(h.field().props.value, "preserved");
    assert.deepEqual([...h.watched], [h.a.agentId]);
  }
  h.press("关闭设置");
  assert.equal(h.field().props.value, "preserved");
  assert.equal(h.watchedStarts(), subscriptions);
});

test("conversation composer resolves skills without sending, then ignores IME, repeated and shifted Enter", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  const surface = findAll(h.render(), n => n.props.testID === "bots-composer")[0];
  assert.equal(style(surface).borderRadius, 16);
  h.type("/ex");
  await until(() => h.button("/explain  Explain"));
  h.press("/explain  Explain");
  assert.equal(h.field().props.value, "/explain ");
  const key = h.field().props.onKeyPress as Action;
  const press = (data: object = {}) => key({ nativeEvent: { key: "Enter", ...data }, preventDefault() {} });
  for (const event of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }, { shiftKey: true }]) press(event);
  assert.equal(h.provider.sent.length, 0);
  press();
  press();
  await until(() => h.provider.sent.length === 1 ? true : undefined);
  await h.ready();
  assert.equal(h.provider.sent.length, 1);
  assert.equal(h.field().props.value, "");
});

for (const theme of [light, dark]) {
  test(`Bot quick choices use the ${theme === dark ? "dark" : "light"} theme for cards and notes`, async t => {
    const h = await inlineFixture(t, true, theme);
    h.withMessages();
    h.navigate(h.params);
    await h.ready();
    await until(() => h.button("A · 继续"));
    const note = findAll(h.render(), node => node.props.placeholder === "补充说明")[0];
    assert.equal(note.props.placeholderTextColor, theme.colors.foregroundMuted);
    assert.equal(style(note).color, theme.colors.foreground);
    assert.equal(style(note).backgroundColor, theme.colors.surface1);
    assert.equal(style(note).borderColor, theme.colors.border);
    const cardStyle = (pressed = false) => (h.button("A · 继续").props.style as
      (state: { pressed: boolean }) => Record<string, unknown>)({ pressed });
    assert.equal(cardStyle().borderColor, theme.colors.border);
    assert.equal(cardStyle(true).backgroundColor, theme.colors.surface2);
    h.press("A · 继续");
    assert.equal(cardStyle().borderColor, theme.colors.accent);
  });
}

test("loaded messages support scoped bookmarks, search, quotes, rich replies and unsubmitted choices", async t => {
  const h = await inlineFixture(t);
  h.withMessages();
  h.provider.sent.push({ agentId: h.a.agentId, text: "needle", messageId: "fixture" });
  h.navigate(h.params);
  await h.ready();
  await until(() => h.button("引用消息"));
  h.type("pending");
  h.press("引用消息");
  assert.match(String(h.field().props.value), /pending[\s\S]*needle/);
  h.press("收藏消息");
  h.press("本次收藏");
  assert.ok(h.button("取消收藏消息"));
  h.press("查找消息");
  const find = findAll(h.render(), n => n.props.placeholder === "查找消息")[0];
  (find.props.onChangeText as Action)("other");
  assert.equal(h.button("引用消息"), undefined);
  h.press("关闭查找");
  assert.ok(h.button("引用消息"));
  assert.ok(findAll(h.render(), n => n.type === "RichCard").length);
  const card = findAll(h.render(), n => n.type === "FactoryCard")[0];
  assert.equal(card.props.agentId, h.a.agentId);
  assert.equal(card.props.workspaceId, h.a.workspaceId);
  assert.equal(card.props.runId, "run-1");
  h.press("A · 继续");
  h.press("填入回复");
  assert.match(String(h.field().props.value), /pending[\s\S]*继续/);
  assert.equal(h.provider.sent.length, 1);
});

test("settings skills insert into the validated thread, and model changes target only the current composer", async t => {
  const h = await inlineFixture(t);
  const models: string[] = [];
  const thinking: string[] = [];
  const native = Object.assign(makeNative(h.a.agentId, h.bot.id), {
    async setModel(model: string) { models.push(model); },
    async setThinking(id: string) { thinking.push(id); },
  });
  Object.assign(native.agent, { provider: "codex" });
  h.catalogReady();
  h.attach(native);
  h.navigate(h.params);
  await h.ready();
  h.type("keep");
  h.press("Bot 档案与配置");
  h.press("技能与命令");
  await until(() => h.button("/explain"));
  h.press("/explain");
  assert.equal(h.field().props.value, "keep\n\n/explain ");
  h.press("当前话题模型");
  await until(() => h.button("Fast"));
  h.press("Fast");
  await until(() => models.length ? true : undefined);
  await h.ready();
  assert.deepEqual(models, ["fast"]);
  assert.deepEqual(thinking, ["low"]);
  assert.equal(h.bot.runtime.model, "wide-alias");
  h.press("当前话题模型");
  const stale = h.button("Fast").props.onPress as Action;
  h.attach(makeNative(h.a.agentId, "other"));
  assert.equal(h.button("Fast").props.disabled, true);
  await stale();
  await h.ready();
  assert.deepEqual(models, ["fast"]);
  assert.equal(h.provider.sent.length, 0);
  assert.equal(h.field().props.value, "keep\n\n/explain ");
});

test("sidebar hover and keyboard actions stay independent, pointer drags clean up on release and unmount", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  const plus = "新话题 " + h.bot.name;
  const visibility = () => style(findAll(h.render(), node => node.type === "View" && style(node)?.opacity !== undefined &&
    findAll(node, n => n.props.accessibilityLabel === plus).length > 0)[0]).opacity;
  const row = findAll(h.render(), n => n.type === "View" && !!n.props.onPointerEnter)[0];
  assert.equal(visibility(), 0);
  (row.props.onPointerEnter as Action)();
  assert.equal(visibility(), 1);
  (row.props.onPointerLeave as Action)();
  assert.equal(visibility(), 0);
  (h.button(plus).props.onFocus as Action)();
  assert.equal(visibility(), 1);
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  assert.equal(h.getParams().chatId, h.a.agentId);
  const begin = (label: string) => {
    const handle = findAll(h.render(), n => n.props.accessibilityLabel === label)[0];
    (handle.props.onPointerDown as Action)({ nativeEvent: { clientX: 300 } });
    assert.equal(h.pointers.size, 3);
  };
  begin("调整列表宽度");
  h.pointers.get("pointermove")!({ clientX: 355 });
  h.pointers.get("pointerup")!({ clientX: 355 });
  assert.equal(h.pointers.size, 0);
  assert.ok(findAll(h.render(), n => n.type === "View" && style(n)?.width === 375).length);
  h.press("Bot 档案与配置");
  begin("调整设置宽度");
  h.pointers.get("pointermove")!({ clientX: 290 });
  h.press("关闭设置");
  h.render();
  assert.equal(h.pointers.size, 0);
  assert.equal(h.watchedStarts(), 1);
});

test("first-message Meta+Enter and repeated clicks submit one request through the shared composer", async t => {
  const h = await setup(t, light, 1100);
  h.openDraft();
  const version = h.launcher.snapshot();
  h.change("meta");
  assert.equal(h.launcher.snapshot(), version);
  const gate = h.gate();
  h.pause(() => gate.promise);
  await until(() => h.active() ? true : undefined);
  assert.equal(style(findAll(h.render(), node => node.props.testID === "bots-composer")[0]).borderRadius, 16);
  assert.ok(findAll(h.render(), n => n.type === "View" && style(n)?.maxWidth === 820).length);
  const send = h.button("发送").props.onPress as Action;
  assert.equal(h.key({ key: "Enter", metaKey: true }), true);
  send();
  const tree = h.render();
  const bubble = findAll(tree, n => n.props.accessibilityLabel === "你的消息")[0];
  assert.equal(style(bubble).maxWidth, "78%");
  assert.equal(style(bubble).backgroundColor, light.colors.surface2);
  assert.ok(findAll(tree, n => style(n)?.maxWidth === 820 && style(n)?.alignSelf === "center" && collectText(n).includes("发送中…")).length);
  assert.equal(collectText(bubble).trim(), "meta");
  assert.equal(h.input().props.value, "");
  assert.equal(h.draft().text, "meta");
  gate.release();
  await until(() => h.getParams().chatId);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.provider.sent.map(item => item.text), ["meta"]);
});

test("open skills reauthorize on scope and runtime changes and discard old actions and late commands", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  h.type("keep");
  const block = h.gate();
  let reads = 0;
  h.commands(async () => {
    const n = ++reads;
    if (n === 2) await block.promise;
    return [{ name: "skill" + n, kind: "skill", description: "Fixture", argumentHint: "" }];
  });
  h.press("Bot 档案与配置");
  h.press("技能与命令");
  const stale = (await until(() => h.button("/skill1"))).props.onPress as Action;
  h.bot.scope = { mode: "all_projects", projectIds: [] };
  assert.equal(h.button("/skill1"), undefined);
  await until(() => reads === 2 ? true : undefined);
  h.bot.runtime = { ...h.bot.runtime, model: "fast" };
  await until(() => h.button("/skill3"));
  block.release();
  await tick(2);
  stale();
  assert.equal(h.button("/skill2"), undefined);
  assert.ok(h.button("/skill3"));
  assert.equal(h.field().props.value, "keep");
  const starts = h.watchedStarts();
  for (const patch of [{ modeId: "readonly" }, { provider: "other" }]) {
    const runtime = { ...h.bot.runtime, ...patch };
    await h.service.update({ id: h.bot.id, patch: { runtime } });
    h.bot.runtime = runtime;
    h.render();
    await h.ready();
    assert.equal(h.field().props.value, "keep");
    assert.equal(h.watchedStarts(), starts);
    assert.doesNotMatch(collectText(h.render()), /配置不一致|仅可查看历史/);
  }
  assert.equal(h.provider.sent.length, 0);
});

test("thread card reports synchronous rename and async close failures while preserving retry state", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  Object.assign(h.store, {
    renameThread() { throw new Error("fixture rename"); },
    async closeThread() { throw new Error("fixture close"); },
  });
  h.press("Bot 档案与配置");
  h.press("话题与历史");
  h.press("重命名");
  const name = () => findAll(h.render(), n => n.props.accessibilityLabel === "话题名称")[0];
  (name().props.onChangeText as Action)("keep title");
  h.press("保存");
  await until(() => collectText(h.render()).includes("fixture rename") ? true : undefined);
  assert.equal(name().props.value, "keep title");
  h.press("取消");
  h.press("结束话题");
  h.press("确认结束");
  await until(() => collectText(h.render()).includes("fixture close") ? true : undefined);
  assert.notEqual(h.button("确认结束").props.disabled, true);
  assert.equal(h.provider.sent.length, 0);
});

test("a cold Bots screen renders the split skeleton, hides other hosts and offers a retry on disconnect", async t => {
  const h = await setup(t, dark, 1100);
  let retries = 0;
  Object.assign(h.store, { hostId: null, loading: true, retry: () => { retries++; } });
  assert.equal(findAll(h.render(), n => n.props.testID === "bots-loading").length, 1);
  assert.doesNotMatch(collectText(h.render()), /正在等待当前宿主/);
  Object.assign(h.store, { hostId: "other", loading: false });
  assert.ok(!collectText(h.render()).includes(h.bot.name));
  Object.assign(h.store, { error: "offline" });
  h.press("重新加载 Bots");
  assert.equal(retries, 1);
  assert.equal(h.watchedStarts(), 0);
});

test("reselecting an open Bot and topic preserves input without RPC, navigation or stream restart", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  h.type("keep me");
  const before = h.launcher.revision();
  const starts = h.watchedStarts();
  let selections = 0;
  h.store.selectThread = async () => { selections++; return { agentId: h.a.agentId }; };
  const click = (prefix: string) => {
    const target = findAll(h.render(), n => String(n.props.accessibilityLabel).startsWith(prefix))[0];
    assert.ok(target, prefix);
    (target.props.onPress as Action)();
  };
  click("继续 " + h.bot.name);
  click("收起 " + h.bot.name);
  click("展开 " + h.bot.name);
  click("进入会话 ");
  await Promise.resolve();
  assert.equal(h.field().props.value, "keep me");
  assert.equal(h.launcher.revision(), before);
  assert.equal(h.watchedStarts(), starts);
  assert.equal(selections, 0);
});

test("remounting the Bots screen keeps sidebar search and expansion only on its own host", async t => {
  const h = await setup(t, dark, 1100);
  const search = () => findAll(h.render(), n => n.type === "TextInput" && n.props.accessibilityLabel === "搜索 Bot")[0];
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  h.allBots.push({ ...h.bot, id: "second", name: "Other", threads: [] });
  h.bot.threads.push({ agentId: "find-me", workspaceId: "ws", title: "Unique title", createdAt: new Date().toISOString() });
  h.press("收起 " + h.bot.name + " 的话题");
  assert.ok(h.button("收起 Other 的话题"));
  assert.equal(h.button("进入会话 Unique title"), undefined);
  (search().props.onChangeText as Action)("unique");
  assert.ok(h.button("进入会话 Unique title"));
  (search().props.onChangeText as Action)(h.bot.name);
  h.render();
  const remount = (hostId: string) => {
    Object.assign(h.store, { loading: true });
    h.render();
    Object.assign(h.host, { id: hostId });
    Object.assign(h.store, { hostId, loading: false });
    h.navigate({});
  };
  remount(h.host.id);
  assert.equal(search().props.value, h.bot.name);
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
  (search().props.onChangeText as Action)("");
  assert.ok(h.button("展开 " + h.bot.name + " 的话题"));
  h.launcher.sidebarViews.clear();
  remount(h.host.id);
  h.press("展开 " + h.bot.name + " 的话题");
  h.launcher.sidebarViews.clear();
  remount(h.host.id);
  h.press("收起 " + h.bot.name + " 的话题");
  remount("different-host");
  assert.equal(search().props.value, "");
  assert.ok(h.button("收起 " + h.bot.name + " 的话题"));
});

test("device display selector persists across Bots and embeds native chat only for the verified target", async t => {
  const h = await inlineFixture(t);
  h.withFailure();
  const native = () => findAll(h.render(), n => n.type === "AgentChat");
  const change = async (label: string) => {
    h.press("聊天显示");
    h.press(label);
    await Promise.resolve();
  };
  h.navigate(h.params);
  await h.ready();
  h.type("未发草稿");
  assert.equal(h.displayPrefs.values.mode, "collapseToolCalls");
  h.press("聊天显示");
  for (const label of ["完整", "折叠工具调用", "折叠轮次", "跟随 Paseo"]) {
    assert.equal((h.button(label).props.accessibilityState as { selected: boolean }).selected, label === "折叠工具调用");
  }
  h.press("折叠工具调用");
  const starts = h.watchedStarts();
  await change("折叠轮次");
  assert.equal(h.displayPrefs.values.mode, "collapseTurns");
  await change("跟随 Paseo");
  assert.equal(native()[0].props.agentId, h.a.agentId);
  assert.equal(native()[0].props.hostId, h.host.id);
  assert.equal(native()[0].props.composer, false);
  await until(() => /1\s+次工具调用失败/.test(collectText(h.render())) ? true : undefined);
  h.press("本次收藏");
  assert.equal(native().length, 0);
  h.press("本次收藏");
  assert.equal(native().length, 1);
  h.press("查找消息");
  const find = findAll(h.render(), n => n.props.placeholder === "查找消息")[0];
  (find.props.onChangeText as Action)("shell");
  assert.equal(native().length, 0);
  h.press("关闭查找");
  assert.equal(native().length, 1);
  assert.equal(h.watchedStarts(), starts);
  await change("完整");
  assert.equal(native().length, 0);
  assert.equal(h.field().props.value, "未发草稿");
  const other = { ...h.bot, id: "other", name: "Second", threads: [], activeAgentId: null };
  h.allBots.push(other);
  h.navigate({ hostId: h.host.id, botId: other.id });
  assert.equal(h.displayPrefs.values.mode, "full");
  await change("跟随 Paseo");
  assert.equal(native().length, 0);
  h.navigate({ ...h.params, hostId: "wrong" });
  assert.equal(native().length, 0);
  assert.equal(h.provider.sent.length, 0);
});

test("chat display write conflicts retain the current selection and offer reload", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  h.displayPrefs.save = async () => false;
  h.press("聊天显示");
  h.press("完整");
  await Promise.resolve();
  assert.equal(h.displayPrefs.values.mode, "collapseToolCalls");
  assert.match(h.errors.at(-1)!, /保存失败/);
  assert.deepEqual(h.reloads, ["display"]);
});

test("unavailable native chat falls back to tools and recovery distinguishes invalid from offline", async t => {
  const h = await inlineFixture(t, false);
  h.displayPrefs.values.mode = "native";
  h.navigate(h.params);
  await h.ready();
  h.press("聊天显示");
  assert.ok(!h.button("跟随 Paseo"));
  assert.equal((h.button("折叠工具调用").props.accessibilityState as { selected: boolean }).selected, true);
  h.press("完整");
  await Promise.resolve();
  h.displayPrefs.status = "invalid";
  h.press("重置显示设置");
  await Promise.resolve();
  h.displayPrefs.status = "error";
  h.press("重试显示设置");
  assert.deepEqual(h.reloads, ["reset", "display"]);
});

test("draft searches across providers and sends with target thinking and safe permissions", async t => {
  const h = await setup(t, light, 390);
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "antigravity", status: "ready",
    modes: [{ id: "full-access" }, { id: "ask" }] }] }));
  h.catalogReady();
  h.openDraft();
  h.change("hello");
  await until(() => h.select()?.props.accessibilityHint === models[0].label ? true : undefined);
  h.press("本话题模型");
  const search = findAll(h.render(), node => node.props.accessibilityLabel === "搜索服务商或模型")[0];
  (search.props.onChangeText as Action)("gEmIni");
  await until(() => h.button("Gemini")?.props.disabled === false ? true : undefined);
  assert.equal(h.button("Fast"), undefined);
  h.press("Gemini");
  assert.equal(h.draft().modeId, "ask");
  assert.equal(h.draft().provider, "antigravity");
  h.press("发送");
  await until(() => h.provider.sent[0]);
  assert.deepEqual(JSON.parse(h.provider.calls.config), { provider: "antigravity/gemini", thinkingOptionId: "medium", modeId: "ask" });
  assert.equal(h.bot.runtime.provider, "codex");
});

test("conversation confirms cross-provider handoff once and opens a writable successor with the unsent draft", async t => {
  const h = await inlineFixture(t);
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "antigravity", status: "ready", modes: [{ id: "ask" }] }] }));
  h.catalogReady();
  h.navigate(h.params);
  await h.ready();
  h.type("continue here");
  for (const cancel of [true, false]) {
    h.press("当前话题模型");
    h.press("Antigravity");
    await until(() => h.button("Gemini")?.props.disabled === false ? true : undefined);
    h.press("Gemini");
    assert.match(collectText(h.render()), /antigravity.*gemini.*对话摘要/s);
    assert.equal(h.provider.calls.create, 1);
    if (cancel) h.press("取消");
  }
  const confirm = h.button("确认交接").props.onPress as Action;
  confirm();
  confirm();
  await until(() => h.getParams().chatId !== h.a.agentId ? true : undefined);
  await h.ready();
  assert.equal(h.provider.calls.create, 2);
  assert.deepEqual(JSON.parse(h.provider.calls.config), { provider: "antigravity/gemini", thinkingOptionId: "medium", modeId: "ask" });
  assert.equal(h.field().props.value, "continue here");
  assert.equal(h.provider.sent.length, 0);
  h.press("发送");
  await until(() => h.provider.sent[0]);
  assert.equal(h.provider.sent[0].agentId, h.getParams().chatId);
});

const screenshot = { type: "image/png", size: 3, data: "AQID" };

test("cross-provider handoff carries pasted images to the successor topic", async t => {
  const h = await inlineFixture(t);
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "antigravity", status: "ready", modes: [{ id: "ask" }] }] }));
  h.catalogReady();
  h.navigate(h.params);
  await h.ready();
  const reply = h.launcher.reply(h.host.id, h.bot.id, h.a.agentId);
  assert.equal(h.paste([screenshot]), true);
  await reply.reading;
  h.press("当前话题模型");
  h.press("Antigravity");
  await until(() => h.button("Gemini")?.props.disabled === false ? true : undefined);
  h.press("Gemini");
  h.press("确认交接");
  await until(() => h.getParams().chatId !== h.a.agentId ? true : undefined);
  await h.ready();
  assert.equal(reply.images, undefined);
  const nextReply = h.launcher.reply(h.host.id, h.bot.id, h.getParams().chatId!);
  assert.deepEqual(nextReply.images, [{ mimeType: screenshot.type, data: screenshot.data }]);
  h.press("发送");
  await until(() => h.provider.sent[0]);
  assert.equal(h.provider.sent[0].agentId, h.getParams().chatId);
});

test("conversation disables model switching while running or waiting on approval", async t => {
  for (const state of [{ status: "running" }, { pendingPermissions: [{}] }]) {
    const h = await inlineFixture(t);
    Object.assign(h.provider.agents.get(h.a.agentId)!, state);
    h.catalogReady();
    h.navigate(h.params);
    await h.ready();
    assert.equal(h.button("当前话题模型").props.disabled, true);
  }
});

test("draft paste leaves text to the browser, validates images, previews and restores image-only drafts", async t => {
  const h = await setup(t);
  h.openDraft();
  const draft = h.draft();
  assert.equal(h.paste([], false), false);
  assert.equal(h.paste([{ ...screenshot, type: "image/svg+xml" }]), true);
  assert.match(collectText(h.render()), /仅支持 PNG/);
  h.paste([{ ...screenshot, size: shared.BOT_IMAGE_BYTES + 1 }]);
  assert.match(collectText(h.render()), /单张图片不能超过/);
  h.paste(Array(shared.BOT_MAX_IMAGES + 1).fill(screenshot));
  assert.match(collectText(h.render()), /最多粘贴/);
  assert.equal(draft.images, undefined);
  assert.equal(h.paste([screenshot]), true);
  assert.equal(h.paste([{ ...screenshot, data: "BAUG" }], false), true);
  assert.equal(h.button("发送").props.disabled, true);
  await draft.reading;
  assert.deepEqual(draft.images, [{ mimeType: screenshot.type, data: screenshot.data }, { mimeType: screenshot.type, data: "BAUG" }]);
  const preview = findAll(h.render(), n => n.type === "Image" && n.props.accessibilityLabel === "待发图片 1")[0];
  assert.deepEqual(preview.props.source, { uri: "data:image/png;base64,AQID" });
  h.press("移除图片 2");
  assert.equal(h.button("添加附件").props.disabled, true);
  h.backToManagement();
  await tick();
  assert.equal(collectText(h.button(h.bot.name + " · 草稿 · 含 1 张图片")).trim(), "草稿 · 含 1 张图片");
  h.press(h.bot.name + " · 草稿 · 含 1 张图片");
  assert.equal(h.draft(), draft);
  await until(() => h.input()?.props.editable ? true : undefined);
  assert.equal(h.button("发送").props.disabled, false);
  h.press("发送");
  await until(() => h.getParams().chatId);
  assert.deepEqual(h.requests[0].submission, { kind: "text", text: "", images: [{ mimeType: "image/png", data: "AQID" }] });
  assert.equal(draft.images, undefined);
});

test("inline paste can send just a screenshot and clears it only after acknowledgement", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  const reply = h.launcher.reply(h.host.id, h.bot.id, h.a.agentId);
  assert.equal(h.paste([screenshot]), true);
  await reply.reading;
  assert.equal(h.launcher.hasReply(h.host.id, h.bot.id, h.a.agentId), true);
  const block = h.gate();
  h.provider.onSend(() => block.promise);
  h.press("发送");
  assert.equal(h.button("移除图片 1").props.disabled, true);
  block.release();
  await until(() => !reply.busy ? true : undefined);
  assert.equal(reply.images, undefined);
  assert.deepEqual(h.provider.sent.map(item => item.text), [""]);
  assert.equal(h.button("发送").props.disabled, true);
});

for (const width of [1280, 600, 599, 375]) {
  test(`direct draft toolbar and anchored provider catalog at ${width}px`, async t => {
    const theme = width >= 600 ? light : dark;
    const h = await setup(t, theme, width);
    h.catalogReady();
    h.openDraft();
    h.change("keep");
    await until(() => h.button("思考档位"));
    const toolbar = findAll(h.render(), node => node.props.testID === "bots-toolbar")[0];
    assert.deepEqual(findAll(toolbar, node => node.type === "Pressable").map(node => node.props.accessibilityLabel),
      ["添加附件", "本话题模型", "思考档位", "审核模式", "加速", "规模", "复制草稿", "放弃草稿", "发送"]);
    assert.ok(findAll(h.button("添加附件"), node => node.props.name === "Plus").length);
    assert.equal(collectText(h.select()).trim(), models[0].label);
    assert.equal(h.button("思考与权限设置"), undefined);
    const icon = findAll(h.select(), node => node.type === "ProviderIcon")[0];
    assert.deepEqual([icon.props.provider, icon.props.hostId, icon.props.size], ["codex", h.host.id, 15]);
    assert.equal(icon.props.color, theme.colors.foreground);
    assert.ok(findAll(toolbar, node => node.props.name === "Brain").length);
    const popover = () => findAll(h.render(), node => node.props.testID === "bots-popover")[0];
    h.press("本话题模型");
    await until(() => h.button("OpenAI Codex"));
    assert.ok(h.button("Antigravity"));
    const panel = popover();
    assert.equal(style(panel).bottom, width >= 600 ? 106 : 0);
    assert.equal(style(panel).left, width >= 600 ? Math.min(90, width - 584) : 0);
    assert.equal(style(panel).width, width >= 600 ? 576 : width);
    assert.equal(findAll(panel, node => node.props.accessibilityRole === "header").length, 0);
    assert.ok(findAll(panel, node => node.props.name === "Search").length);
    assert.ok(findAll(panel, node => node.props.placeholder === "搜索服务商或模型…").length);
    for (const [label, color] of [
      ["OpenAI Codex", theme.colors.foreground], ["Antigravity", theme.colors.foregroundMuted],
      [models[0].label, theme.colors.foreground], ["Fast", theme.colors.foregroundMuted],
    ]) {
      const row = findAll(panel, node => node.props.accessibilityLabel === label)[0];
      const providerIcon = findAll(row, node => node.type === "ProviderIcon")[0];
      assert.equal(providerIcon.props.size, 16, label);
      assert.equal(providerIcon.props.color, color, label);
    }
    assert.match(collectText(panel), /OpenAI Codex.*OpenAI Codex/s);
    const selected = findAll(panel, node => node.props.accessibilityLabel === models[0].label)[0];
    assert.ok(findAll(selected, node => node.props.name === "Check").length);
    assert.ok(findAll(h.button("Fast"), node => node.type === "Text" && collectText(node).trim() === "fast" &&
      style(node).color === theme.colors.foregroundMuted).length);
    h.press("关闭模型选择");
    assert.equal(collectText(h.button("审核模式")).trim(), "Default");
    h.anchor.y = 40;
    h.press("审核模式");
    h.render();
    const menu = popover();
    assert.equal(width >= 600 ? style(menu).top : style(menu).bottom, width >= 600 ? 78 : 0);
    assert.ok(findAll(menu, node => node.props.name === "ShieldAlert").length);
    assert.deepEqual(findAll(menu, node => node.type === "Pressable").map(node => node.props.accessibilityLabel),
      ["full-access", "ask"]);
    h.press("ask");
    assert.equal(popover(), undefined);
    assert.equal(h.draft().modeId, "ask");
  });
}

test("empty catalogs hide unavailable controls and leave the model button disabled", async t => {
  const h = await setup(t);
  h.failures.empty = h.failures.modes = h.failures.controls = true;
  h.openDraft();
  h.draft().modeId = "previous";
  await tick(0);
  const toolbar = findAll(h.render(), node => node.props.testID === "bots-toolbar")[0];
  assert.deepEqual(findAll(toolbar, node => node.type === "Pressable").map(node => node.props.accessibilityLabel),
    ["添加附件", "本话题模型", "放弃草稿", "发送"]);
  assert.equal(h.select().props.disabled, true);
  assert.equal(h.reads(), 0);
  assert.equal(h.draft().modeId, "previous");
  assert.doesNotMatch(collectText(toolbar), /重试|应用模式|运行模式/);
  assert.equal(findAll(toolbar, node => node.type === "TextInput").length, 0);
});

test("failed provider lookup retries inside the open picker and recovers in place", async t => {
  const h = await setup(t);
  h.failures.providers = h.failures.modes = h.failures.controls = true;
  h.openDraft();
  await until(() => h.select()?.props.disabled === false ? true : undefined);
  assert.equal(h.button("重试模型目录"), undefined);
  assert.equal(h.button("审核模式"), undefined);
  assert.equal(h.button("重试服务商选项"), undefined);
  h.press("本话题模型");
  const panel = findAll(h.render(), node => node.props.testID === "bots-popover")[0];
  assert.ok(findAll(panel, node => node.type === "Pressable" && collectText(node).trim() === "重试模型目录").length);
  h.failures.providers = false;
  h.catalogReady();
  h.press("重试模型目录");
  await until(() => h.button("Fast"));
  assert.equal(h.button("重试模型目录"), undefined);
  h.press("Fast");
  assert.equal(h.draft().model, "fast");
  assert.equal(h.button("关闭模型选择"), undefined);
});

test("snapshot default mode is displayed without writing it to the draft", async t => {
  for (const mode of ["ask", "full-access"] as const) {
    const h = await setup(t);
    h.failures.defaultModeId = mode;
    h.openDraft();
    await until(() => h.button("审核模式")?.props.accessibilityHint === mode ? true : undefined);
    assert.equal(collectText(h.button("审核模式")).trim(), mode);
    h.press("审核模式");
    const option = findAll(h.render(), node => node.props.accessibilityLabel === mode)[0];
    assert.ok(findAll(option, node => node.props.name === "Check").length);
    assert.equal(h.button("默认模式"), undefined);
    assert.equal(h.draft().modeId, undefined);
  }
});

test("model popover clips corners, shows search empty state, and closes cleanly when disabled", async t => {
  const h = await setup(t, light, 1280);
  h.catalogReady();
  h.openDraft();
  await until(() => h.select()?.props.disabled === false ? true : undefined);
  const popover = () => findAll(h.render(), node => node.props.testID === "bots-popover")[0];
  h.press("本话题模型");
  await until(() => h.button("OpenAI Codex"));
  assert.equal(style(popover()).overflow, "hidden");
  const search = () => findAll(h.render(), node => node.props.accessibilityLabel === "搜索服务商或模型")[0];
  (search().props.onChangeText as Action)("no-such-model");
  assert.match(collectText(popover()), /没有匹配的模型/);
  h.draft().operation = "text";
  h.draft().busy = "submit";
  h.launcher.publish();
  h.render();
  assert.equal(popover(), undefined);
  h.draft().operation = undefined;
  h.draft().busy = undefined;
  h.launcher.publish();
  h.render();
  assert.equal(popover(), undefined);
  h.press("本话题模型");
  await until(() => popover());
  assert.equal(search().props.value, "");
});

test("runtime settings omit the thinking heading when no thinking options are available", async t => {
  const h = await setup(t, light, 375);
  h.openDraft();
  await until(() => h.button("审核模式"));
  h.press("审核模式");
  assert.ok(h.button("full-access"));
  assert.equal(h.button("思考档位"), undefined);
  assert.doesNotMatch(collectText(h.render()), /思考档位/);
});

test("narrow dark draft applies mode, thinking, toggle and select together before attachment takeover", async t => {
  const h = await setup(t, dark, 375);
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready", modes: [{ id: "full-access" }] }] }));
  h.catalogReady();
  h.openDraft();
  await until(() => h.button("思考档位"));
  h.press("思考档位");
  h.press("medium");
  assert.equal(h.button("关闭思考档位"), undefined);
  h.press("审核模式");
  assert.match(collectText(h.render()), /所有操作无需确认/);
  h.press("full-access");
  await until(() => h.button("加速"));
  h.press("加速");
  await until(() => h.button("规模"));
  h.press("规模");
  h.press("大");
  assert.equal(h.button("关闭规模"), undefined);
  h.press("添加附件");
  await until(() => h.provider.calls.config || undefined);
  assert.deepEqual(JSON.parse(h.provider.calls.config), { provider: "codex/wide-alias", thinkingOptionId: "medium",
    modeId: "full-access", options: { fast: true, size: "large" } });
  assert.equal(h.provider.sent.length, 0);
});

test("chat uses live options, keeps rejected mode clean and applies native mode without changing thread defaults", async t => {
  const h = await inlineFixture(t);
  const agent = h.provider.agents.get(h.a.agentId)!;
  Object.assign(agent, { currentModeId: "ask", availableModes: [{ id: "full-access", label: "完全访问" }, { id: "ask" }],
    controls: runtimeControls, options: { fast: true, size: "small" } });
  const patches: unknown[] = [];
  let reject = true;
  const native = Object.assign(makeNative(agent.id, h.bot.id), {
    async setModel() {},
    async setThinking(value: string) { patches.push(value); },
    async setOptions(value: unknown) { patches.push(value); },
    async setMode(value: string) {
      if (reject) throw new Error("原生拒绝");
      agent.currentModeId = value;
    },
  });
  Object.assign(native.agent, { provider: "codex" });
  h.attach(native);
  h.catalogReady();
  h.navigate(h.params);
  await h.ready();
  assert.ok(findAll(h.button("附件"), node => node.props.name === "Plus").length);
  for (const [menu, label] of [["思考档位", "medium"], ["", "加速"], ["规模", "大"], ["审核模式", "完全访问"]] as const) {
    if (menu) {
      await until(() => h.button(menu));
      h.press(menu);
    }
    await until(() => h.button(label));
    h.press(label);
    await h.ready();
  }
  assert.deepEqual(patches, ["medium", { fast: false }, { size: "large" }]);
  assert.match(collectText(h.render()), /原生拒绝/);
  assert.equal((await h.service.list()).bots[0].threads[0].modeId, undefined);
  reject = false;
  h.press("审核模式");
  h.press("完全访问");
  await until(() => agent.currentModeId === "full-access" || undefined);
  assert.equal((await h.service.list()).bots[0].threads[0].modeId, undefined);
  await h.ready();
  h.type("still writable");
  h.press("发送");
  await until(() => h.provider.sent[0]);
  assert.equal(h.provider.sent[0].agentId, agent.id);
});

test("after a native provider switch chat targets the live composer and hands off back to the original provider", async t => {
  const h = await inlineFixture(t);
  const agent = h.provider.agents.get(h.a.agentId)!;
  Object.assign(agent, { provider: "antigravity", model: "gemini", currentModeId: "full-access",
    thinkingOptionId: "high", availableModes: [{ id: "ask" }, { id: "full-access" }] });
  const changes: string[] = [];
  const native = Object.assign(makeNative(agent.id, h.bot.id), {
    async setModel(value: string) { changes.push(value); },
    async setThinking(value: string) { changes.push(value); },
    async setMode(value: string) { changes.push(value); agent.currentModeId = value; },
  });
  Object.assign(native.agent, { provider: "antigravity" });
  h.attach(native);
  h.catalogReady();
  h.navigate(h.params);
  await h.ready();
  await until(() => h.button("思考档位"));
  assert.equal(h.button("当前话题模型").props.accessibilityHint, "Gemini");
  assert.equal(h.button("思考档位").props.accessibilityHint, "high");
  assert.equal(h.button("审核模式").props.accessibilityHint, "full-access");
  h.press("思考档位");
  h.press("medium");
  await until(() => changes[0]);
  await h.ready();
  h.press("审核模式");
  h.press("ask");
  await until(() => changes[1]);
  await h.ready();
  assert.deepEqual(changes, ["medium", "ask"]);
  assert.equal(h.bot.threads[0].modeId, undefined);
  h.press("当前话题模型");
  await until(() => h.button("OpenAI Codex"));
  h.press("OpenAI Codex");
  await until(() => h.button("Fast")?.props.disabled === false || undefined);
  h.press("Fast");
  assert.ok(h.button("确认交接"));
  assert.deepEqual(changes, ["medium", "ask"]);
});

test("cross-provider confirmation edits the new runtime without carrying the old options", async t => {
  const h = await inlineFixture(t);
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "antigravity", status: "ready",
    modes: [{ id: "ask" }, { id: "full-access" }] }] }));
  Object.assign(h.provider.agents.get(h.a.agentId)!, { options: { obsolete: true } });
  h.catalogReady();
  h.navigate(h.params);
  await h.ready();
  h.press("当前话题模型");
  h.press("Antigravity");
  await until(() => h.button("Gemini")?.props.disabled === false ? true : undefined);
  h.press("Gemini");
  h.press("high");
  h.press("full-access");
  await until(() => h.button("大"));
  h.press("大");
  assert.match(collectText(h.render()), /审核模式\s+full-access.*size large/s);
  h.press("确认交接");
  await until(() => h.getParams().chatId !== h.a.agentId ? true : undefined);
  assert.deepEqual(JSON.parse(h.provider.calls.config), { provider: "antigravity/gemini",
    thinkingOptionId: "high", modeId: "full-access", options: { size: "large" } });
});

test("dispatch bar follows the current topic and host, preserves approvals and opens the child", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  assert.equal(h.button("派工进度"), undefined);
  const child = { id: "child", hostId: h.host.id, parentAgentId: h.a.agentId, title: "主程",
    status: "running", model: "test-model", workspaceId: "worktree" };
  h.liveAgents.push(child, { ...child, id: "review", title: "评审", status: "idle", attentionReason: "permission" },
    { ...child, id: "old", title: "旧任务", archivedAt: "today" },
    { ...child, id: "helper", background: true, title: "后台辅助" },
    { ...child, id: "waiting", parentAgentId: undefined, labels: { "paseo.parent-agent-id": h.a.agentId },
      status: "idle", waitingOn: 1, title: "等待任务" },
    { ...child, id: "other", parentAgentId: "other-topic" }, { ...child, id: "remote", hostId: "remote" },
    { ...child, id: "conflict", labels: { "paseo.parent-agent-id": "wrong" } });
  assert.match(collectText(h.render()), /待审批 1 · 执行中 1 · 等待中 1/);
  assert.match(collectText(h.render()), /等待派工结果/);
  h.press("派工进度");
  assert.match(collectText(h.render()), /test-model/);
  assert.doesNotMatch(collectText(h.render()), /旧任务|后台辅助/);
  child.status = "error";
  assert.match(collectText(h.render()), /待审批 1 · 失败 1/);
  h.press("打开子会话 主程");
  assert.deepEqual(h.opened, [{ agentId: "child", serverId: h.host.id }]);
  assert.equal(h.provider.sent.length, 0);
});

test("optimistic echoes reconcile identical sends by id and preserve earlier history", async t => {
  const h = await inlineFixture(t);
  const rows = () => findAll(h.render(), n => n.type === "Transcript")[0].props.messages as {text:string; delivery?: string}[];
  h.projected.distinctIds = true;
  h.provider.sent.push({ agentId: h.a.agentId, text: "same", messageId: "older" });
  h.navigate(h.params);
  await h.ready();
  for (let i = 2; i <= 3; i++) {
    h.type("same");
    h.press("发送");
    assert.equal(rows().length, i);
    assert.equal(rows().at(-1)?.delivery, "发送中…");
    await until(() => rows().length === i && rows().every(m => !m.delivery) ? true : undefined);
  }
  assert.equal(new Set(h.provider.sent.map(m => m.messageId)).size, 3);
  assert.deepEqual(h.launcher.reply(h.host.id, h.bot.id, h.a.agentId).outgoing, []);
});

test("composer recalls only the current topic's confirmed prompts and protects edits, selection and IME", async t => {
  const h = await inlineFixture(t);
  for (const [i, text] of ["first", "second\nline", "second\nline", "[paseo-plus:bot-schedule]\ncheck"].entries()) {
    h.provider.sent.push({ agentId: h.a.agentId, messageId: String(i), text });
  }
  h.provider.sent.push({ agentId: "other", messageId: "not-ours", text: "other topic" });
  h.navigate(h.params);
  await h.ready();
  const key = (name: string, start = 0, end = start, extra = {}) => {
    let prevented = false;
    (h.field().props.onKeyPress as Action)({
      nativeEvent: { key: name, target: {selectionStart: start, selectionEnd: end}, ...extra },
      preventDefault: () => { prevented = true; },
    });
    return prevented;
  };
  assert.equal(key("ArrowUp", 0, 0, { isComposing: true }), false);
  assert.equal(key("ArrowUp", 0, 0, { shiftKey: true }), false);
  assert.equal(key("ArrowUp"), true);
  assert.equal(h.field().props.value, "second\nline");
  assert.equal(key("ArrowUp", 0, 3), false);
  assert.equal(key("ArrowUp", 9), false);
  assert.equal(key("ArrowUp"), true);
  assert.equal(h.field().props.value, "first");
  assert.equal(key("ArrowDown"), true);
  assert.equal(key("ArrowDown", 10), true);
  assert.equal(h.field().props.value, "");
  key("ArrowUp");
  h.type("edited");
  assert.equal(key("ArrowDown"), false);
  assert.equal(h.field().props.value, "edited");
  h.type("");
  h.paste([screenshot]);
  await h.launcher.reply(h.host.id, h.bot.id, h.a.agentId).reading;
  assert.equal(key("ArrowUp"), false);
  assert.equal(h.provider.sent.length, 5);
});

test("fork creates a separate unsent draft up to the selected message and keeps the old topic intact", async t => {
  const h = await inlineFixture(t);
  h.withMessages();
  h.openDraft();
  h.change("keep old draft");
  const previous = h.getParams().draftId!;
  for (const [i, text] of ["first", "boundary", "after"].entries()) {
    h.provider.sent.push({ agentId: h.a.agentId, text, messageId: String(i) });
  }
  h.navigate(h.params);
  await h.ready();
  h.type("source draft");
  const forks = findAll(h.render(), n => n.type === "Pressable" && n.props.accessibilityLabel === "从此处分叉话题");
  assert.equal(forks.length, 3);
  (forks[1].props.onPress as Action)();
  await until(() => h.getParams().draftId);
  assert.notEqual(h.getParams().draftId, previous);
  assert.equal(h.launcher.getDraft(h.host.id, h.bot.id, previous)?.text, "keep old draft");
  assert.equal(h.launcher.reply(h.host.id, h.bot.id, h.a.agentId).text, "source draft");
  assert.equal(h.input().props.value, "");
  const preview = findAll(h.render(), n => n.props.testID === "bot-fork-preview")[0];
  assert.equal(style(preview).maxWidth, 820);
  assert.equal(style(preview).alignSelf, "center");
  assert.match(collectText(preview), /boundary/);
  assert.equal(h.provider.sent.length, 3);
  assert.equal(h.button("发送").props.disabled, true);
  h.change("new instruction");
  h.press("发送");
  await until(() => h.provider.sent[3]);
  const sent = h.provider.sent[3];
  assert.notEqual(sent.agentId, h.a.agentId);
  assert.match(sent.text, /仅作引用[\s\S]*first[\s\S]*boundary[\s\S]*new instruction$/);
  assert.doesNotMatch(sent.text, /after|source draft|keep old draft/);
  assert.equal(h.provider.agents.has(h.a.agentId), true);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  await until(() => h.button("原话题"));
  h.press("原话题");
  assert.equal(h.getParams().chatId, h.a.agentId);
  await h.ready();
  assert.equal(h.field().props.value, "source draft");
});

test("early echo while revisiting a sending topic stays single until the exact receipt arrives", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  const gate = h.gate();
  const chat = h.store.chat;
  h.store.chat = async input => {
    const result = await chat(input);
    if (input.submission) await gate.promise;
    return result;
  };
  h.type("early");
  h.press("发送");
  await until(() => h.provider.sent[0]);
  h.openDraft();
  h.render();
  h.navigate(h.params);
  const rows = () => findAll(h.render(), n => n.type === "Transcript")[0]?.props.messages as {text:string; delivery?:string}[];
  await until(() => rows()?.some(row => row.text === "early" && !row.delivery) ? true : undefined);
  assert.equal(rows().length, 1);
  gate.release();
  await h.ready();
  assert.equal(rows().length, 1);
  assert.equal(h.provider.sent.length, 1);
});

test("native display exposes a fork picker and removing its quote leaves a plain new topic", async t => {
  const h = await inlineFixture(t);
  h.displayPrefs.values.mode = "native";
  h.provider.sent.push({ agentId: h.a.agentId, text: "original", messageId: "source" });
  h.withMessages();
  h.navigate(h.params);
  await h.ready();
  h.press("选择分叉点");
  assert.ok(h.button("从此处分叉话题"));
  h.press("返回原生视图");
  assert.equal(findAll(h.render(), n => n.type === "AgentChat").length, 1);
  h.press("选择分叉点");
  h.press("从此处分叉话题");
  await until(() => h.input());
  h.change("new");
  h.press("移除引用");
  h.press("发送");
  await until(() => h.provider.sent[1]);
  assert.equal(h.provider.sent[1].text, "new");
  assert.equal(h.requests.at(-1)?.forkedFromAgentId, undefined);
});

test("queue echo appears only in the banner before and after acknowledgement, then once in the timeline", async t => {
  const h = await inlineFixture(t);
  h.projected.distinctIds = true;
  Object.assign(h.provider.agents.get(h.a.agentId)!, { status: "running" });
  h.navigate(h.params);
  await h.ready();
  const gate = h.gate();
  const chat = h.store.chat;
  const reply = h.launcher.reply(h.host.id, h.bot.id, h.a.agentId);
  const rows = () => findAll(h.render(), n => n.type === "Transcript")[0]?.props.messages as { text: string; delivery?: string }[] | undefined;
  h.store.chat = async input => {
    const result = await chat(input);
    if (input.submission) await gate.promise;
    return result;
  };
  h.type("queued once");
  h.press("排队发送");
  await until(() => h.provider.sent.length ? true : undefined);
  const message = h.provider.sent.pop()!;
  assert.equal(rows()?.[0]?.delivery, "发送中…");
  h.emitQueue(h.a.agentId, [{ id: message.messageId, text: message.text }]);
  assert.match(collectText(h.render()), /排队中.*queued once/);
  assert.equal(rows()?.length ?? 0, 0);
  gate.release();
  await h.ready();
  assert.equal(rows()?.length ?? 0, 0);
  assert.equal(reply.outgoing.length, 0);
  h.provider.sent.push(message);
  h.emitQueue(h.a.agentId, []);
  h.refreshTimeline.get(h.a.agentId)!();
  await until(() => rows()?.[0]?.text);
  assert.doesNotMatch(collectText(h.render()), /排队中|等待同步/);
  assert.equal(rows()?.length, 1);
  assert.equal(rows()?.[0]?.delivery, undefined);
  assert.equal(h.provider.sent.length, 1);
});

test("a failed fork keeps the receipt alert and returning to edit removes only the unconfirmed echo", async t => {
  const h = await inlineFixture(t);
  h.withMessages();
  h.provider.sent.push({ agentId: h.a.agentId, messageId: "old", text: "existing" });
  const chat = h.store.chat;
  let failHistory = false;
  h.store.chat = async input => {
    if (failHistory && !input.submission) throw new Error("fork history unavailable");
    return chat(input);
  };
  h.navigate(h.params);
  await h.ready();
  h.provider.onSend(async () => { throw new Error("timeout"); });
  h.type("unconfirmed");
  h.press("发送");
  await until(() => h.button("核对发送回执"));
  const reply = h.launcher.reply(h.host.id, h.bot.id, h.a.agentId);
  const error = reply.error!;
  assert.ok(error);
  const rows = () => findAll(h.render(), n => n.type === "Transcript")[0].props.messages as { text: string; delivery?: string }[];
  assert.equal(rows().at(-1)?.delivery, "待核对");
  failHistory = true;
  h.press("从此处分叉话题");
  await until(() => collectText(h.render()).includes("fork history unavailable") ? true : undefined);
  assert.equal(reply.error, error);
  assert.ok(collectText(h.render()).includes(error));
  assert.ok(h.button("核对发送回执"));
  h.press("已核对，返回编辑");
  assert.equal(h.field().props.editable, true);
  assert.equal(h.field().props.value, "unconfirmed");
  assert.equal(reply.outgoing.length, 0);
  assert.deepEqual(rows().map(m => m.text), ["existing"]);
  assert.equal(h.provider.sent.length, 1);
});

test("slash recall skips the command menu until edited and a fork contributes only its instruction", async t => {
  const h = await inlineFixture(t);
  const text = botMessages.forkMessage("用户 > history\n助手 > do not recall", "fork instruction");
  for (const [i, value] of [text, "/explain", "[paseo-plus:bot-fork]\nbad"].entries()) {
    h.provider.sent.push({ agentId: h.a.agentId, messageId: String(i), text: value });
  }
  let calls = 0;
  h.commands(async () => { calls++; return [{ name: "explain", kind: "skill", description: "Use skill", argumentHint: "" }]; });
  h.navigate(h.params);
  await h.ready();
  const key = (key: string) => {
    let handled = false;
    (h.field().props.onKeyPress as Action)({ nativeEvent: { key }, preventDefault() { handled = true; } });
    return handled;
  };
  assert.ok(key("ArrowUp"));
  assert.equal(h.field().props.value, "/explain");
  assert.ok(key("ArrowUp"));
  assert.equal(h.field().props.value, "fork instruction");
  assert.ok(key("ArrowDown"));
  assert.equal(h.field().props.value, "/explain");
  assert.equal(calls, 0);
  h.type("/exp");
  assert.equal(key("ArrowUp"), false);
  await until(() => calls || undefined);
  assert.equal(h.field().props.value, "/exp");
});

test("fork uses the live model, isolates permission and options, and restores separately from a blank topic", async t => {
  const h = await inlineFixture(t);
  h.withMessages();
  Object.assign(h.provider.agents.get(h.a.agentId)!, { model: "fast", thinkingOptionId: "low", currentModeId: "full-access",
    options: { fast: true }, availableModes: [{ id: "full-access", isUnattended: true }, { id: "ask" }] });
  h.projected.limit = 1;
  for (const [i, text] of ["api_key=private-fixture\nreadable line", "last line"].entries()) {
    h.provider.sent.push({ agentId: h.a.agentId, messageId: String(i), text });
  }
  h.navigate(h.params);
  await h.ready();
  h.press("从此处分叉话题");
  await until(() => h.input());
  const fork = h.draft();
  assert.equal(fork.model, "fast");
  assert.equal(fork.thinkingOptionId, "low");
  assert.equal(fork.modeId, "ask");
  assert.equal(fork.options, undefined);
  assert.ok(h.projected.calls.includes("before"));
  assert.equal(fork.fork?.quote, "用户 > api_key=[已脱敏]\n> readable line\n用户 > last line");
  assert.doesNotMatch(collectText(h.render()), /private-fixture/);
  h.change("keep this");
  h.press("返回原话题");
  await h.ready();
  assert.equal(h.getParams().chatId, h.a.agentId);
  assert.ok(h.button(h.bot.name + " · 分叉草稿 · keep this"));
  h.openDraft();
  assert.notEqual(h.draft().id, fork.id);
  assert.equal(h.draft().fork, undefined);
  assert.equal(h.input().props.value, "");
  h.press(h.bot.name + " · 分叉草稿 · keep this");
  assert.equal(h.draft().id, fork.id);
  assert.equal(h.input().props.value, "keep this");
  assert.equal(h.provider.sent.length, 2);
});

test("fork shows clipping, enforces the combined length, and sends only the sanitized preview", async t => {
  const h = await inlineFixture(t);
  h.withMessages();
  h.provider.sent.push({ agentId: h.a.agentId, messageId: "large", text: "Bearer not-for-target\n" + "x".repeat(92_000) });
  h.navigate(h.params);
  await h.ready();
  h.press("从此处分叉话题");
  await until(() => h.input());
  assert.match(collectText(h.render()), /历史较长/);
  const preview = h.draft().fork!.quote;
  assert.doesNotMatch(preview, /not-for-target/);
  assert.match(preview, /已截断/);
  h.change("y".repeat(99_000));
  assert.match(collectText(h.render()), /含引用最多 100,000/);
  assert.equal(h.button("发送").props.disabled, true);
  assert.equal(h.requests.length, 0);
  h.change("new user instruction");
  h.press("发送");
  await until(() => h.provider.sent[1]);
  assert.equal(h.provider.sent[1].text, botMessages.forkMessage(preview, "new user instruction"));
  assert.equal(h.requests[0].modeId, null);
  assert.equal(h.requests[0].options, null);
});

test("native display can fork across providers, send the masked history and return to the untouched source", async t => {
  const h = await inlineFixture(t);
  h.displayPrefs.values.mode = "native";
  h.withMessages();
  h.catalogReady();
  h.provider.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready" },
    { provider: "antigravity", status: "ready", modes: [{ id: "full-access" }, { id: "ask" }] }] }));
  const text = "password=\"private value\"\nAuthorization: Basic sample-credential";
  h.provider.sent.push({ agentId: h.a.agentId, text, messageId: "native-source" });
  h.navigate(h.params);
  await h.ready();
  h.press("选择分叉点");
  h.press("从此处分叉话题");
  await until(() => h.input());
  const quote = h.draft().fork!.quote;
  assert.doesNotMatch(quote, /private|value|sample-credential/);
  h.change("continue here");
  await until(() => h.select()?.props.accessibilityHint === models[0].label ? true : undefined);
  h.press("本话题模型");
  h.press("Antigravity");
  await until(() => h.button("Gemini")?.props.disabled === false ? true : undefined);
  h.press("Gemini");
  h.press("发送");
  await until(() => h.button("原话题"));
  assert.equal(h.provider.sent[1].text, botMessages.forkMessage(quote, "continue here"));
  assert.deepEqual(JSON.parse(h.provider.calls.config), { provider: "antigravity/gemini", thinkingOptionId: "medium", modeId: "ask" });
  h.press("原话题");
  await h.ready();
  assert.equal(h.getParams().chatId, h.a.agentId);
  assert.equal(h.provider.sent[0].text, text);
  assert.equal(h.provider.sent.length, 2);
  assert.equal(findAll(h.render(), n => n.type === "AgentChat").length, 1);
});

test("hide toggle describes both Plus entry points and upstream settings save and remove a private binding", async t => {
  const h = await setup(t);
  h.settings();
  h.showSidebar();
  const switchOn = (label: string) => {
    const toggle = findAll(h.render(), node => node.type === "SettingsSwitch" && node.props.label === label)[0];
    assert.equal(toggle.props.value, false);
    (toggle.props.onValueChange as Action)(true);
  };
  assert.ok(h.button("Bots"));
  const label = "隐藏旧 Plus Bots 入口";
  const toggle = findAll(h.render(), n => n.type === "SettingsSwitch" && n.props.label === label)[0];
  assert.match(String(toggle.props.hint), /左侧栏.*旧 Bots 入口.*新建工作区页.*旧 Plus Bot 快捷入口/);
  switchOn(label);
  h.press("保存 Bot 设置");
  await tick(0);
  assert.equal(h.prefs.values.hideSidebarEntry, true);
  assert.equal(h.button("Bots"), undefined);
  h.press("原版助手 · codex");
  switchOn("启用外挂适配");
  h.press("所有项目");
  h.press("自定义");
  h.press("重试工厂任务");
  h.press("保存绑定");
  await tick(0);
  const binding = h.bindings.get("original")!;
  assert.equal(binding.enabled, true);
  assert.equal(binding.scope.mode, "all_projects");
  assert.equal(binding.autonomy.mode, "custom");
  assert.ok(!binding.autonomy.allowedActions.includes("factory_control_retry"));
  h.press("移除绑定");
  assert.equal(h.button("保存绑定"), undefined);
  assert.ok(h.button("取消"));
  assert.ok(h.button("确认移除绑定"));
  assert.ok(findAll(h.render(), node => node.type === "Text" && String(node.props.children).includes("原版 Bot 本身不会被删除")).length > 0);
  h.press("取消");
  assert.ok(h.button("保存绑定"));
  assert.ok(h.button("移除绑定"));
  assert.equal(h.bindings.size, 1);
  h.press("移除绑定");
  h.press("确认移除绑定");
  await tick(0);
  assert.equal(h.bindings.size, 0);
});

test("avatar key settings isolates clear confirmation with ConfirmBar before deleting saved key", async t => {
  const h = await setup(t);
  h.settings();
  h.render();
  await tick(0);
  assert.ok(h.button("保存头像密钥"));
  assert.ok(h.button("清除密钥"));
  h.press("清除密钥");
  assert.equal(h.button("保存头像密钥"), undefined);
  assert.ok(h.button("取消"));
  assert.ok(h.button("确认清除密钥"));
  assert.ok(findAll(h.render(), node => node.type === "Text" && String(node.props.children).includes("清除本机保存的 AI 头像密钥")).length > 0);
  assert.deepEqual(h.avatarKeyCalls, []);
  h.press("取消");
  assert.ok(h.button("保存头像密钥"));
  assert.ok(h.button("清除密钥"));
  assert.deepEqual(h.avatarKeyCalls, []);
  h.press("清除密钥");
  h.press("确认清除密钥");
  await tick(0);
  assert.deepEqual(h.avatarKeyCalls, [null]);
  assert.equal(h.button("清除密钥"), undefined);
});

test("outline tab follows the current Bot topic and collapses without changing chat", async t => {
  const h = await inlineFixture(t);
  h.navigate(h.params);
  await h.ready();
  const panel = () => findAll(h.render(), node => node.type === "OutlinePanel")[0]?.props;
  h.press("Bot 档案与配置");
  assert.equal(panel(), undefined);
  h.press("会话大纲");
  assert.equal(panel()?.agentId, h.a.agentId);
  assert.equal(panel()?.hostId, h.host.id);
  const second = await h.service.createThread({ id: h.bot.id }, h.provider.paseo);
  Object.assign(h.bot, (await h.service.list()).bots[0]);
  h.navigate({ ...h.params, chatId: second.agentId });
  await h.ready();
  assert.equal(panel()?.agentId, second.agentId);
  h.press("Bot 档案");
  assert.equal(panel(), undefined);
  h.press("会话大纲");
  h.press("收起会话大纲");
  assert.equal(panel(), undefined);
  assert.equal(h.getParams().chatId, second.agentId);
});
