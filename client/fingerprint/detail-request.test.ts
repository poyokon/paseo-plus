import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const { createDetailRequests } = await import("./detail-request");
loader.deregister();

type Detail = { agentId: string; version: number };

function deferred() {
  let resolve!: (value: Detail) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Detail>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("old successes, failures and finalizers cannot replace a newer request", async () => {
  const requests = createDetailRequests();
  const events: string[] = [];
  const handlers = {
    success: (value: Detail | null) => events.push(String(value?.version)),
    failure: (message: string) => events.push(message),
    finish: () => events.push("finished"),
  };
  const first = deferred();
  const second = deferred();
  const latest = deferred();
  const one = requests.load("a", () => first.promise, handlers);
  const two = requests.load("b", () => second.promise, handlers);
  const three = requests.load("a", () => latest.promise, handlers);
  second.reject(new Error("stale"));
  await two;
  assert.deepEqual(events, []);
  latest.resolve({ agentId: "a", version: 3 });
  await three;
  first.resolve({ agentId: "a", version: 1 });
  await one;
  assert.deepEqual(events, ["3", "finished"]);
});

test("reject wrong session, distinguish empty details and ignore canceled loads", async () => {
  const requests = createDetailRequests();
  const events: string[] = [];
  const handlers = {
    success: (value: Detail | null) => events.push(value ? "data" : "empty"),
    failure: (message: string) => events.push(message),
    finish: () => events.push("finished"),
  };
  await requests.load("a", async () => ({ agentId: "b", version: 1 }), handlers);
  await requests.load<Detail>("a", async () => null, handlers);
  const canceled = requests.load("a", async () => ({ agentId: "a", version: 2 }), handlers);
  requests.cancel();
  await canceled;
  assert.deepEqual(events, ["会话记录与请求不匹配", "finished", "empty", "finished"]);
});
