import { execFile } from "node:child_process";
import { mkdir, readFile, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { FactoryRunSchema } from "../shared/factory.ts";
import { writeJsonAtomic } from "../server/data-dir.ts";

const id = "paseo-plus";
const remote = "https://github.com/poyokon/paseo-plus.git";
const sha = z.string().regex(/^[0-9a-f]{40}$/, "需要已验收的完整 Git SHA");
const absolute = z.string().refine(isAbsolute);
const inventorySchema = z.strictObject({
  paseoHome: absolute,
  stores: z.array(absolute.refine((path) => basename(path) === "factory-runs.json")).min(1),
});
const journalSchema = z.strictObject({
  paseoHome: absolute,
  target: sha,
  previous: sha,
  stage: z.enum(["pending", "applying", "applied", "rolling-back", "rolled-back"]),
});
// Read the activity marker even with the pre-#91 shared schema.
const runsSchema = z.array(FactoryRunSchema.extend({
  remoteActivity: z.enum(["automatic", "manual"]).optional(),
}));
const deliveryEvents = new Set([
  "delivery_started", "delivery_failed", "delivery_completed", "ci_rework", "changes_requested",
  "requirement_changed",
]);
const autopilotEvents = new Set([
  "pr_opening", "ci_waiting", "pr_merging",
  "pr_ready", "ci_failed", "ci_timeout", "autopilot_paused", "delivery_completed",
  "ci_rework", "changes_requested", "requirement_changed",
]);
const checkEvents = new Set(["check_started", "check_run"]);

async function readJson(path) {
  const file = await stat(path);
  if (!file.isFile()) throw new Error(`不是常规文件：${path}`);
  return JSON.parse(await readFile(path, { encoding: "utf8", signal: AbortSignal.timeout(5_000) }));
}

async function getJournal(path) {
  try {
    return journalSchema.parse(await readJson(path));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function busyRuns(stores) {
  const snapshots = await Promise.all(stores.map(async (path) => {
    try {
      const runs = runsSchema.parse(await readJson(path));
      if (new Set(runs.map(({ id }) => id)).size !== runs.length) {
        throw new Error("任务 ID 重复");
      }
      return runs;
    } catch (error) {
      throw new Error(`无法确认工厂状态：${path}`, { cause: error });
    }
  }));
  return snapshots.flatMap((runs) => runs.filter((run) => {
    if (run.status === "done" || run.status === "canceled") return false;
    // Restart can clear activeAgentId while the original role is still writing.
    if (run.status === "running" || run.status === "interrupted") return true;
    // A report can move the run to ready or needs_input before its role stops.
    if (run.slotExecution || run.recoveryPending) return true;
    // #91 retains remoteDelivery intents for reconciliation after clearing remoteActivity.
    if (run.remoteActivity) return true;
    return run.events.findLast((event) => deliveryEvents.has(event.kind))?.kind === "delivery_started" ||
      ["pr_opening", "ci_waiting", "pr_merging"].includes(
        run.events.findLast((event) => autopilotEvents.has(event.kind))?.kind,
      ) ||
      run.events.findLast((event) => checkEvents.has(event.kind))?.kind === "check_started";
  }).map(({ id }) => id));
}

const execute = promisify(execFile);

async function paseo(args, timeout = 120_000) {
  const { stdout } = await execute("paseo", args, {
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function installedRevision(call) {
  const result = await call(["ls", id]);
  const item = Array.isArray(result) && result.length === 1 ? result[0] : null;
  const installation = item?.installation;
  const identity = installation?.identity;
  if (item?.id !== id || item.enabled !== true || item.status !== "running" ||
      item.error || identity?.kind !== "git" || identity.remote !== remote ||
      identity.pluginPath !== "." || identity.registry) {
    throw new Error("无法确认同一运行中的 GitHub 安装，请核对来源与宿主状态");
  }
  return sha.parse(installation.currentRevision);
}

export async function updatePaseoPlus({
  directory, action = "check", target, waitSeconds, runPaseo = paseo,
}) {
  if (!["check", "apply", "rollback"].includes(action)) throw new Error("未知操作");
  if (action === "apply") sha.parse(target);
  if (waitSeconds !== undefined &&
      (action !== "apply" || !Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 3_600)) {
    throw new Error("有界等待仅适用于 --apply，秒数须为 1 至 3600 的整数");
  }
  const lock = join(directory, "lock");
  const journalPath = join(directory, "journal.json");
  const inventoryPath = join(directory, "inventory.json");

  async function run() {
    const { paseoHome, stores } = inventorySchema.parse(await readJson(inventoryPath));
    const journal = await getJournal(journalPath);
    if (journal && journal.paseoHome !== paseoHome) throw new Error("更新记录与宿主不匹配");
    const call = (args, timeout) => runPaseo(["plugin", ...args, "--home", paseoHome, "--json"], timeout);
    let busy = await busyRuns(stores);
    const current = await installedRevision(call);
    if (action === "check") {
      return { outcome: busy.length ? "deferred" : "checked", current, busy, journal };
    }

    const rollback = action === "rollback";
    if (rollback) {
      if (!journal || !["applying", "applied", "rolling-back"].includes(journal.stage)) {
        throw new Error("没有可回退的更新");
      }
      if (current !== journal.target && current !== journal.previous) {
        throw new Error("当前版本已变化，请人工核对更新记录");
      }
    } else if (journal?.stage === "applying" || journal?.stage === "rolling-back") {
      throw new Error("上一次结果待核对，请在确认宿主操作结束后执行回退");
    } else if (journal?.stage === "pending" &&
               (journal.target !== target || journal.previous !== current)) {
      throw new Error("待更新目标或当前版本已变化，请人工核对更新记录");
    }

    const destination = rollback ? journal.previous : target;
    const record = rollback ? journal : { paseoHome, target, previous: current, stage: "pending" };
    if (current === destination) {
      if (rollback || journal?.stage === "pending") {
        await writeJsonAtomic(journalPath, { ...record, stage: rollback ? "rolled-back" : "applied" });
      }
      return { outcome: "current", current };
    }
    if (!rollback) await writeJsonAtomic(journalPath, record);
    const deadline = waitSeconds === undefined ? null : performance.now() + waitSeconds * 1_000;
    const deferred = (reason) => ({
      outcome: "deferred", current, target: destination, busy, ...(reason ? { reason } : {}),
    });

    for (;;) {
      if (busy.length) {
        if (deadline === null) return deferred();
        const remaining = deadline - performance.now();
        if (remaining <= 0) return deferred("timeout");
        await delay(Math.min(250, remaining));
        if (performance.now() >= deadline) return deferred("timeout");
        busy = await busyRuns(stores);
        continue;
      }

      if (deadline !== null && performance.now() >= deadline) return deferred("timeout");
      const latest = inventorySchema.parse(await readJson(inventoryPath));
      if (latest.paseoHome !== paseoHome || latest.stores.length !== stores.length ||
          latest.stores.some((path, index) => path !== stores[index])) {
        throw new Error("工作区清单已变化，请重新核对");
      }
      const remaining = deadline === null ? 120_000 : Math.ceil(deadline - performance.now());
      if (remaining <= 0) return deferred("timeout");
      if (await installedRevision((args) => call(args, Math.min(120_000, remaining))) !== current) {
        throw new Error("当前版本已变化，请人工核对更新记录");
      }
      if (deadline !== null && performance.now() >= deadline) return deferred("timeout");

      await writeJsonAtomic(journalPath, { ...record, stage: rollback ? "rolling-back" : "applying" });
      try {
        busy = await busyRuns(stores);
      } catch (error) {
        await writeJsonAtomic(journalPath, record);
        throw error;
      }
      const expired = deadline !== null && performance.now() >= deadline;
      if (!busy.length && !expired) break;
      await writeJsonAtomic(journalPath, record);
      if (expired) return deferred("timeout");
    }

    try {
      const result = await call(["update", id, "--ref", destination]);
      const receipt = Array.isArray(result) && result.length === 1 ? result[0] : null;
      if (receipt?.id !== id || !["updated", "current"].includes(receipt.outcome) ||
          await installedRevision(call) !== destination) {
        throw new Error("宿主未确认指定版本");
      }
      await writeJsonAtomic(journalPath, { ...record, stage: rollback ? "rolled-back" : "applied" });
      return { outcome: rollback ? "rolled-back" : receipt.outcome, current: destination,
        ...(receipt.warning ? { warning: receipt.warning } : {}) };
    } catch (error) {
      throw new Error("更新结果待核对，已保留原版本。确认宿主操作结束后才能回退", { cause: error });
    }
  }

  if (action === "check") return run();
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("更新入口已锁定，请等待或核对中断现场");
    throw error;
  }
  try {
    return await run();
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  try {
    let action = "check";
    let target;
    let waitSeconds;
    if (args[0] === "--apply" &&
        (args.length === 2 || (args.length === 4 && args[2] === "--wait-seconds"))) {
      action = "apply";
      target = args[1];
      if (args.length === 4) waitSeconds = /^\d+$/.test(args[3]) ? Number(args[3]) : NaN;
    } else if (args.length === 1 && args[0] === "--rollback") {
      action = "rollback";
    } else if (args.length !== 0) {
      throw new Error("用法：node tools/update-paseo-plus.mjs [--apply <完整 SHA> [--wait-seconds <秒数>] | --rollback]");
    }
    const result = await updatePaseoPlus({
      directory: join(homedir(), ".paseo-plus-updater"), action, target, waitSeconds,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    for (let cause = error; cause; cause = cause.cause) console.error(cause.message);
    process.exitCode = 1;
  }
}
