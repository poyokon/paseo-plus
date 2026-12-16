import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ROLES, FACTORY_ROLE_LABELS, FACTORY_STAGE_META,
  type FactoryOverviewSnapshot, type FactoryRole, type FactoryRun,
} from "../../shared/factory";
import { issueReport, permissionSummary, roleReport, supervisorHeadline, supervisorReport } from "../../shared/factory-report";
import { newestRunsFirst, runStatusPresentation, runTitle } from "./model";
import { deliveryEvidence, manualReasons, managementGroups, managementQueue, roleAssignment } from "./overview-model";
import { CommandBar, FactoryPermissionCard } from "./panel";
import { PersonnelEditor } from "./personnel";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryFormattedText, FactoryGhostButton,
  FactoryLink, FactoryTag, FactoryText, factoryStyles, type FactoryTheme,
} from "./ui";

export const centers = { home: "总览", desk: "待处理", all: "全部任务", people: "人员", results: "成果", permissions: "权限" };
export type Center = keyof typeof centers;

type Context = {
  props: PluginScreenProps;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  archived(id: string): boolean;
  inspect(id: string): void;
};

function RunHeading({ theme, run, inspect }: { theme: FactoryTheme; run: FactoryRun; inspect(id: string): void }) {
  const [label, tone] = runStatusPresentation(run);
  return <>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={label} tone={tone} />
      <FactoryText theme={theme} kind="small" tone="muted">{run.projectName} · {run.workspaceName} · {run.id.slice(0, 8)}</FactoryText>
      <FactoryGhostButton theme={theme} label="任务详情" onPress={() => inspect(run.id)} />
    </View>
    <FactoryText theme={theme} kind="title">{runTitle(run)}</FactoryText>
  </>;
}

function People({ context }: { context: Context }) {
  const { props: { theme, layout }, snapshot, readOnly, archived, inspect } = context;
  const [editing, setEditing] = useState<FactoryRole | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const active = managementQueue(snapshot.runs);
  const selected = active.find(run => run.id === target);
  return <>
    <FactoryCard theme={theme} compact>
      <FactoryText theme={theme} kind="title">岗位任免</FactoryText>
      <FactoryText theme={theme} kind="small" tone="muted">全厂默认影响后续派工。选择在办任务可单独换人或修改项目任命。</FactoryText>
      <View style={factoryStyles.row}>
        <FactoryGhostButton theme={theme} label="全厂默认" active={!target} onPress={() => setTarget(null)} />
        {active.map(run => <FactoryGhostButton theme={theme} key={run.id} label={run.projectName + " · " + run.id.slice(0, 8)}
          active={run.id === target} onPress={() => setTarget(run.id)} />)}
      </View>
      {selected && <RunHeading theme={theme} run={selected} inspect={inspect} />}
      {target && !selected && <FactoryText theme={theme} tone="warning">任务已离开在办列表，请重新选择任命范围。</FactoryText>}
    </FactoryCard>
    {(!target || selected) && FACTORY_ROLES.map(role => {
      const { profile, entry, scope, vacant } = roleAssignment(snapshot, role, selected);
      const working = active.filter(run => run.currentRole === role && run.status === "running" && run.activeAgentId);
      const blocked = readOnly || !!selected && (archived(selected.workspaceId) || !!selected.stopIntent);
      return <FactoryCard key={role} theme={theme} compact={layout.compact}>
        <View style={factoryStyles.row}>
          <FactoryText theme={theme} kind="title">{FACTORY_ROLE_LABELS[role]}</FactoryText>
          <FactoryTag theme={theme} label={vacant ? (entry?.bot ? "预设失效" : "空缺") : scope} tone={vacant ? "warning" : "info"} />
          <FactoryText theme={theme}>{profile ? profile.name + " / " + profile.model : "等待任命"}</FactoryText>
          <FactoryGhostButton theme={theme} label={editing === role ? "收起" : "任免与历史"} expanded={editing === role}
            onPress={() => setEditing(editing === role ? null : role)} />
        </View>
        {selected ? <>
          {selected.currentRole === role && selected.activeAgentId && <FactoryText theme={theme} kind="small">
            当前执行 · {selected.roleAgents[role]?.profileName ?? "未知"} · 上方为下次派工安排
          </FactoryText>}
          <FactoryText theme={theme} kind="small">{roleReport(selected, role)}</FactoryText>
        </> :
          working.map(run => <FactoryGhostButton key={run.id} theme={theme}
            label={run.id.slice(0, 8) + " · " + supervisorHeadline(run)} onPress={() => setTarget(run.id)} />)}
        {editing === role && <PersonnelEditor key={selected?.id ?? "default"} theme={theme}
          run={selected} role={role} snapshot={snapshot} disabled={blocked} />}
      </FactoryCard>;
    })}
  </>;
}

