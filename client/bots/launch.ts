import type { ForkContext } from "./chat-stream";
import { resolveEnterKey } from "./logic";
import { type BotRecord, type BotImage, BOT_ID_METADATA_KEY, normalizeProviderId } from "../../shared/bots";
import type { AgentRef, PluginClientContext } from "@getpaseo/plugin/client";

export const BOTS_SCREEN_ID = "bots";

export type TopicRuntime = BotRecord["runtime"];

export type ImageQueue = {
  images?: BotImage[];
  reading?: Promise<void>;
  pendingImages?: number;
  imageError?: string;
};

export function hasImages(queue: ImageQueue) {
  return Boolean(queue.images?.length || queue.reading);
}

export type TopicDraft = ImageQueue & {
  id: string;
  hostId: string;
  botId: string;
  text: string;
  subscribeText(listener: () => void): () => void;
  publishText(): void;
  provider: string;
  model: string;
  modeId?: string;
  options?: TopicRuntime["options"];
  selection?: { start: number; end: number };
  operation?: "text" | "attachment";
  result?: { agentId: string; status: "ready" | "sent" | "uncertain" | "pending" };
  thinkingOptionId?: string | null;
  busy?: "submit" | "resume" | "check";
  error?: string;
  checkRequired?: boolean;
  returnChatId?: string;
  fork?: ForkContext;
};

export function isRecoverable(draft: TopicDraft) {
  return Boolean(draft.operation || draft.fork || draft.text || hasImages(draft));
}

const browser = globalThis as typeof globalThis & {
  localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  document?: { activeElement?: unknown };
  location?: { href: string };
  navigation?: EventTarget;
  addEventListener?: EventTarget["addEventListener"];
  removeEventListener?: EventTarget["removeEventListener"];
};

const collapsedKey = (hostId: string) => "paseo-plus:bots:collapsed:" + hostId;

export function readCollapsedBots(hostId: string): string[] {
  try {
    const ids: unknown = JSON.parse(browser.localStorage?.getItem(collapsedKey(hostId)) ?? "[]");
    return Array.isArray(ids) && ids.every(id => typeof id === "string") ? ids : [];
  } catch { return []; }
}

export function saveCollapsedBots(hostId: string, ids: string[]) {
  try { browser.localStorage?.setItem(collapsedKey(hostId), JSON.stringify(ids)); }
  catch { return; }
}

export const readDraftRoute = () => browser.document ? browser.location?.href : undefined;

export function subscribeDraftRoute(listener: () => void) {
  if (!browser.document) return () => {};
  browser.navigation?.addEventListener("currententrychange", listener);
  browser.addEventListener?.("popstate", listener);
  return () => {
    browser.navigation?.removeEventListener("currententrychange", listener);
    browser.removeEventListener?.("popstate", listener);
  };
}

export function isDraftRoute(href: string | undefined, draftId: string) {
  if (href === undefined) return true;
  const params = new URL(href).searchParams;
  return (params.get("param.draftId") ?? params.get("draftId")) === draftId;
}

export function trackDraftRoute(
  read = readDraftRoute,
  subscribe = subscribeDraftRoute,
  openingDraftId?: string,
) {
  let start = read();
  let stayed = true;
  const current = () => {
    if (!stayed) return false;
    const href = read();
    if (href === start) return true;
    if (!openingDraftId || !href || !isDraftRoute(href, openingDraftId)) {
      stayed = false;
      return false;
    }
    openingDraftId = undefined;
    start = href;
    return true;
  };
  const unsubscribe = subscribe(current);
  const timer = browser.document && !browser.navigation ? setInterval(current, 100) : undefined;
  return { current, dispose() { unsubscribe(); clearInterval(timer); } };
}

let requestSequence = 0;
export function newChatRequestId() {
  const random = globalThis.crypto;
  return random?.getRandomValues
    ? Array.from(random.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
    : [Date.now(), ++requestSequence, ...Array.from({ length: 4 }, () => Math.floor(Math.random() * 2 ** 32))]
      .map(value => value.toString(36)).join("-");
}

export type QuickReceipt = {
  hostId: string; botId: string; agentId: string; text: string; requestId: string;
  source: symbol; busy: boolean;
};

type SyncTarget = { hostId: string; botId: string; agentId?: string; expires: number };

export type Outgoing = {
  requestId: string; text: string; imageCount?: number; messageId?: string;
  previousIds?: Set<string>;
  afterRow?: string;
  delivery: "发送中…" | "等待同步" | "待核对";
};

function createReply(release: () => void) {
  let activity = 0;
  let version = 0;
  const listeners = new Set<() => void>();
  const state: ImageQueue & { text: string; busy?: boolean; uncertain?: string; error?: string; outgoing: Outgoing[] } =
    { text: "", outgoing: [] };
  const releaseIfEmpty = () => {
    if (!listeners.size && !state.text && !hasImages(state) && !state.busy && !state.uncertain && !state.error) release();
  };
  return Object.assign(state, {
    snapshot: () => version,
    activitySnapshot: () => activity,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); queueMicrotask(releaseIfEmpty); };
    },
    publish(kind?: "edit") {
      if (kind !== "edit") activity++;
      version++;
      listeners.forEach(listener => listener());
      releaseIfEmpty();
    },
  });
}

