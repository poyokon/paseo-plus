import { readFile } from "node:fs/promises";
import { z } from "zod";
import { FACTORY_STAGE_IDS, FactoryRunSchema, type FactoryRun } from "../../shared/factory";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { applyControlAction } from "./state-machine";
import { isAutomatic } from "./verdict";

const storedRuns = z.array(FactoryRunSchema.refine(run =>
  run.stages.length === FACTORY_STAGE_IDS.length &&
  FACTORY_STAGE_IDS.every(id => run.stages.some(stage => stage.id === id)) &&
  (run.pendingGate !== null) === (run.status === "waiting_gate") &&
  (!run.pendingGate || run.pendingGate.stageId === run.currentStageId) &&
  (run.status !== "running" || (isAutomatic(run.currentStageId) &&
    run.stages.some(stage => stage.id === run.currentStageId && stage.status === "running"))),
));

function priority(run: FactoryRun) {
  if (run.status === "running" || run.status === "waiting_gate") return 2;
  return run.status === "paused" ? 1 : 0;
}

export function retainRuns(runs: Iterable<FactoryRun>): FactoryRun[] {
  return [...runs].sort((a, b) => priority(b) - priority(a) || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 50);
}

export class FactoryStore {
  private readonly path: string;

  constructor(path = pluginDataFile("factory-runs.json")) {
    this.path = path;
  }

  async load(): Promise<FactoryRun[]> {
    let runs: FactoryRun[];
    try {
      runs = storedRuns.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof z.ZodError ||
          (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const retained = retainRuns(runs);
    const recovered = retained.map(run => run.status === "running"
      ? applyControlAction(run, {
          runId: run.id, action: "pause", note: "服务重启已自动暂停，可恢复继续",
        }, new Date().toISOString())
      : run);
    if (runs.length !== retained.length || recovered.some((run, i) => run !== retained[i])) {
      await this.save(recovered);
    }
    return recovered;
  }

  save(runs: Iterable<FactoryRun>) {
    return writeJsonAtomic(this.path, retainRuns(runs));
  }
}
