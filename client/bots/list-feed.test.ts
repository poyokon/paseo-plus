import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { PluginClientContext } from "@getpaseo/plugin/client";

const loader = registerLocalTs();
after(() => loader.deregister());
const { createBotListFeed } = await import("./list-feed");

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
