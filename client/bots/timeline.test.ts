import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { BotHandle, TimelineEvent, TimelinePage } from "./timeline";

const loader = registerLocalTs();
after(() => loader.deregister());
const {
  applyTimelineEvent, applyTimelinePage, contextUsage, displayRows, emptyTimeline,
  filterChatRows, hasUnread, latestActivity, messageSegments,
} = await import("./timeline");

const timestamp = "2026-01-01T00:00:00.000Z";
const item = (text: string) => ({ type: "assistant_message" as const, text, messageId: "m" });
function page(epoch: string, ...seqs: number[]): TimelinePage {
  const cursor = (seq: number | undefined) => seq === undefined ? null : { epoch, seq };
  return {
    epoch, startCursor: cursor(seqs[0]), endCursor: cursor(seqs.at(-1)), hasOlder: (seqs[0] ?? 0) > 1,
    reset: false, staleCursor: false, gap: false,
    entries: seqs.map((seq) => ({
      seqStart: seq, seqEnd: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
      collapsed: [], provider: "codex", timestamp, turnId: "turn", item: item(String(seq)),
    })),
  };
}
function delta(epoch: string, seq: number, text: string): TimelineEvent {
  return { agentId: "bot", epoch, seq, timestamp,
    event: { type: "timeline", provider: "codex", item: item(text), turnId: "turn" } };
}
const sequences = (state: typeof emptyTimeline) => state.rows.map(({ seqStart }) => seqStart);

test("initial tail merges live events and older pages without duplicate deltas", () => {
  let state = applyTimelineEvent(emptyTimeline, delta("A", 3, "3"));
  state = applyTimelinePage(state, page("A", 2, 3), "tail", 0);
  assert.deepEqual(sequences(state), [2, 3]);
  assert.equal(state.hasOlder, true);
  state = applyTimelineEvent(state, delta("A", 4, "4"));
  state = applyTimelineEvent(state, delta("A", 4, "duplicate"));
  state = applyTimelinePage(state, page("A", 1), "before", state.generation);
  assert.deepEqual(sequences(state), [1, 2, 3, 4]);
  assert.equal(state.hasOlder, false);
  assert.equal(state.end?.seq, 3);
  assert.deepEqual(displayRows(state.rows).map(({ item }) => item), [item("1234")]);
});

test("subscription restore requests missing events after the verified cursor", () => {
  let state = applyTimelinePage(emptyTimeline, page("A", 1), "tail", 0);
  state = applyTimelineEvent(state, { agentId: "bot", subscriptionId: "restored", event: { type: "subscription_restored" } });
  assert.equal(state.needsRefetch, true);
  assert.equal(state.end?.seq, 1);
  const generation = state.generation;
  state = applyTimelineEvent(state, delta("A", 4, "4"));
  state = applyTimelinePage(state, page("A", 2, 3, 4), "after", generation);
  assert.deepEqual(sequences(state), [1, 2, 3, 4]);
  assert.equal(state.needsRefetch, false);
  assert.equal(state.end?.seq, 4);
  const gap = applyTimelinePage(state, { ...page("A"), gap: true }, "after", state.generation);
  assert.equal(gap.needsRefetch, true);
  assert.equal(gap.end, null);
});

test("replacement invalidates old epochs, in-flight pages, and cursors", () => {
  const initial = applyTimelinePage(emptyTimeline, page("A", 9), "tail", 0);
  let state = applyTimelineEvent(initial, { agentId: "bot", event: { type: "replacement", epoch: "B" } });
  assert.equal(state.epoch, "B");
  assert.equal(state.start, null);
  assert.equal(state.needsRefetch, true);
  assert.equal(applyTimelinePage(state, page("A", 8), "before", 0), state);
  assert.equal(applyTimelineEvent(state, delta("A", 10, "stale")), state);
  state = applyTimelinePage(state, page("B", 1), "tail", state.generation);
  assert.deepEqual(sequences(state), [1]);
});

test("rewind removes the half-open retired interval and rejects late data", () => {
  let state = applyTimelinePage(emptyTimeline, page("A", 1, 2, 3, 4, 6), "tail", 0);
  state = applyTimelineEvent(state, { agentId: "bot", event: { type: "rewind", epoch: "A", retireFromSeq: 3, seq: 6 } });
  assert.deepEqual(sequences(state), [1, 2, 6]);
  assert.equal(applyTimelineEvent(state, delta("A", 5, "retired")), state);
  state = applyTimelinePage(state, page("A", 3, 4, 6, 7), "after", state.generation);
  assert.deepEqual(sequences(state), [1, 2, 6, 7]);
  state = applyTimelinePage(state, { ...page("A", 8), retirements: [{ retireFromSeq: 7, seq: 8 }] },
    "after", state.generation);
  assert.deepEqual(sequences(state), [1, 2, 6, 8]);
});

test("unread and context threshold use exact times and token ratios", () => {
  const newer = "2026-01-01T00:00:00.001Z";
  assert.equal(latestActivity(timestamp, newer, null), newer);
  assert.equal(hasUnread(timestamp, newer), true);
  assert.equal(hasUnread(newer, newer), false);
  assert.equal(hasUnread(null, newer), true);
  assert.equal(hasUnread(null, null), false);
  assert.deepEqual(contextUsage({ contextWindowUsedTokens: 85, contextWindowMaxTokens: 100 }),
    { ratio: 0.85, percent: 85, nearLimit: true });
  assert.equal(contextUsage({ contextWindowUsedTokens: 849, contextWindowMaxTokens: 1000 })?.nearLimit, false);
  assert.equal(contextUsage({ contextWindowUsedTokens: 70, contextWindowMaxTokens: 100 }, 0.7)?.nearLimit, true);
  assert.equal(contextUsage({ contextWindowUsedTokens: 1, contextWindowMaxTokens: 0 }), null);
});

