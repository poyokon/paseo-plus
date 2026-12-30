import type { FactoryRun } from "../../shared/factory";
import type { PaseoApi } from "./profiles";
import { waitingForBotRecovery } from "./recovery-policy";
import { isAgentBusy } from "./runner-prompts";

export class BotRecoveryWatches {
  private readonly pending = new Map<string, {
    revision: number;
    workers: string[];
    stops: Array<() => void>;
  }>();

  matches(worker: string) {
    return [...this.pending].filter(([, entry]) => entry.workers.includes(worker));
  }

  clear(id: string) {
    const watch = this.pending.get(id);
    this.pending.delete(id);
    for (const stop of watch?.stops ?? []) {
      try { stop(); } catch { continue; }
    }
  }

  close() {
    for (const id of this.pending.keys()) this.clear(id);
  }

  update(run: FactoryRun, paseo: PaseoApi, changed: (worker: string) => Promise<void>) {
    const entry = waitingForBotRecovery(run);
    if (!entry) return this.clear(run.id);
    if (this.pending.get(run.id)?.revision === entry.revision) return;
    this.clear(run.id);
    const stops: Array<() => void> = [];
    const watch = { revision: entry.revision, workers: entry.workers, stops };
    this.pending.set(run.id, watch);
    for (const worker of entry.workers) {
      try {
        const handle = paseo.agents.ref(worker);
        if (!handle.subscribe) continue;
        let queued = false;
        let changedAgain = false;
        stops.push(handle.subscribe(update => {
          if (update.kind === "upsert" && isAgentBusy(update.agent) && !update.agent.pendingPermissions?.length) return;
          if (queued) {
            changedAgain = true;
            return;
          }
          queued = true;
          queueMicrotask(async () => {
            if (this.pending.get(run.id) !== watch) return;
            changedAgain = false;
            try {
              await changed(worker);
              if (changedAgain && this.pending.get(run.id) === watch) await changed(worker);
            } catch { return; } finally { queued = false; }
          });
        }));
      } catch { continue; }
    }
  }
}
