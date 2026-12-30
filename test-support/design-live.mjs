import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerLocalTs } from "./local-ts.mjs";

registerLocalTs();
const { sidebar } = await import("./design-sidebar.ts");
const images = [sidebar(), sidebar(true)];
const png = image => Buffer.from(image.data, "base64");
const idOf = image => createHash("sha256").update(png(image)).digest("hex");

async function samples() {
  const dir = await mkdtemp(join(tmpdir(), "visual-lab-"));
  for (const [i, image] of images.entries()) {
    await writeFile(join(dir, (i + 1) + ".png"), png(image), { mode: 0o600 });
    console.log(i + 1, idOf(image));
  }
  console.log(dir);
}

async function vision(model) {
  const { DEFAULT_NEXT_PROMPT_SETTINGS } = await import("../shared/next-prompt.ts");
  const { visionTarget } = await import("../server/design-inbox/vision.ts");
  const { saveMaterial, visualExtractor, materials } = await import("../server/design-inbox/visual.ts");
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const readNextPromptSettings = async () => {
    const { values } = JSON.parse(await readFile(join(home, "plugin-settings/paseo-plus/next-prompt.json"), "utf8"));
    assert.ok(values.backend === "antigravity-cli" && values.model === model);
    return { ...DEFAULT_NEXT_PROMPT_SETTINGS, model };
  };
  const consentTarget = visionTarget(await readNextPromptSettings());
  assert.ok(consentTarget);
  const dir = await mkdtemp(join(tmpdir(), "visual-lab-"));
  process.env.PASEO_PLUS_DATA_DIR = dir;
  try {
    const extract = visualExtractor({ readNextPromptSettings });
    for (const [i, image] of images.entries()) {
      const { id } = saveMaterial(image, "");
      assert.equal(id, idOf(image));
      const observation = await extract({ id, consentTarget });
      assert.deepEqual(await extract({ id, consentTarget }), observation);
      console.log({ id, consentTarget, ...observation });
      assert.ok((observation.region + observation.evidence).includes(i ? "右" : "左"));
    }
    assert.equal(materials().length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function report(dir, task) {
  const { FactoryRunSchema } = await import("../shared/factory.ts");
  const { projectRule, observation, visualQuality } = await import("../shared/design-visual.ts");
  const { qualityFor, coverageProblem } = await import("../server/factory/design.ts");
  const runs = JSON.parse(await readFile(join(dir, "factory-runs.json"), "utf8"));
  const run = FactoryRunSchema.parse(runs.find(r => r.id === task));
  assert.ok(run.projectName === "visual-lab" && run.worktreeIsolated && run.stopAt === "preview");
  const id = idOf(images[0]);
  const db = new DatabaseSync(join(dir, "design-visual.sqlite"), { readOnly: true });
  let rule;
  try {
    const row = db.prepare(`SELECT png, model, content, payload FROM materials
      JOIN observations USING(id) JOIN rules USING(id) WHERE id = ? AND note = ''`).get(id);
    assert.ok(row && Buffer.from(row.png).equals(png(images[0])));
    assert.ok(row.model.startsWith("Antigravity CLI (ACP) · "));
    observation.parse(JSON.parse(row.content));
    rule = projectRule.parse(JSON.parse(row.payload));
  } finally { db.close(); }
  assert.ok(rule.id === id && rule.projectId === run.projectId && rule.component === "侧栏" && rule.platform === "Web");
  const reportRows = () => visualQuality.output.parse(qualityFor([run], id))
    .filter(q => q.revision === run.requirementRevision && q.round === run.reworkRound && q.itemId === "M1");
  const [row] = reportRows();
  assert.ok(row && row.version === rule.version && row.check === rule.draft.check);
  const snapshot = run.design.find(s => s.revision === row.revision);
  assert.ok(snapshot.bindings.some(b => b.id === id && b.itemId === row.itemId && b.projectId === rule.projectId &&
    b.version === rule.version && b.advice === rule.draft.advice && b.condition === rule.draft.condition));
  console.log({ id, project: rule.projectId, ...row });
  if (row.state !== "已验证") {
    process.exitCode = 2;
    return;
  }
  const dispatch = slot => run.dispatches?.find(d => d.executionId === row[slot] && d.slot === slot &&
    d.requirementRevision === row.revision && d.reworkRound === row.round && !d.advisory &&
    snapshot.attempts.some(a => a.executionId === d.executionId && a.agentId === d.agentId && a.sent));
  const builder = dispatch("builder"), reviewer = dispatch("reviewer");
  assert.ok(builder && reviewer && builder.agentId !== reviewer.agentId && reviewer.agentId === row.reviewerId);
  assert.ok(run.review && row.file && row.observed);
  const files = run.diffStats.files.map(f => f.path);
  const attempt = snapshot.attempts.find(a => a.executionId === row.reviewer);
  const check = attempt.checks.find(c => c.id === id && c.itemId === row.itemId);
  assert.equal(coverageProblem(run.review, files, check), undefined);
  attempt.checks = attempt.checks.filter(c => c !== check);
  assert.equal(reportRows()[0].state, "待验证");
  console.log("核对派发记录与改动文件通过，内存副本移除回执后待验证。");
}

const [command, value, task] = process.argv.slice(2);
try {
  if (command === "samples") await samples();
  else if (command === "--consent-agy" && value) await vision(value);
  else if (command === "report" && value && task) await report(value, task);
  else {
    console.log(`node test-support/design-live.mjs samples
node test-support/design-live.mjs --consent-agy <当前 Next Prompt 模型 ID>   仅发送两张自制图
在有独立岗位的隔离 Paseo 创建 visual-lab Git 项目。粘贴 1.png、2.png，说明留空，分别确认提炼。
将首图候选编辑为 Web 侧栏顶部与条目间距均为 12px，预览后仅采纳到该项目。
在该实例新建前端任务，仅验收 M1「Web 侧栏顶部与条目间距一致」，停在 Preview。
回到原图刷新质量报告。在隔离宿主只读交叉检查该任务，退出码 2 表示尚未验证。
node test-support/design-live.mjs report <隔离插件数据目录> <任务 ID>`);
  }
} catch {
  console.error("核验未通过，请检查隔离环境、当前模型、来源、任务和独立证据。");
  process.exitCode = 1;
}