function Results({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
  const [expanded, setExpanded] = useState(false);
  const data = deliveryEvidence(run);
  const issue = run.reworkCount ? issueReport(run) : null;
  return <>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={data.verification} tone={data.verified ? "success" : "warning"} />
      <FactoryText theme={theme} kind="small">{data.conclusion} · {data.files.length} 个文件 · {data.checks.length} 条测试命令</FactoryText>
    </View>
    <FactoryText theme={theme} lines={expanded ? undefined : 3} selectable>{run.deliveryReport || "尚无交付报告"}</FactoryText>
    {data.caveats.length > 0 && <FactoryText theme={theme} tone="warning" lines={expanded ? undefined : 2}>
      需核对 · {data.caveats.join("。")}
    </FactoryText>}
    {issue && <FactoryText theme={theme} kind="small">返工 {run.reworkCount} 轮 · {issue.summary}</FactoryText>}
    {data.returns.length > 0 && <FactoryText theme={theme} kind="small" tone="muted" lines={expanded ? undefined : 2}>
      最近一次打回 · {data.returns.at(-1)?.detail}
    </FactoryText>}
    <View style={factoryStyles.row}>
      <FactoryButton theme={theme} size="sm" label={expanded ? "收起证据" : "验收清单与证据"}
        expanded={expanded} onPress={() => setExpanded(!expanded)} />
      {run.issueUrl && <FactoryLink theme={theme} label="Issue" url={run.issueUrl} />}
      {run.prUrl && <FactoryLink theme={theme} label="PR" url={run.prUrl} />}
      {run.reviewUrl && <FactoryLink theme={theme} label="评审" url={run.reviewUrl} />}
    </View>
    {expanded && <>
      <FactoryText theme={theme} kind="title">验收目标 · 逐项结论以证据为准</FactoryText>
      <FactoryText theme={theme} selectable>{run.acceptanceCriteria.map((item, i) => (i + 1) + ". " + item).join("\n") || run.requirement}</FactoryText>
      <FactoryText theme={theme} kind="title">岗位产物与验证</FactoryText>
      {run.stages.filter(s => s.summary || s.error || s.artifacts.changedFiles.length || s.artifacts.verificationCommands.length ||
        s.artifacts.commitSha).map(s => <View key={s.id} style={factoryStyles.stack}>
        <FactoryText theme={theme}>{s.title} · {FACTORY_ROLE_LABELS[s.role]} · {s.profileName || "执行者未知"}</FactoryText>
        <FactoryText theme={theme} selectable kind="small">{[s.summary, s.error, s.artifacts.commitSha,
          ...s.artifacts.changedFiles, ...s.artifacts.verificationCommands].filter(Boolean).join("\n")}</FactoryText>
      </View>)}
      {issue && <FactoryFormattedText theme={theme} text={issue.text} kind="small" boxed />}
      {data.historicalGaps.length > 0 && <FactoryText theme={theme} kind="small" selectable>
        历史例外 · 不代表当前仍受阻{"\n"}{data.historicalGaps.map(h => h.at + " · " + FACTORY_STAGE_META[h.stageId].title + " · " + h.detail).join("\n")}
      </FactoryText>}
    </>}
  </>;
}

function Permissions({ context }: { context: Context }) {
  const { snapshot, archived, props, readOnly, inspect } = context;
  const { theme } = props;
  const [expanded, setExpanded] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const pending = snapshot.runs.filter(run => run.pendingPermission);
  const legacy = snapshot.runs.filter(run => !run.permissionEvents?.length)
    .reduce((count, run) => count + run.history.filter(h => h.event === "permission_requested").length, 0);
  return <>
    <FactoryText theme={theme} kind="title">待授权 · {pending.length}</FactoryText>
    {pending.map(run => {
      const permission = run.pendingPermission!;
      const identity = JSON.stringify([run.id, permission.agentId, permission.permissionId, permission.eventKey]);
      return <FactoryCard theme={theme} key={run.id} compact>
        <RunHeading theme={theme} run={run} inspect={inspect} />
        <FactoryText theme={theme}>{FACTORY_ROLE_LABELS[permission.role]} · {permission.title}</FactoryText>
        <FactoryGhostButton theme={theme} label={opened === identity ? "收起审批" : "核对并处理"}
          onPress={() => setOpened(opened === identity ? null : identity)} />
        {opened === identity && <FactoryErrorBoundary theme={theme} label="待授权" key={identity}>
          <FactoryPermissionCard {...props} run={run} overview readOnly={readOnly} workspaceArchived={archived(run.workspaceId)} />
        </FactoryErrorBoundary>}
      </FactoryCard>;
    })}
    <FactoryText theme={theme} kind="title">按项目核对审核与展示</FactoryText>
    {legacy > 0 && <FactoryText theme={theme} kind="small" tone="muted">旧记录有 {legacy} 条请求日志，缺少展示回执，不计入弹窗统计。</FactoryText>}
    {managementGroups(snapshot.runs).map(group => {
      const reasons = manualReasons(group.runs);
      return <FactoryCard key={group.key} theme={theme} compact>
        <FactoryText theme={theme}>{group.label}</FactoryText>
        <FactoryText theme={theme} kind="small">{permissionSummary(group.runs)}</FactoryText>
        {reasons && <FactoryText theme={theme} kind="small" tone="warning">转人工原因 · {reasons}</FactoryText>}
        <FactoryGhostButton theme={theme} label={expanded === group.key ? "收起任务统计" : "逐任务核对"}
          onPress={() => setExpanded(expanded === group.key ? null : group.key)} />
        {expanded === group.key && group.runs.map(run => <View key={run.id} style={factoryStyles.stack}>
          <FactoryGhostButton theme={theme} label={runTitle(run) + " · " + run.id.slice(0, 8)} onPress={() => inspect(run.id)} />
          <FactoryText theme={theme} kind="small">{permissionSummary([run])}</FactoryText>
        </View>)}
      </FactoryCard>;
    })}
  </>;
}

export function ManagementView({ mode, ...context }: Context & { mode: Exclude<Center, "all" | "desk"> }) {
  const { props: { theme, layout }, snapshot, inspect, readOnly, archived } = context;
  const [group, setGroup] = useState<string | null>(null);
  const [limit, setLimit] = useState(8);
  if (mode === "people") return <People context={context} />;
  if (mode === "permissions") return <Permissions context={context} />;
  const groups = managementGroups(snapshot.runs);
  const scoped = group ? groups.find(item => item.key === group)?.runs ?? [] : snapshot.runs;
  const active = managementQueue(scoped);
  const results = mode === "results";
  const runs = results ? [...scoped].sort(newestRunsFirst) : active;
  const recent = !results && !active.length && scoped.length > 0;
  const visible = recent ? [...scoped].sort(newestRunsFirst).slice(0, 3) : runs.slice(0, limit);
  return <>
    {(groups.length > 1 || group !== null) && <View style={factoryStyles.row}>
      <FactoryGhostButton theme={theme} label="全部项目" active={!group} onPress={() => { setGroup(null); setLimit(8); }} />
      {groups.map(item => <FactoryGhostButton key={item.key} theme={theme} label={item.label} active={item.key === group}
        onPress={() => { setGroup(item.key); setLimit(8); }} />)}
    </View>}
    <FactoryText theme={theme} kind="title">{results ? "成果档案 · " + runs.length :
      recent ? "暂无在办任务 · 最近结案记录" : "主管汇报 · 在办 " + active.length}</FactoryText>
    {!visible.length && <FactoryText theme={theme} tone="muted">暂无任务记录</FactoryText>}
    {visible.map(run => <FactoryCard key={run.id} theme={theme} compact={layout.compact}>
      <RunHeading theme={theme} run={run} inspect={inspect} />
      {results || recent ? <Results theme={theme} run={run} /> : <>
        <FactoryText theme={theme} selectable>{supervisorReport(run).text}</FactoryText>
        {!readOnly && !archived(run.workspaceId) && !run.stopIntent && <CommandBar theme={theme} run={run} />}
      </>}
    </FactoryCard>)}
    {runs.length > limit && <FactoryButton theme={theme} label="显示更多任务" onPress={() => setLimit(limit + 8)} />}
  </>;
}
