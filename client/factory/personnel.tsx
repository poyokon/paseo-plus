import { useRpc } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { ConfirmBar, SegmentedControl } from "../ui/primitives";
import {
  FACTORY_ROLE_LABELS, effectiveAppointment, appointedProfile, factoryAppointRpc,
  type FactoryAppointInput, type FactoryOverviewSnapshot, type FactoryRole, type FactoryRun,
} from "../../shared/factory";
import { FactoryButton, FactoryText, factoryStyles, useFactoryToast, type FactoryTheme } from "./ui";
import { useFactoryFeed } from "./store";

const scopes = { factory: "全厂默认", project: "本项目", run: "本任务" };

export function PersonnelEditor({ theme, role, snapshot, run, disabled }: {
  theme: FactoryTheme;
  role: FactoryRole;
  snapshot: FactoryOverviewSnapshot;
  run?: FactoryRun;
  disabled: boolean;
}) {
  const appoint = useRpc(factoryAppointRpc);
  const toast = useFactoryToast();
  const feed = useFactoryFeed();
  const [project, setProject] = useState(false);
  const [now, setNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [proposal, setProposal] = useState<{ input: FactoryAppointInput; label: string; message: string } | null>(null);
  const scope = !run ? "factory" : project && run.projectId ? "project" : "run";
  const target = scope === "factory" ? "*" : scope === "project" ? run?.projectId : run?.id;
  const interruptible = scope === "run" && run?.currentRole === role &&
    (run.status === "running" || run.detached || run.pendingGate?.kind === "manual_intervention");
  const timing = interruptible && now ? "now" : "next";
  const history = snapshot.appointments ?? [];
  const records = history.filter(item => item.role === role && item.scope === scope && item.target === target).reverse();
  const audit = run ? records : history.filter(item => item.role === role).reverse();
  const current = effectiveAppointment(history, role, scope === "project" && run ? { id: "", projectId: run.projectId } : run);
  const profile = current ? appointedProfile(current, snapshot.profiles) :
    snapshot.profiles.find(p => p.id === snapshot.roleBindings[role]);
  const blocked = disabled || busy || Boolean(snapshot.appointmentWarning) || !snapshot.appointments;
  const valid = proposal && proposal.input.expectedVersion === history.length && proposal.input.runId === run?.id &&
    proposal.input.expectedRevision === run?.revision && proposal.input.scope === scope &&
    proposal.input.role === role && proposal.input.timing === timing;
  const context = [scopes[scope], FACTORY_ROLE_LABELS[role]].join(" · ");

  function propose(action: FactoryAppointInput["action"], label: string, candidate?: typeof snapshot.profiles[number]) {
    const impact = timing === "next" ? "当前轮次继续，下轮派工生效。" :
      action === "hire" && run?.status === "running" && !["review", "closing"].includes(run.currentStageId) &&
        !run.issueSubmissionPending ? "先停止当前执行，再由新模型重跑本阶段。请先核对已有改动。" :
        "先停止当前执行并保留成果，核对后再手动重试。";
    const name = candidate ? " · " + candidate.name + " / " + candidate.model : "";
    setProposal({
      label, message: context + " · " + label + name + "。" + impact,
      input: {
        role, action, scope, timing, expectedVersion: history.length,
        ...(run && { runId: run.id, expectedRevision: run.revision }),
        ...(candidate && { profileId: candidate.id, provider: candidate.provider, model: candidate.model }),
      },
    });
  }

  async function submit() {
    if (!proposal || !valid || blocked) return;
    setBusy(true);
    try {
      const result = await appoint(proposal.input);
      toast.success(result.message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "模型指派未完成，请刷新核对");
    } finally {
      setBusy(false);
      setProposal(null);
      void feed.refreshFactoryFeed();
    }
  }

  return <View style={factoryStyles.stack}>
    {run?.projectId && <SegmentedControl theme={theme} value={scope} options={[["run", "本任务"], ["project", "本项目"]]}
      onChange={value => { setProject(value === "project"); setProposal(null); }} />}
    <FactoryText theme={theme} kind="small" tone={profile ? "muted" : "warning"}>
      {context} · {current ? scopes[current.scope] : "默认匹配"} · {profile ? profile.name + " / " + profile.model :
        current?.bot ? "预设已失效，请重新指派" : "未配置默认模型"}
    </FactoryText>
    {scope === "project" && <FactoryText theme={theme} kind="small">影响「{run?.projectName}」内未单独配置的任务。</FactoryText>}
    {interruptible && <SegmentedControl theme={theme} options={[["next", "下轮生效"], ["now", "立即切换"]]}
      value={timing} onChange={value => { setNow(value === "now"); setProposal(null); }} />}
    {snapshot.appointmentWarning && <FactoryText theme={theme} tone="danger">{snapshot.appointmentWarning}</FactoryText>}
    {valid && proposal ? <ConfirmBar theme={theme} label={proposal.label} message={proposal.message}
      disabled={blocked} onConfirm={() => void submit()} onCancel={() => setProposal(null)} /> :
      <View style={factoryStyles.stack}>
        {snapshot.profiles.map(item => {
          const previous = history.findLast(entry => entry.bot?.profileId === item.id);
          const label = item.id === profile?.id || previous ? "重新指派" : "任命";
          return <View key={item.id} style={factoryStyles.row}>
            <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 96 }}>
              <FactoryText theme={theme}>{item.name}</FactoryText>
              <FactoryText theme={theme} kind="small" tone="muted">{item.provider} / {item.model}</FactoryText>
            </View>
            <FactoryButton theme={theme} label={label} disabled={blocked} size="sm" onPress={() => propose("hire", label, item)} />
          </View>;
        })}
        <View style={factoryStyles.row}>
          <FactoryButton theme={theme} label="清空指派" variant="danger" size="sm" disabled={blocked || records[0]?.action === "dismiss"}
            onPress={() => propose("dismiss", "清空指派")} />
          {records[0] && records[0].action !== "inherit" && <FactoryButton theme={theme}
            label={run ? "恢复上级默认" : "恢复自动匹配"} size="sm" disabled={blocked}
            onPress={() => propose("inherit", run ? "恢复上级默认" : "恢复自动匹配")} />}
        </View>
      </View>}
    {audit.length > 0 && <FactoryButton theme={theme} size="sm" variant="ghost" label={expanded ? "收起变更记录" : "变更记录（" + audit.length + "）"}
      expanded={expanded} onPress={() => setExpanded(!expanded)} />}
    {expanded && audit.map(item => <FactoryText theme={theme} key={item.id} kind="small" selectable>
      {!run && (item.scope === "factory" ? "全厂 · " : (item.scope === "project" ? "项目 " : "任务 ") + item.target.slice(0, 8) + " · ")}
      {item.at.slice(0, 16).replace("T", " ")} UTC · {item.bot ? item.bot.name + " / " + item.bot.model +
        " · " + item.bot.id.slice(0, 8) : item.action === "dismiss" ? "清空指派" : "恢复默认"}
    </FactoryText>)}
  </View>;
}