export function createBotLauncher(openScreen: PluginClientContext["openScreen"]) {
  let upstream: { request: string; ref: AgentRef } | undefined;
  let workspace: { hostId: string } | undefined;
  const bookmarks = new Set<string>();
  const receipts = new Map<string, QuickReceipt>();
  let syncing: SyncTarget | undefined;
  const sidebarViews = new Map<string, { query: string; collapsed: string[]; listWidth: number; panelWidth: number; outlineOpen?: boolean }>();
  const replies = new Map<string, ReturnType<typeof createReply>>();
  let version = 0;
  let navigation = 0;
  const drafts = new Map<string, TopicDraft>();
  const hostDrafts = (hostId: string) => [...drafts.values()].filter(draft => draft.hostId === hostId);
  const active = new Map<string, string>();
  const listeners = new Set<() => void>();
  const views = new Map<symbol, { draftId: string; saveSelection?: (release: boolean) => void }>();
  const pendingSends = new Map<TopicDraft, (view?: symbol) => void>();
  const draftKey = (hostId: string, botId: string) => JSON.stringify([hostId, botId]);
  const snapshot = () => version;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const publish = () => {
    version++;
    listeners.forEach(listener => listener());
  };
  const advance = () => {
    navigation++;
    publish();
  };
  const getActive = (hostId: string, botId: string) => drafts.get(active.get(draftKey(hostId, botId)) ?? "");
  let focusOrigin: { draftId: string; revision: number; element: unknown; route?: string } | undefined;
  const showDraft = (draft: TopicDraft) => {
    advance();
    focusOrigin = { draftId: draft.id, revision: navigation, element: browser.document?.activeElement };
    pendingSends.get(draft)?.();
    openScreen({ screenId: BOTS_SCREEN_ID, params: { hostId: draft.hostId, botId: draft.botId, draftId: draft.id } });
  };
  const discard = (draft: TopicDraft) => {
    const key = draftKey(draft.hostId, draft.botId);
    if (active.get(key) === draft.id) active.delete(key);
    drafts.delete(draft.id);
    publish();
  };
  const openDraft = (hostId: string, botId: string, runtime: TopicRuntime, text = "", separate = false, returnChatId?: string, fork?: ForkContext) => {
    const key = draftKey(hostId, botId);
    let draft = getActive(hostId, botId);
    if (!draft || separate || draft.operation || draft.fork || fork) {
      const id = newChatRequestId();
      const previous = draft;
      const textListeners = new Set<() => void>();
      draft = { id: `draft-${id}`, hostId, botId, provider: normalizeProviderId(runtime.provider), model: runtime.model,
        subscribeText(listener) {
          textListeners.add(listener);
          return () => { textListeners.delete(listener); };
        },
        publishText() { textListeners.forEach(listener => listener()); },
        modeId: runtime.modeId, options: runtime.options, thinkingOptionId: runtime.thinkingOptionId ?? null, text, returnChatId, fork };
      drafts.set(draft.id, draft);
      active.set(key, draft.id);
      if (previous && !isRecoverable(previous)) discard(previous);
    }
    showDraft(draft);
  };

  return {
    sidebarViews, bookmarks, openDraft, getActive, showDraft, discard, snapshot, subscribe, publish,
    openUpstream(ref: AgentRef) {
      const request = newChatRequestId();
      upstream = { request, ref };
      openScreen({ screenId: BOTS_SCREEN_ID, params: { upstreamRequest: request } });
    },
    takeUpstream(request: string) {
      if (upstream?.request !== request) return;
      const { ref } = upstream;
      upstream = undefined;
      return ref;
    },
    mountWorkspace(hostId: string) {
      const current = workspace = { hostId };
      publish();
      return () => {
        if (workspace !== current) return;
        workspace = undefined;
        publish();
      };
    },
    workspaceHost: () => workspace?.hostId,
    revision: () => navigation,
    expectSync(hostId: string, botId: string, agentId?: string) {
      syncing = { hostId, botId, agentId, expires: Date.now() + 5000 };
    },
    pendingSync(hostId: string, botId?: string, agentId?: string) {
      return syncing && syncing.hostId === hostId && syncing.botId === botId && syncing.agentId === agentId
        ? syncing : undefined;
    },
    finishSync(target: SyncTarget) {
      if (target !== syncing) return;
      syncing = undefined;
      publish();
    },
    quickReceipt(hostId: string, botId: string) {
      return receipts.get(draftKey(hostId, botId));
    },
    setQuickReceipt(receipt: QuickReceipt, state: "busy" | "uncertain" | "clear") {
      const key = draftKey(receipt.hostId, receipt.botId);
      const previous = receipts.get(key);
      if ((previous && previous !== receipt) || (!previous && state !== "busy")) return false;
      receipt.busy = state === "busy";
      if (state === "clear") receipts.delete(key);
      else receipts.set(key, receipt);
      publish();
      return true;
    },
    focusFrom(draft: TopicDraft, element: unknown) {
      return focusOrigin?.draftId === draft.id && focusOrigin.revision === navigation && focusOrigin.element === element &&
        (focusOrigin.route === undefined || focusOrigin.route === readDraftRoute());
    },
    consumeFocus(draft: TopicDraft) {
      if (focusOrigin?.draftId === draft.id) focusOrigin = undefined;
    },
    leave: advance,
    openScreen(input: Parameters<PluginClientContext["openScreen"]>[0], returnFocusTo?: unknown) {
      advance();
      const route = readDraftRoute();
      const view = [...views.values()].at(-1);
      const draftId = view?.draftId;
      focusOrigin = returnFocusTo && route && draftId && isDraftRoute(route, draftId)
        ? { draftId, revision: navigation, element: returnFocusTo, route }
        : undefined;
      if (focusOrigin) view?.saveSelection?.(false);
      openScreen(input);
    },
    getDraft(hostId: string, botId: string, id: string) {
      const draft = drafts.get(id);
      return draft?.hostId === hostId && draft.botId === botId ? draft : undefined;
    },
    hostDrafts,
    recoveries: (hostId: string) => hostDrafts(hostId).filter(isRecoverable),
    mount(draft: TopicDraft, view: symbol, saveSelection?: (release: boolean) => void) {
      [...views.values()].at(-1)?.saveSelection?.(true);
      views.set(view, { draftId: draft.id, saveSelection });
      pendingSends.get(draft)?.(view);
      publish();
      return () => {
        if ([...views.keys()].at(-1) === view) saveSelection?.(true);
        views.delete(view);
        queueMicrotask(() => {
          if (drafts.has(draft.id) && ![...views.values()].some(view => view.draftId === draft.id) && !isRecoverable(draft)) {
            discard(draft);
          } else publish();
        });
      };
    },
    owns(draft: TopicDraft, view: symbol) {
      return drafts.get(draft.id) === draft && [...views.keys()].at(-1) === view;
    },
    trackSubmission(draft: TopicDraft, view: symbol) {
      let owner: symbol | undefined = view;
      let revision = navigation;
      let route = trackDraftRoute();
      const resume = (mountedView?: symbol) => {
        const reopening = !mountedView;
        if (reopening || !route.current()) {
          route.dispose();
          route = trackDraftRoute(readDraftRoute, subscribeDraftRoute, reopening ? draft.id : undefined);
          revision = navigation;
        }
        const top = [...views.entries()].at(-1);
        owner = mountedView ?? (top?.[1].draftId === draft.id ? top[0] : undefined);
      };
      if (draft.operation === "text") pendingSends.set(draft, resume);
      return {
        current() {
          const href = readDraftRoute();
          if (revision !== navigation || !route.current() || !isDraftRoute(href, draft.id)) return false;
          return drafts.get(draft.id) === draft && (owner ? [...views.keys()].at(-1) === owner : !!href);
        },
        dispose() {
          route.dispose();
          if (pendingSends.get(draft) === resume) pendingSends.delete(draft);
        },
      };
    },
    complete(draft: TopicDraft) {
      draft.fork = undefined;
      draft.text = "";
      draft.images = draft.imageError = undefined;
      discard(draft);
    },
    open(agentId: string, hostId: string, botId: string) {
      advance();
      openScreen({ screenId: BOTS_SCREEN_ID, params: { hostId, botId, chatId: agentId } });
    },
    hasReply(hostId: string, botId: string, agentId: string) {
      const reply = replies.get(JSON.stringify([hostId, botId, agentId]));
      return !!reply && !!(reply.text || hasImages(reply) || reply.busy || reply.uncertain);
    },
    reply(hostId: string, botId: string, agentId: string) {
      const key = JSON.stringify([hostId, botId, agentId]);
      let reply = replies.get(key);
      if (!reply) {
        reply = createReply(() => { if (replies.get(key) === reply) replies.delete(key); });
        replies.set(key, reply);
      }
      return reply;
    },
  };
}
export type BotLauncher = ReturnType<typeof createBotLauncher>;

