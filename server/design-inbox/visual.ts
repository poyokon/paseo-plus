import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DesignAI } from "./completion";
import { safeVisualLine, see, visionTarget } from "./vision";
import { preferences, type Preference, favorites, type Bookmark, type LessonId, changeVisual, projectRule, type Change, extractVisual, observation, type Observation, readImage, submitMaterial, visualList, material } from "../../shared/design-visual";
import { pluginDataFile } from "../data-dir";
import { decodeScreenshot } from "./png";

export function transaction<T>(work: (db: DatabaseSync) => T) {
  const file = pluginDataFile("design-visual.sqlite");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=2000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS materials(id TEXT PRIMARY KEY, created TEXT, note TEXT, width INTEGER, height INTEGER, png BLOB);
      CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY, model TEXT, content TEXT);
      CREATE TABLE IF NOT EXISTS ignored(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY, payload TEXT);`);
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}

const columns = "id, created, note, width, height";
export function saveMaterial(image: unknown, description: string) {
  const { png, width, height } = decodeScreenshot(image);
  const note = description.trim();
  const id = createHash("sha256").update(png).update(note).digest("hex");
  return transaction(db => {
    db.prepare("INSERT OR IGNORE INTO materials VALUES(?,?,?,?,?,?)").run(id, new Date().toISOString(), note, width, height, png);
    return material.parse(db.prepare("SELECT " + columns + " FROM materials WHERE id=?").get(id));
  });
}

export function imageFor(id: string) {
  return transaction(db => {
    const row = db.prepare("SELECT png FROM materials WHERE id=?").get(id);
    if (!row) throw new Error("素材不存在");
    return { mimeType: "image/png" as const, data: Buffer.from(row.png as Uint8Array).toString("base64") };
  });
}

export function materials() {
  return transaction(db => db.prepare(`SELECT m.id, created, note, width, height, model, content, r.payload, i.id ignored FROM materials m
    LEFT JOIN observations o ON m.id=o.id LEFT JOIN rules r ON m.id=r.id LEFT JOIN ignored i ON m.id=i.id ORDER BY created DESC`).all().map(({ content, model, ignored, payload, ...row }) => ({
      ...material.parse(row), ignored: !!ignored, rule: payload ? projectRule.parse(JSON.parse(String(payload))) : undefined, ...(content ? { observation: observation.parse(JSON.parse(String(content))), model: String(model) } : {}),
    })));
}

export function visualExtractor(ai: DesignAI) {
  const pending = new Map<string, Promise<Observation>>();
  return async ({ id, consentTarget }: { id: string; consentTarget: string }) => {
    const settings = await ai.readNextPromptSettings();
    if (!consentTarget || visionTarget(settings) !== consentTarget) throw new Error("视觉模型不可用或已变更，请刷新确认");
    const item = materials().find(m => m.id === id);
    if (!item) throw new Error("素材不存在");
    if (item.observation) return item.observation;
    const active = pending.get(id);
    if (active) return active;
    if (pending.size >= 2) throw new Error("正在提炼其他素材，请稍后重试");
    const job = see(settings, imageFor(id).data, item.note, AbortSignal.timeout(24000)).then(value => transaction(db => {
      db.prepare("INSERT OR IGNORE INTO observations VALUES(?,?,?)").run(id, consentTarget, JSON.stringify(value));
      return observation.parse(JSON.parse(String(db.prepare("SELECT content FROM observations WHERE id=?").get(id)!.content)));
    })).finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  };
}

export function readProjectRules() {
  return transaction(db => db.prepare("SELECT payload FROM rules").all().map(row => projectRule.parse(JSON.parse(String(row.payload)))));
}

export function changeRule(input: Change) {
  return transaction(db => {
    const { id, action } = input;
    const source = db.prepare("SELECT content FROM observations WHERE id=?").get(id);
    if (!source || !observation.safeParse(JSON.parse(String(source.content))).success) throw new Error("缺少视觉依据");
    const row = db.prepare("SELECT payload FROM rules WHERE id=?").get(id);
    const existing = row && projectRule.parse(JSON.parse(String(row.payload)));
    if (action === "pause" || action === "resume") {
      if (!existing) throw new Error("规则不存在");
      if (action === "resume" && existing.paused) {
        const others = db.prepare("SELECT payload FROM rules WHERE id<>?").all(id).map(r => projectRule.parse(JSON.parse(String(r.payload))));
        if (others.some(r => !r.paused && r.projectId === existing.projectId && r.component === existing.component && r.platform === existing.platform)) {
          throw new Error("此范围已有启用规则，请先暂停冲突规则");
        }
      }
      db.prepare("UPDATE rules SET payload=? WHERE id=?").run(JSON.stringify({ ...existing, paused: action === "pause" }), id);
    } else if (input.action === "confirm") {
      const { projectId, platform, component, draft } = input;
      if (existing) {
        if (existing.projectId !== projectId || existing.component !== component || existing.platform !== platform ||
          JSON.stringify(existing.draft) !== JSON.stringify(draft)) throw new Error("素材已采纳，请刷新");
        return true;
      }
      if (db.prepare("SELECT id FROM ignored WHERE id=?").get(id)) throw new Error("请先恢复已忽略的候选");
      if (!Object.values(draft).every(safeVisualLine) || !/检查|核对|验证|确认|比较|测量|确保|观察/.test(draft.check)) {
        throw new Error("请提供无敏感信息的静态视觉规则和明确检查项");
      }
      const rules = db.prepare("SELECT payload FROM rules").all().map(r => projectRule.parse(JSON.parse(String(r.payload))));
      if (rules.some(r => !r.paused && r.projectId === projectId && r.platform === platform && r.component === component)) {
        throw new Error("此范围已有启用规则，请核对并手动暂停冲突规则后再确认");
      }
      const rule = projectRule.parse({ id, projectId, component, platform, draft, version: 1, adopted: new Date().toISOString(), paused: false });
      db.prepare("INSERT INTO rules VALUES(?,?)").run(id, JSON.stringify(rule));
    } else {
      if (existing) throw new Error("已采纳规则只能暂停");
      db.prepare(action === "ignore" ? "INSERT OR IGNORE INTO ignored VALUES(?)" : "DELETE FROM ignored WHERE id=?").run(id);
    }
    return true;
  });
}

export function bookmarks(change?: Bookmark) {
  return transaction(db => {
    db.exec("CREATE TABLE IF NOT EXISTS bookmarks(lesson TEXT PRIMARY KEY)");
    if (change) db.prepare(change.saved ? "INSERT OR IGNORE INTO bookmarks VALUES(?)" :
      "DELETE FROM bookmarks WHERE lesson=?").run(change.lesson);
    return db.prepare("SELECT lesson FROM bookmarks ORDER BY rowid DESC").all().map(row => row.lesson as LessonId);
  });
}

export function readPreferences(change?: Preference): Preference[] {
  return transaction(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS preferences(
      scope TEXT PRIMARY KEY, density TEXT NOT NULL, paused INTEGER NOT NULL, revision INTEGER NOT NULL)`);
    if (change) {
      const scope = change.projectId ?? "";
      const current = db.prepare("SELECT * FROM preferences WHERE scope=?").get(scope);
      if ((current?.revision ?? 0) !== change.revision || (change.paused && current?.density !== change.density)) {
        throw new Error("偏好已变化，请重新读取后确认");
      }
      db.prepare("INSERT OR REPLACE INTO preferences VALUES(?,?,?,?)")
        .run(scope, change.density, Number(change.paused), change.revision + 1);
    }
    return db.prepare("SELECT * FROM preferences ORDER BY scope").all().map(row => ({
      projectId: row.scope ? String(row.scope) : null, density: row.density as Preference["density"],
      paused: Boolean(row.paused), revision: Number(row.revision),
    }));
  });
}