test("assistant text segments preserve the order of cards and shell blocks", () => {
  const message = [
    "Intro", "```factory", '{"runId":"run-42"}', "```",
    "```choices", '{"options":[{"label":"Next"}]}', "```",
    "```reply", '{"summary":"Done"}', "```",
    "```bash", "echo hello", "```", "Outro",
  ].join("\n");
  const segments = messageSegments(item(message), false);
  assert.deepEqual(segments.map(({ kind }) => kind), ["text", "factory", "choices", "reply", "shell", "text"]);
  assert.deepEqual(segments[1], { kind: "factory", runId: "run-42" });
  assert.deepEqual(messageSegments({ type: "user_message", text: message }, false), [{ kind: "text", text: message }]);
  assert.deepEqual(messageSegments(item("```reply\n{\"summary\":\"Partial\"}"), true).map((part) => part.kind === "reply" && part.complete),
    [false]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function testThread(refetch: BotHandle["timeline"]["refetch"]) {
  const attempts: { ready(): void; reject(): void; fail(message: string): void }[] = [];
  const handle = {
    subscribe: () => () => {},
    queue: { subscribe: () => () => {} },
    timeline: {
      refetch,
      subscribe(notify: (event: TimelineEvent) => void) {
        const ready = deferred<void>();
        const fail = (error: string) => notify({ agentId: "bot", event: { type: "error", error } });
        void ready.promise.catch(() => fail("连接失败"));
        attempts.push({ ready: ready.resolve, reject: () => ready.reject(new Error("连接失败")), fail });
        return Object.assign(() => {}, { ready: ready.promise, release: async () => {}, subscriptionId: null });
      },
    },
  };
  return { handle, attempts };
}

function fullPage(...seqs: number[]): Awaited<ReturnType<BotHandle["timeline"]["refetch"]>> {
  return {
    ...page("A", ...seqs), requestId: "req", agentId: "bot", agent: null,
    direction: "tail", projection: "canonical", window: { minSeq: 1, maxSeq: 8, nextSeq: 9 },
    hasNewer: false, error: null,
  };
}

test("initial subscription failure clears loading even when its error event precedes ready rejection", async (t) => {
  const { threadStore } = await import("./store");
  const { handle, attempts } = testThread(async () => fullPage(7, 8));
  const store = threadStore(handle);
  t.after(store.subscribe(() => {}));
  assert.equal(store.read().loading, true);

  attempts[0].reject();
  await setImmediate();
  assert.equal(store.read().loading, false);
  assert.equal(store.read().error, "连接失败");

  store.refresh();
  attempts[1].ready();
  await setImmediate();
  assert.equal(store.read().loading, false);
  assert.equal(store.read().error, null);
  assert.deepEqual(sequences(store.read().timeline), [7, 8]);
});

test("a subscription error invalidates in-flight tail and older history requests", async (t) => {
  const { threadStore } = await import("./store");
  for (const direction of ["tail", "before"]) {
    const pending = deferred<ReturnType<typeof fullPage>>();
    const { handle, attempts } = testThread((options) => direction === "tail" || options?.direction === "before"
      ? pending.promise : Promise.resolve(fullPage(7, 8)));
    const store = threadStore(handle);
    t.after(store.subscribe(() => {}));
    attempts[0].ready();
    await setImmediate();
    const older = direction === "before" ? store.older() : undefined;
    const rows = store.read().timeline.rows;
    assert.equal(store.read().loading, true);

    attempts[0].fail("连接中断");
    assert.equal(store.read().loading, false);
    pending.resolve(fullPage(6));
    await older;
    await setImmediate();
    assert.equal(store.read().error, "连接中断");
    assert.equal(store.read().timeline.rows, rows);
  }
});

test("filterChatRows hides tool_call entries and counts them when enabled", () => {
  const rows = [
    { seqStart: 1, seqEnd: 1, timestamp, turnId: "t1", item: { type: "user_message" as const, text: "hi" } },
    { seqStart: 2, seqEnd: 2, timestamp, turnId: "t1", item: { type: "tool_call" as const, name: "bash", status: "completed" as const, detail: { type: "shell" as const, command: "ls" } } },
    { seqStart: 3, seqEnd: 3, timestamp, turnId: "t1", item: { type: "assistant_message" as const, text: "done", messageId: "m1" } },
    { seqStart: 4, seqEnd: 4, timestamp, turnId: "t1", item: { type: "error" as const, message: "boom" } },
  ];
  const shown = filterChatRows(rows as never, false);
  assert.equal(shown.rows.length, 4);
  assert.equal(shown.hiddenToolCount, 0);

  const hidden = filterChatRows(rows as never, true);
  assert.equal(hidden.rows.length, 3);
  assert.equal(hidden.hiddenToolCount, 1);
  assert.deepEqual(hidden.rows.map((entry) => entry.item.type), ["user_message", "assistant_message", "error"]);
});
