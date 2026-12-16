import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeJsonAtomic } from "../data-dir";
import {
  FactoryAppointmentSchema, appointedProfile, effectiveAppointment, FACTORY_ROLE_LABELS,
  type FactoryAppointment, type FactoryProfileInfo, type FactoryRole, type FactoryRun,
} from "../../shared/factory";

type Change = Pick<FactoryAppointment, "scope" | "target" | "role" | "timing" | "action" | "automatic">;
const registry = FactoryAppointmentSchema.array();

export class AppointmentBook {
  private original: string | null = null;
  private records: FactoryAppointment[] = [];
  private readonly path: string;
  warning: string | null = null;

  constructor(path: string) { this.path = path; }
  get history() { return this.records; }

  private async read() {
    try { return await readFile(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async load() {
    try {
      this.original = await this.read();
      const entries = this.original === null ? [] : registry.parse(JSON.parse(this.original));
      if (new Set(entries.map(item => item.id)).size !== entries.length) throw new Error("重复任期");
      this.records = entries;
    } catch {
      this.warning = "无法读取任职记录，已阻止任免和新派工，请核对人事档案";
    }
  }

  verifyAssignments(runs: FactoryRun[]) {
    const byId = new Map(this.records.map(entry => [entry.id, entry]));
    for (const run of runs) {
      for (const worker of Object.values(run.roleAgents)) {
        if (!worker?.appointmentId && !worker?.botId) continue;
        const entry = worker.appointmentId && byId.get(worker.appointmentId);
        if (!entry || !entry.bot || entry.role !== worker.role || entry.bot.id !== worker.botId ||
            entry.bot.profileId !== worker.profileId || entry.bot.provider !== worker.provider ||
            entry.bot.model !== worker.model ||
            (entry.scope === "run" && entry.target !== run.id) ||
            (entry.scope === "project" && entry.target !== run.projectId)) {
          this.warning = "任务引用的任职记录缺失或不一致，请先恢复人事档案";
          return;
        }
      }
    }
  }

  async check(version: number) {
    if (this.warning) throw new Error(this.warning);
    if (version !== this.records.length) throw new Error("任职记录已更新，请刷新后重试");
    if (this.original !== await this.read()) {
      this.warning = "任职记录已被外部修改，请重新加载后核对";
      throw new Error(this.warning);
    }
  }

  async append(change: Change, profile?: FactoryProfileInfo, id: string = randomUUID()) {
    await this.check(this.records.length);
    const previous = profile && this.records.findLast(item => item.bot?.profileId === profile.id)?.bot;
    const entry = FactoryAppointmentSchema.parse({
      ...change, at: new Date().toISOString(), id,
      bot: profile ? {
        id: previous?.id ?? randomUUID(), profileId: profile.id, name: profile.name,
        model: profile.model, provider: profile.provider,
      } : null,
    });
    const updated = [...this.records, entry];
    await writeJsonAtomic(this.path, updated);
    this.records = updated;
    this.original = JSON.stringify(updated, null, 2) + "\n";
    return entry;
  }

  async recover(run: FactoryRun, profiles: FactoryProfileInfo[], finish: boolean) {
    const pending = run.pendingHandoff!;
    const { id, role, candidate, action, version } = pending;
    await this.check(this.records.length);
    const applied = this.records.find(entry => entry.id === id);
    if (applied) {
      if (applied.target !== run.id || applied.scope !== "run" || applied.role !== role ||
          applied.action !== action || applied.bot?.profileId !== candidate?.id ||
          applied.bot?.model !== candidate?.model || applied.bot?.provider !== candidate?.provider) {
        throw new Error("交接与任职记录不一致，请核对人事档案");
      }
      if (!finish) throw new Error("该任命已写入，请完成交接后再调整岗位");
      return;
    }
    if (!finish) return;
    if (version > this.records.length || this.records.slice(version).some(entry => entry.role === role &&
        ((entry.scope === "run" && entry.target === run.id) || action === "inherit"))) {
      throw new Error("交接期间任职记录已变化，请撤销交接后重新任命");
    }
    const profile = candidate && profiles.find(item => item.id === candidate.id &&
      item.provider === candidate.provider && item.model === candidate.model);
    if ((action === "hire") !== Boolean(profile)) throw new Error("交接预设已变化，请撤销交接后重新任命");
    await this.append({ role, scope: "run", target: run.id, action, timing: "now", automatic: false }, profile, id);
  }

  async select(run: FactoryRun, role: FactoryRole, profiles: FactoryProfileInfo[], fallback: string | null) {
    await this.check(this.records.length);
    let entry = effectiveAppointment(this.records, role, run);
    if (!entry) {
      const profile = profiles.find(item => item.id === fallback);
      if (!profile) throw new Error(FACTORY_ROLE_LABELS[role] + "岗位空缺，请任命可用的岗位预设");
      entry = await this.append({
        scope: "factory", target: "*", role, timing: "next", action: "hire", automatic: true,
      }, profile);
    }
    if (!entry.bot || !appointedProfile(entry, profiles)) {
      throw new Error(FACTORY_ROLE_LABELS[role] + "岗位空缺，已解聘或原预设不可用，请重新任命");
    }
    return { bot: entry.bot, appointmentId: entry.id };
  }
}