export async function launchBot(input: {
  id: string;
  hostId: string;
  botHostId: string | null;
  ensure(input: { id: string }): Promise<{ agentId: string } | null>;
  draftTopic?(): void;
  current(): boolean;
  message?: {
    text: string;
    send(agentId: string, text: string): Promise<void>;
    draft(): string;
    clear(): void;
  };
  open: BotLauncher["open"];
}) {
  const { message, hostId } = input;
  if (!hostId || hostId !== input.botHostId || !input.current()) return;
  if (message && !message.text.trim()) return;
  const target = await input.ensure({ id: input.id });
  if (!input.current()) return;
  if (!target) {
    if (!message || message.draft() === message.text) input.draftTopic?.();
    return;
  }
  const { agentId } = target;
  if (message) {
    if (message.draft() !== message.text) throw new Error("草稿已修改，请重新确认发送。");
    await message.send(agentId, message.text);
    if (!input.current() || message.draft() !== message.text) return;
    message.clear();
  }
  input.open(agentId, hostId, input.id);
}

export function resolveTopicComposer(composers: PluginClientContext["composers"], agentId: string, botId: string) {
  return composers({ agentId }).find(composer =>
    composer.context === "agent" && composer.agent.metadata[BOT_ID_METADATA_KEY] === botId,
  );
}

