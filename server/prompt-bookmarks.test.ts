import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const sourceDir = new URL("../", import.meta.url).href;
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

const [dataDirModule, bookmarksModule] = await Promise.all([
  import("./data-dir"),
  import("./prompt-bookmarks"),
]).finally(() => loader.deregister());

const { formatDisplayPath, pluginDataDir } = dataDirModule;
const { promptBookmarksPath, readBookmarks, subscribeBookmarks, writeBookmarks } = bookmarksModule;

async function withTempDataDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bookmarks-test-"));
  const prev = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test("readBookmarks returns empty snapshot when file does not exist", async () => {
  await withTempDataDir(async (dir) => {
    const snap = await readBookmarks();
    assert.deepEqual(snap.bookmarks, []);
    assert.equal(snap.revision, "empty");
    assert.equal(snap.path, join(dir, "prompt-bookmarks.json"));
  });
});

test("writeBookmarks persists atomically with 0600 mode, notifies subscribers, and preserves canonical revision", async () => {
  await withTempDataDir(async () => {
    const s0 = await readBookmarks();
    const events: string[] = [];
    const stop = subscribeBookmarks((snap) => events.push(snap.revision));

    try {
      const s1 = await writeBookmarks({
        bookmarks: [{ id: "b1", title: "测试提示词", text: "第一行\n第二行" }],
        revision: s0.revision,
      });
      assert.equal(s1.bookmarks.length, 1);
      assert.notEqual(s1.revision, "empty");
      assert.deepEqual(events, [s1.revision]);

      const filePath = promptBookmarksPath();
      const st = await stat(filePath);
      assert.equal(st.mode & 0o777, 0o600);

      const disk = JSON.parse(await readFile(filePath, "utf8"));
      assert.equal(disk.version, 1);
      assert.deepEqual(Object.keys(disk.bookmarks[0]), ["id", "title", "text"]);

      const reread = await readBookmarks();
      assert.equal(reread.revision, s1.revision);
      assert.deepEqual(reread.bookmarks, s1.bookmarks);
    } finally {
      stop();
    }
  });
});

test("writeBookmarks rejects stale revision without modifying file", async () => {
  await withTempDataDir(async () => {
    const s0 = await readBookmarks();
    const s1 = await writeBookmarks({
      bookmarks: [{ id: "b1", title: "条目 1", text: "内容 1" }],
      revision: s0.revision,
    });

    await assert.rejects(
      () => writeBookmarks({ bookmarks: [], revision: "empty" }),
      /其他客户端更新/,
    );

    const reread = await readBookmarks();
    assert.equal(reread.bookmarks.length, 1);
    assert.equal(reread.revision, s1.revision);
  });
});

test("readBookmarks rejects corrupt JSON without overwriting original file", async () => {
  await withTempDataDir(async () => {
    const filePath = promptBookmarksPath();
    await writeFile(filePath, "{broken-json", "utf8");
    await assert.rejects(() => readBookmarks(), /不是有效 JSON/);
    assert.equal(await readFile(filePath, "utf8"), "{broken-json");
  });
});

test("formatDisplayPath renders home-relative paths with ~", () => {
  const home = homedir();
  assert.equal(formatDisplayPath(home), "~");
  assert.equal(
    formatDisplayPath(join(home, ".paseo-plus", "prompt-bookmarks.json")),
    "~/.paseo-plus/prompt-bookmarks.json",
  );
  assert.equal(formatDisplayPath("/tmp/other/file.json"), "/tmp/other/file.json");
});

test("pluginDataDir defaults to .paseo-plus and honors PASEO_PLUS_DATA_DIR", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-plus-home-"));
  const prevPlus = process.env.PASEO_PLUS_DATA_DIR;
  delete process.env.PASEO_PLUS_DATA_DIR;
  try {
    const primary = join(fakeHome, ".paseo-plus");
    assert.equal(pluginDataDir(fakeHome), primary);

    process.env.PASEO_PLUS_DATA_DIR = "   ";
    assert.equal(pluginDataDir(fakeHome), primary);

    process.env.PASEO_PLUS_DATA_DIR = "/tmp/plus-override";
    assert.equal(pluginDataDir(fakeHome), "/tmp/plus-override");
  } finally {
    if (prevPlus === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = prevPlus;
    await rm(fakeHome, { recursive: true, force: true });
  }
});
