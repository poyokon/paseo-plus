import { stopState } from "./handoff";
import { readFile } from "node:fs/promises";
import { FACTORY_STAGE_IDS, FactoryRunSchema, type FactoryRun } from "../../shared/factory";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { observePermission, permissionKey, recordPermission } from "./permission-events";
import { applyControlAction } from "./state-machine";
import { isAutomatic } from "./verdict";

function validCommandIds(run: FactoryRun) {
  const ids = run.history.flatMap(entry => entry.command ? [entry.command.id] : []);
  return ids.length === new Set(ids).size;
}

const storedRun = FactoryRunSchema.refine(run =>
  validCommandIds(run) &&
  run.stages.length === FACTORY_STAGE_IDS.length &&
  FACTORY_STAGE_IDS.every(id => run.stages.some(stage => stage.id === id)) &&
  (run.pendingGate !== null) === (run.status === "waiting_gate") &&
  (!run.pendingGate || run.pendingGate.stageId === run.currentStageId) &&
  (run.status !== "running" || (isAutomatic(run.currentStageId) &&
    run.stages.some(stage => stage.id === run.currentStageId && stage.status === "running"))),
);

function priority(run: FactoryRun) {
  if (run.pendingHandoff || ["running", "waiting_gate", "stopping", "stop_unconfirmed"].includes(run.status)) return 2;
  return run.status === "paused" ? 1 : 0;
}

export function retainRuns(runs: Iterable<FactoryRun>): FactoryRun[] {
  return [...runs].sort((a, b) => priority(b) - priority(a) || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 50);
}

export class FactoryStore {
  private readonly path: string;
  private warning: string | null = null;
  private original: string | null | undefined;

  get storageWarning() {
    return this.warning;
  }

  private async read() {
    try {
      return await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async assertWritable() {
    if (!this.warning && this.original !== await this.read()) {
      this.warning = "存储文件已在外部变更，请核验并重新加载。";
    }
    if (this.warning) throw new Error(this.warning);
  }

  get appointmentPath() { return this.path + ".appointments.json"; }

  constructor(path = pluginDataFile("factory-runs.json")) {
    this.path = path;
  }

  async load(): Promise<FactoryRun[]> {
    this.original = await this.read();
    this.warning = null;
    if (this.original === null) return [];
    let data: unknown;
    try {
      data = JSON.parse(this.original);
    } catch {
      this.warning = "存储文件 JSON 损坏，已禁止写入，请修复并重新加载。";
      return [];
    }
    if (!Array.isArray(data)) {
      this.warning = "存储文件结构异常，已禁止写入，请修复并重新加载。";
      return [];
    }
    const runs: FactoryRun[] = [];
    const seen = new Set<string>();
    for (const item of data) {
      const parsed = storedRun.safeParse(item);
      if (!parsed.success || seen.has(parsed.data.id)) continue;
      seen.add(parsed.data.id);
      runs.push(parsed.data);
    }
    if (runs.length !== data.length) {
      this.warning = "发现 " + (data.length - runs.length) + " 条异常记录，已禁止写入，请修复并重新加载。";
    }
    const retained = this.warning ? runs : retainRuns(runs);
    const recovered = retained.map(run => {
      if (run.status === "stopping") return stopState(run, run.stopIntent ?? "pause", new Date().toISOString(), true);
      if (run.status === "paused" && !run.detached && !run.stoppedAttempt &&
          (run.activeAgentId || run.roleAgents[run.currentRole]?.agentId ||
            run.stages.some(stage => stage.id === run.currentStageId && stage.agentId))) {
        return { ...run, detached: true, revision: run.revision + 1 };
      }
      if (run.status !== "running") return run;
      const pending = run.pendingPermission;
      const at = new Date().toISOString();
      let current = run;
      if (pending && !pending.eventKey && run.activeAgentId === pending.agentId && run.currentRole === pending.role) {
        const key = permissionKey(run, pending.agentId, pending.permissionId);
        if (!run.permissionEvents?.some(e => e.key === key)) {
          current = recordPermission(run, { ...observePermission(run, key, at), manualAt: at, notification: "unknown" });
        }
      }
      const detached = applyControlAction(current, {
        runId: run.id, action: "pause", note: "服务重启，原岗位可能仍在运行，请接回或停止",
      }, at);
      detached.detached = true;
      detached.history.at(-1)!.event = "detached";
      return detached;
    });
    if (!this.warning && (runs.length !== retained.length || recovered.some((run, i) => run !== retained[i]))) {
      await this.save(recovered);
    }
    return recovered;
  }

  async save(runs: Iterable<FactoryRun>) {
    if (this.original === undefined) await this.load();
    await this.assertWritable();
    const retained = retainRuns(runs);
    await writeJsonAtomic(this.path, retained);
    this.original = JSON.stringify(retained, null, 2) + "\n";
  }
}
