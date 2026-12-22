import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as flush, setTimeout as wait } from "node:timers/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { ChatState } from "./chat-stream";
import type { BotHandle } from "./store";

const loader = registerLocalTs();
after(() => loader.deregister());
const { observeChat } = await import("./chat-stream");
const { BOT_ID_METADATA_KEY, botRecordSchema } = await import("../../shared/bots");
const { newBotDraft } = await import("./model");
const now = new Date().toISOString();
const bot = botRecordSchema.parse({ ...newBotDraft(), name: "Bot", id: "bot", runtime: { provider: "codex", model: "fast" },
  threads: [{ agentId: "a", workspaceId: "ws", createdAt: now }], createdAt: now, updatedAt: now });

function page(seq: number, text: string) {
  const cursor = { epoch: "same", seq };
  return { agentId: "a", epoch: cursor.epoch, startCursor: cursor, endCursor: cursor, hasOlder: seq > 1,
    entries: [{ seqStart: seq, seqEnd: seq, item: { type: "assistant_message", text } }] };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(restore?: Promise<void>) {
  const agent = { id: "a", workspaceId: "ws", metadata: { [BOT_ID_METADATA_KEY]: bot.id }, status: "running" };
  const ready = pending<void>();
  let timeline!: (value: { event: { type: string; error?: string } }) => void;
  let update!: (event: { kind: string; agentId: string }) => void;
  const calls: string[] = [];
  const stops: string[] = [];
  const queues: ((state: { held: boolean; items: { text: string }[] }) => void)[] = [];
  let released = 0;
  const pages: unknown[] = [];
  const states: ChatState[] = [];
  const handle = {
    current: () => agent,
    refresh: async () => ({ agent }),
    subscribe(listener: typeof update) { update = listener; return () => stops.push("agent"); },
    queue: {
      subscribe(listener: typeof queues[number]) {
        queues.push(listener);
        return () => { released++; };
      },
    },
    timeline: {
      subscribe(listener: typeof timeline) {
        timeline = listener;
        return Object.assign(() => stops.push("timeline"), { ready: ready.promise });
      },
      async refetch({ direction }: { direction: string }) { calls.push(direction); return pages.shift(); },
    },
  } as unknown as BotHandle;
  let grants = 0;
  const reader = observeChat(handle, async () => {
    if (++grants > 1) await restore;
    return { agentId: "a", workspaceId: "ws", status: "ready" };
  },
    "host", bot, "a", value => states.push(value));
  return { calls, stops, pages, reader, states, ready, queues, released: () => released, state: () => states.at(-1)!,
    event: (type: string) => timeline({ event: { type, error: "offline" } }), remove: () => update({ kind: "remove", agentId: "a" }) };
}

test("timeline waits for ready, merges streaming replacements, pages back and repairs gaps, restore and same-epoch rewind", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  await flush();
  assert.deepEqual(h.calls, []);
  h.pages.push(page(2, "part"));
  h.ready.resolve();
  await flush();
  assert.equal(h.state().messages[0].pending, true);
  h.pages.push(page(1, "older"));
  h.state().onLoadOlder!();
  await flush();
  h.pages.push({ ...page(2, "complete"), endCursor: { epoch: "same", seq: 3 } });
  h.event("timeline");
  h.event("timeline");
  await wait(130);
  assert.deepEqual(h.state().messages.map(m => m.text), ["older", "complete"]);
  h.pages.push({ ...page(4, "gap"), gap: true }, page(5, "recovered"));
  h.event("timeline");
  await wait(130);
  assert.deepEqual(h.calls, ["tail", "before", "after", "after", "tail"]);
  for (const type of ["rewind", "replacement", "subscription_restored"]) {
    h.pages.push(page(1, type));
    h.event(type);
    await flush();
    assert.deepEqual(h.state().messages.map(m => m.text), [type]);
  }
  h.event("error");
  assert.equal(h.reader.canSend(), false);
  assert.equal(h.state().error, "offline");
  assert.deepEqual(h.stops.sort(), ["agent", "timeline"]);
});

test("remove overrides cached current, cancels queued updates and ignores late reads after A → B → A", async () => {
  const first = fixture();
  const late = pending<unknown>();
  first.pages.push(late.promise);
  first.ready.resolve();
  await flush();
  first.event("timeline");
  first.remove();
  first.reader.dispose();
  const next = fixture();
  next.pages.push(page(1, "new"));
  next.ready.resolve();
  await flush();
  late.resolve(page(2, "stale"));
  await wait(130);
  assert.deepEqual(first.calls, ["tail"]);
  assert.deepEqual(first.stops.sort(), ["agent", "timeline"]);
  assert.equal(first.reader.canSend(), false);
  assert.match(first.state().error!, /移除/);
  assert.equal(next.reader.canSend(), true);
  assert.deepEqual(next.state().messages.map(m => m.text), ["new"]);
  next.reader.dispose();
});

test("a scheduled stream event cannot read before restored access or survive a same-epoch reset", async t => {
  const gate = pending<void>();
  const h = fixture(gate.promise);
  t.after(h.reader.dispose);
  h.pages.push(page(1, "before"), page(1, "restored"), page(1, "rewound"), page(1, "replaced"));
  h.ready.resolve();
  await flush();
  h.event("timeline");
  h.event("subscription_restored");
  await wait(130);
  assert.equal(h.reader.canSend(), false);
  assert.deepEqual(h.calls, ["tail"]);
  gate.resolve();
  await flush();
  assert.equal(h.state().messages[0].text, "restored");
  for (const event of ["rewind", "replacement"]) {
    h.event("timeline");
    h.event(event);
    await wait(130);
  }
  assert.deepEqual(h.calls, ["tail", "tail", "tail", "tail"]);
  assert.equal(h.state().messages[0].text, "replaced");
});

test("queue visibility is scoped to the authorized reader and old listeners release before reconnect", async () => {
  const gate = pending<void>();
  const h = fixture(gate.promise);
  const messages = { held: false, items: [{ text: "queued" }, { text: "later" }] };
  h.pages.push(page(1, "running"), page(2, "resumed"));
  h.ready.resolve();
  await flush();
  h.queues[0](messages);
  assert.deepEqual(h.state().queue, { held: false, count: 2, first: "queued" });
  h.event("subscription_restored");
  h.queues[0](messages);
  assert.equal(h.state().queue, undefined);
  assert.equal(h.released(), 1);
  assert.equal(h.queues.length, 1);
  gate.resolve();
  await flush();
  h.queues[1]({ ...messages, held: true });
  assert.equal(h.state().queue?.held, true);
  h.queues[1]({ held: false, items: [] });
  assert.equal(h.state().queue, undefined);
  h.reader.dispose();
  h.queues[1](messages);
  assert.equal(h.state().queue, undefined);
  assert.equal(h.released(), 2);
});
