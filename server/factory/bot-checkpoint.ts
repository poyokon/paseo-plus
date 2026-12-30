import type { FactoryRun } from "../../shared/factory";
import type { FactoryBotsBridge } from "../bots/autonomy";
import { inspectEvidenceFingerprints } from "./bot-evidence";
import { verifyOwner } from "./bot-recovery";
import type { PaseoApi } from "./profiles";
import { currentBotRecovery, isIsolatedLocalBuild, spentBotEvidence } from "./recovery-policy";
import { areWorktreeFingerprintsMatching } from "./runner-parallel-review";
import { holdForRecovery, inspectExecutionRecovery, recoverExecution, type RecoveryHost } from "./runner-recovery";

async function inspectCheckpoint(host: RecoveryHost, bots: FactoryBotsBridge | undefined, run: FactoryRun, paseo: PaseoApi) {
  if (!bots || !isIsolatedLocalBuild(run)) throw new Error("无法确认 Bot 授权或工作区范围");
  const inspected = await inspectExecutionRecovery(host, run, paseo, true);
  if (inspected.active || inspected.activeShardHandles.size || inspected.dirty ||
      inspected.unverifiedAdvance || inspected.evidenceDrift) {
    throw new Error("原岗位未停写、工作树有未确认改动或提交证据已变化");
  }
  if (run.evidenceOnly) {
    const evidence = run.botEvidence;
    if (!evidence?.owner || !spentBotEvidence(run) || run.activeSlot !== "reviewer") {
      throw new Error("无法确认补证发起人或原补证轮次");
    }
    const actual = await inspectEvidenceFingerprints(host, run);
    if (!areWorktreeFingerprintsMatching(run, evidence.fingerprints, actual)) {
      throw new Error("补证前工作树指纹已变化，请核实现场");
    }
    await verifyOwner(bots, paseo, run, { ...evidence.owner, action: "retry" });
  } else {
    const request = currentBotRecovery(run);
    if (request?.state !== "attempted") throw new Error("无法确认原 Bot 恢复请求");
    await verifyOwner(bots, paseo, run, request);
  }
  return inspected;
}

export async function recoverBotCheckpoint(
  host: RecoveryHost, bots: FactoryBotsBridge | undefined, run: FactoryRun, paseo: PaseoApi,
) {
  try {
    const result = await host.raceWithAbort(inspectCheckpoint(host, bots, run, paseo), host.shutdownAbort.signal,
      { ms: host.reconcileTimeoutMs, message: "重启后核实 Bot 授权和工作区超时" });
    host.assertOpen();
    if (result.aborted || host.requireRun(run.id).revision !== run.revision) return;
    return recoverExecution(host, run, paseo, undefined, false, undefined, result.value);
  } catch (error) {
    host.assertOpen();
    const reason = error instanceof Error ? error.message : "无法核实重启前的 Bot 请求";
    return host.commitRun(holdForRecovery(host, run, reason));
  }
}