export function registerVisual(server: PluginServerContext, ai: DesignAI) {
  server.handle(preferences, async ({ change }, { paseo }) => {
    if (change?.projectId && !(await paseo.projects.list()).projects.some(p => p.projectId === change.projectId)) {
      throw new Error("项目不可用，请重新选择");
    }
    return readPreferences(change);
  });
  server.handle(favorites, ({ change }) => bookmarks(change));
  server.handle(submitMaterial, ({ image, note }) => saveMaterial(image, note));
  server.handle(readImage, ({ id }) => imageFor(id));
  server.handle(extractVisual, visualExtractor(ai));
  server.handle(changeVisual, async (input, { paseo }) => {
    if (input.action === "confirm" && !(await paseo.projects.list()).projects.some(p => p.projectId === input.projectId)) {
      throw new Error("目标项目不可用，请刷新");
    }
    if (input.action === "resume") {
      const rule = readProjectRules().find(r => r.id === input.id);
      if (!rule || !(await paseo.projects.list()).projects.some(p => p.projectId === rule.projectId)) throw new Error("目标项目不可用，请刷新");
    }
    return changeRule(input);
  });
  server.handle(visualList, async (_, { paseo }) => ({
    projects: (await paseo.projects.list()).projects.map(p => ({ id: p.projectId, name: p.projectCustomName || p.projectDisplayName })),
    materials: materials(), target: visionTarget(await ai.readNextPromptSettings().catch(() => undefined)),
  }));
}