export async function waitForTopicComposer(
  { agentId, botId, composers, verifyAgent, current }: {
    agentId: string;
    botId: string;
    composers: PluginClientContext["composers"];
    verifyAgent(): Promise<boolean>;
    current(): boolean;
  },
  waitForUpdate = () => new Promise<void>(resolve => setTimeout(resolve, 100)),
) {
  let verified = false;
  for (let attempt = 0; attempt <= 50 && current(); attempt++) {
    if (!verified && attempt % 5 === 0) verified = await verifyAgent();
    if (!current()) return;
    if (verified) {
      const composer = resolveTopicComposer(composers, agentId, botId);
      if (composer) return composer;
    }
    if (attempt < 50) await waitForUpdate();
  }
}

export function isDraftSendShortcut(key: {
  key: string; shiftKey?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number; repeat?: boolean;
}, desktop = false) {
  return !key.repeat && !key.altKey && !!resolveEnterKey(key, {
    submitOnEnter: desktop || Boolean(key.ctrlKey || key.metaKey), running: false, canQueue: true,
  });
}

export async function focusTopicComposer(
  text: string,
  composer: Pick<ReturnType<PluginClientContext["composers"]>[number], "prompt" | "setPrompt" | "focus">,
  resolveCurrent: () => typeof composer | undefined = () => composer,
  confirm?: () => Promise<boolean>,
  waitForUpdate = () => new Promise<void>(resolve => setTimeout(resolve, 100)),
) {
  const assertAvailable = (prompt: string) => {
    if (text.trim() && prompt && prompt !== text) {
      throw new Error("原生输入框已有文字。请打开会话保留原文，并按需复制草稿。");
    }
  };
  assertAvailable(composer.prompt);
  try {
    await composer.focus();
  } catch (error) {
    if (!text.trim()) throw error;
    let replacement: typeof composer | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = resolveCurrent();
      if (current && current !== composer) {
        assertAvailable(current.prompt);
        replacement = current;
        break;
      }
      await waitForUpdate();
    }
    if (!replacement) throw error;
    await replacement.focus();
  }
  if (!text.trim()) {
    if (!resolveCurrent()) throw new Error("原生输入框已离开，请重新打开会话。");
    return;
  }

  let writtenTo: typeof composer | undefined;
  let restored = false;
  let observed = false;
  let positionCursor = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = resolveCurrent();
    if (current) {
      assertAvailable(current.prompt);
      if (!current.prompt && (!writtenTo || (current !== writtenTo && !restored))) {
        if (writtenTo) restored = true;
        writtenTo = current;
        observed = false;
        current.setPrompt(text);
        positionCursor = true;
      }
      const updated = resolveCurrent();
      if (positionCursor && updated?.prompt === text) {
        positionCursor = false;
        await updated.focus({ selection: { start: text.length, end: text.length } });
      }
      if (confirm) {
        if (await confirm()) return;
        break;
      }
      if (resolveCurrent()?.prompt === text) {
        if (observed) return;
        observed = true;
      } else observed = false;
    } else observed = false;
    await waitForUpdate();
  }
  throw new Error("尚未确认原生输入框收到草稿，原文仍保留。");
}
