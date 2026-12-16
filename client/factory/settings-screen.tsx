import { fieldStyle, font } from "../ui/tokens";
import { SettingsPage, SettingsFeedback } from "../ui/settings-page";
import { Button, Notice } from "../ui/primitives";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import {
  FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_ISSUE_TRACKERS, FACTORY_ISSUE_TRACKER_LABELS,
  type TestMode, FACTORY_ADVISOR_TONES, FACTORY_PREVIEW_MODES, FACTORY_PREVIEW_MODE_LABELS,
  FactorySettingsSchema, FACTORY_ROLES, FACTORY_ROLE_LABELS, FACTORY_TEMPLATES, factoryPreviewProbeRpc,
  factorySettings, type FactorySettings,
} from "../../shared/factory";
import { permissionSummary } from "../../shared/factory-report";
import { runTitle } from "./model";
import { managementGroups, manualReasons } from "./overview-model";
import { PersonnelEditor } from "./personnel";
import { FactoryButton, factoryReadOnly, FactoryNotices, FactoryTag, FactoryText, factoryStyles, useFactoryToast } from "./ui";
import { useFactoryFeed, useFactoryFeedReader, createSettingsQueue, patchFactorySettings, factorySettingsRpc } from "./store";

const TEST_OPTIONS: { value: TestMode; label: string }[] = [
  { value: "off", label: "关闭 · 原审核策略" },
  { value: "shadow", label: "模拟评估 · 不改变审批" },
  { value: "reads", label: "授权受限只读检查" },
  { value: "verify", label: "授权只读及经审核的本地验证" },
];
const GATE_OPTIONS = FACTORY_GATE_POLICIES.map(value => ({ value, label: FACTORY_GATE_POLICY_LABELS[value] }));
const ISSUE_TRACKER_OPTIONS = FACTORY_ISSUE_TRACKERS.map(value => ({ value, label: FACTORY_ISSUE_TRACKER_LABELS[value] }));
const ADVISOR_TONE_OPTIONS = FACTORY_ADVISOR_TONES.map(value => ({
  value, label: value === "imperial" ? "古典风格" : "简明直述",
}));
const PREVIEW_MODE_OPTIONS = FACTORY_PREVIEW_MODES.map(value => ({
  value, label: FACTORY_PREVIEW_MODE_LABELS[value],
}));
const TEMPLATE_OPTIONS = FACTORY_TEMPLATES.map(({ id, label }) => ({ value: id, label }));
const REWORK_OPTIONS = Array.from({ length: 10 }, (_, index) => ({
  value: String(index + 1), label: `${index + 1} 轮`,
}));
const PREVIEW_TTL_OPTIONS = [
  { value: "30", label: "30 分钟" },
  { value: "60", label: "1 小时" },
  { value: "120", label: "2 小时" },
  { value: "240", label: "4 小时" },
  { value: "480", label: "8 小时" },
];

function diagnosticGroupTitle(
  group: ReturnType<typeof managementGroups>[number],
  nameCounts: ReadonlyMap<string, number>,
): string {
  const first = group.runs[0];
  const base = first?.projectName.trim() || group.label;
  if (!first || (nameCounts.get(base) ?? 0) <= 1) return base;
  if (first.projectId) return `${base} · ${first.projectId.slice(0, 8)}`;
  const workspace = first.workspaceName.trim();
  return workspace ? `${base} · ${workspace}` : `${base} · ${first.workspaceId.slice(0, 8)}`;
}

export function FactorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(factorySettings);
  const feed = useFactoryFeed();
  const readFeed = useFactoryFeedReader();
  const readOnly = factoryReadOnly(feed);
  const { snapshot } = feed;
  const toast = useFactoryToast();
  const [editing, setEditing] = useState<typeof FACTORY_ROLES[number] | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [expandedDiagnostic, setExpandedDiagnostic] = useState<string | null>(null);
  const read = useRpc(factorySettingsRpc.read);
  const probe = useRpc(factoryPreviewProbeRpc);
  const [pending, setPending] = useState<Partial<FactorySettings>[]>([]);
  const [enqueue] = useState(() => createSettingsQueue(setPending, toast));
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<{ ok: boolean; summary: string; details: string[] } | null>(null);
  const [probingRelease, setProbingRelease] = useState(false);
  const [releaseProbeResult, setReleaseProbeResult] = useState<{ ok: boolean; summary: string; details: string[] } | null>(null);

  async function save(patch: Partial<FactorySettings>) {
    if (factoryReadOnly(readFeed())) throw new Error("只读期间无法修改设置");
    const latest = await read({});
    if (latest.status !== "ready") throw new Error(latest.error);
    if (factoryReadOnly(readFeed())) throw new Error("只读期间无法修改设置");
    const next = patchFactorySettings(FactorySettingsSchema.parse(latest.values), patch);
    return settings.save(next, latest.revision);
  }
  const values = pending.reduce<FactorySettings>(patchFactorySettings,
    settings.status === "ready" ? settings.values : FactorySettingsSchema.parse({}));

  const projectNames = new Map<string, string>();
  for (const id of Object.keys(values.projectTestModes ?? {})) {
    projectNames.set(id, id);
  }
  const runs = snapshot?.runs ?? [];
  for (const run of runs) {
    if (run.projectId) {
      const name = run.projectName.trim();
      projectNames.set(run.projectId, name || run.projectId);
    }
  }
  const projectNameCounts = new Map<string, number>();
  for (const name of projectNames.values()) {
    projectNameCounts.set(name, (projectNameCounts.get(name) ?? 0) + 1);
  }
  const projects = Array.from(projectNames, ([id, name]): readonly [string, string] => [
    id,
    (projectNameCounts.get(name) ?? 0) > 1 && name !== id ? `${name} · ${id.slice(0, 8)}` : name,
  ]);
  const diagnosticGroups = managementGroups(runs);
  const diagnosticNameCounts = new Map<string, number>();
  for (const group of diagnosticGroups) {
    const base = group.runs[0]?.projectName.trim() || group.label;
    diagnosticNameCounts.set(base, (diagnosticNameCounts.get(base) ?? 0) + 1);
  }
  const legacyPermissionCount = runs
    .filter(run => !run.permissionEvents?.length)
    .reduce((count, run) => count + run.history.filter(h => h.event === "permission_requested").length, 0);

  function update(patch: Partial<FactorySettings>) {
    if (settings.status !== "ready" || readOnly || factoryReadOnly(readFeed())) return;
    void enqueue(patch, save);
  }

  async function runProbe() {
    if (probing) return;
    setProbing(true);
    try {
      const outcome = await probe({
        mode: values.previewRuntimeMode,
        remoteDockerHost: values.remoteDockerHost,
      });
      setProbeResult(outcome);
      if (outcome.ok) toast.success(outcome.summary);
      else toast.error(outcome.summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setProbeResult({ ok: false, summary: message, details: [] });
      toast.error(message);
    } finally {
      setProbing(false);
    }
  }

  async function runReleaseProbe() {
    if (probingRelease) return;
    setProbingRelease(true);
    try {
      const outcome = await probe({
        mode: "remote-docker",
        remoteDockerHost: values.releaseDockerHost,
      });
      setReleaseProbeResult(outcome);
      if (outcome.ok) toast.success(outcome.summary);
      else toast.error(outcome.summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setReleaseProbeResult({ ok: false, summary: message, details: [] });
      toast.error(message);
    } finally {
      setProbingRelease(false);
    }
  }

  const inputStyle = { ...fieldStyle(theme), fontSize: font.body };

  const feedbackSource = settings.status === "invalid"
    ? {
      ...settings,
      async reset() {
        if (readOnly || factoryReadOnly(readFeed())) {
          toast.error("只读期间无法重置设置");
          return false;
        }
        return settings.reset();
      },
    }
    : settings;

  return (
    <SettingsPage theme={theme} layout={layout}>
      <FactoryNotices theme={theme} feed={feed} reload={() => void settings.reload()} />
      {feedbackSource.status !== "ready" ? <SettingsFeedback theme={theme} source={feedbackSource} readOnly={readOnly} /> : <>
        {settings.saveError && <Notice theme={theme} tone="danger" message={settings.saveError}>
          <Button theme={theme} label="重新加载设置" onPress={() => void settings.reload()} />
        </Notice>}
        <SettingsSection title="流水线默认值">
          <SettingsCard>
            <SettingsSelect label="默认模板" value={values.defaultTemplateId} options={TEMPLATE_OPTIONS}
              disabled={readOnly}
              onValueChange={value => update({ defaultTemplateId: value })} />
            <SettingsSelect label="默认确认策略" value={values.defaultGatePolicy} options={GATE_OPTIONS}
              disabled={readOnly}
              onValueChange={value => update({ defaultGatePolicy: value })} />
            <SettingsSelect label="最大自动返工轮次" value={String(values.maxAutoRework)} options={REWORK_OPTIONS}
              disabled={readOnly}
              onValueChange={value => update({ maxAutoRework: Number(value) })} />
            <SettingsSwitch label="自动打开工厂看板" value={values.autoOpenPanel}
              disabled={readOnly}
              onValueChange={value => update({ autoOpenPanel: value })} />
            <SettingsSwitch label="默认清理工作树与分支" value={values.cleanupWorktreeByDefault}
              disabled={readOnly}
              hint="合并前可为当前流水线单独确认。"
              onValueChange={value => update({ cleanupWorktreeByDefault: value })} />
            <SettingsSwitch label="立项自动创建 Issue" value={values.createIssueByDefault}
              disabled={readOnly}
              hint="需求入场拆解完成后自动建单或弹确认，创建 PR 时自动追加 Closes #编号。"
              onValueChange={value => update({ createIssueByDefault: value })} />
            <SettingsSelect label="Issue 平台适配" value={values.issueTrackerMode}
              disabled={readOnly}
              options={ISSUE_TRACKER_OPTIONS}
              onValueChange={value => update({ issueTrackerMode: value })} />
            <SettingsSwitch label="权限通知去重" value={values.deduplicatePermissionNotifications}
              disabled={readOnly}
              hint="默认先记录基线。开启后，重启恢复同一待办时不再发送通知。不同请求仍需各自审批。"
              onValueChange={value => update({ deduplicatePermissionNotifications: value })} />
            <SettingsSwitch label="公开仓库建单前人工确认" value={values.confirmPublicRepoIssue}
              disabled={readOnly}
              hint="公开或可见性未知的仓库在创建 Issue 前暂停确认，私有仓库自动建单。"
              onValueChange={value => update({ confirmPublicRepoIssue: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="测试权限 · 按项目">
          <Notice theme={theme} tone="info" message="仅适用于启用阶段审核的测试岗位和 Gemini Auto。只读范围限本工作区 Git、源码和测试报告。本地验证会执行项目代码，需通过脚本与风险审核。其他操作交给人工。项目首次派工后可配置。" />
          {projects.map(([id, label]) => <SettingsCard key={id}>
            <SettingsSelect label={label} options={TEST_OPTIONS} value={values.projectTestModes?.[id] ?? "shadow"}
              disabled={readOnly}
              onValueChange={value => update({ projectTestModes: { [id]: value as TestMode } })} />
          </SettingsCard>)}
          {snapshot && (
            <SettingsCard>
              <View style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 8 }}>
                <View style={factoryStyles.row}>
                  <FactoryButton
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    icon={showDiagnostics ? "ChevronUp" : "ChevronDown"}
                    expanded={showDiagnostics}
                    label={showDiagnostics ? "收起权限审核与展示诊断" : "权限审核与展示诊断"}
                    onPress={() => setShowDiagnostics(open => !open)}
                  />
                </View>
                {showDiagnostics && (
                  <View style={factoryStyles.stack}>
                    {legacyPermissionCount > 0 && (
                      <FactoryText theme={theme} kind="small" tone="muted">
                        旧记录有 {legacyPermissionCount} 条请求日志，缺少展示回执，不计入弹窗统计。
                      </FactoryText>
                    )}
                    {diagnosticGroups.length === 0 ? (
                      <FactoryText theme={theme} kind="small" tone="muted">暂无流水线权限诊断记录。</FactoryText>
                    ) : diagnosticGroups.map(group => {
                      const reasons = manualReasons(group.runs);
                      const label = diagnosticGroupTitle(group, diagnosticNameCounts);
                      const groupExpanded = expandedDiagnostic === group.key;
                      return (
                        <View key={group.key} style={{
                          gap: 6, paddingTop: 8, borderTopWidth: 1, borderColor: theme.colors.border,
                        }}>
                          <FactoryText theme={theme} kind="title">{label}</FactoryText>
                          <FactoryText theme={theme} kind="small">{permissionSummary(group.runs)}</FactoryText>
                          {reasons ? <FactoryText theme={theme} kind="small" tone="warning">转人工原因 · {reasons}</FactoryText> : null}
                          <View style={factoryStyles.row}>
                            <FactoryButton
                              theme={theme}
                              size="sm"
                              variant="ghost"
                              expanded={groupExpanded}
                              label={groupExpanded ? "收起逐任务统计" : `逐任务统计（${group.runs.length}）`}
                              onPress={() => setExpandedDiagnostic(groupExpanded ? null : group.key)}
                            />
                          </View>
                          {groupExpanded && group.runs.map(run => (
                            <View key={run.id} style={{
                              gap: 2, paddingLeft: 8, borderLeftWidth: 2, borderColor: theme.colors.border,
                            }}>
                              <FactoryText theme={theme} kind="small">{runTitle(run)} · {run.id.slice(0, 8)}</FactoryText>
                              <FactoryText theme={theme} kind="small" tone="muted">{permissionSummary([run])}</FactoryText>
                            </View>
                          ))}
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>
            </SettingsCard>
          )}
        </SettingsSection>
        <SettingsSection title="决策顾问">
          <SettingsCard>
            <SettingsSwitch label="启用决策顾问" value={values.advisorEnabled}
              disabled={readOnly}
              hint="使用 Next Prompt 的模型分析待确认任务和授权请求。建议由你决定是否采纳。"
              onValueChange={value => update({ advisorEnabled: value })} />
            <SettingsSwitch label="自动生成建议" value={values.advisorAutoTrigger}
              disabled={readOnly || !values.advisorEnabled}
              hint="关闭后，仅在点击「生成决策建议」时请求模型。"
              onValueChange={value => update({ advisorAutoTrigger: value })} />
            <SettingsSelect label="建议文风" value={values.advisorTone} options={ADVISOR_TONE_OPTIONS}
              disabled={readOnly || !values.advisorEnabled}
              onValueChange={value => update({ advisorTone: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="开发预览与验证引擎">
          <SettingsCard>
            <SettingsSwitch label="启用看板开发预览与测试摘要" value={values.previewEnabled}
              disabled={readOnly}
              hint="默认零配置启用本机内置引擎，无需任何外部服务即可拉起预览与展示测试结果。"
              onValueChange={value => update({ previewEnabled: value })} />
            <SettingsSelect label="预览运行引擎" value={values.previewRuntimeMode} options={PREVIEW_MODE_OPTIONS}
              disabled={readOnly || !values.previewEnabled}
              onValueChange={value => {
                setProbeResult(null);
                update({ previewRuntimeMode: value });
              }} />
            <SettingsSwitch label="测试前自动拉起开发预览" value={values.previewAutoSync}
              disabled={readOnly || !values.previewEnabled}
              hint="检测到项目存在 dev/Compose 入口时自动拉起热预览，纯单测库不会启动额外进程。"
              onValueChange={value => update({ previewAutoSync: value })} />
            {values.previewRuntimeMode === "remote-docker" && (
              <View style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 8 }}>
                <FactoryText theme={theme} kind="small">远端 Docker SSH 地址（免本机装 Docker，目标机通 SSH + Docker 即可）</FactoryText>
                <TextInput accessibilityLabel="远端 Docker SSH 地址" value={values.remoteDockerHost}
                  placeholder="例如 ssh://dev@pve-preview 或 SSH 别名" placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!readOnly && values.previewEnabled} style={inputStyle}
                  onChangeText={value => update({ remoteDockerHost: value })} />
                <FactoryText theme={theme} kind="small">可选泛域名（留空则自动使用远端 IP + 动态端口）</FactoryText>
                <TextInput accessibilityLabel="远端预览泛域名" value={values.remotePreviewDomain}
                  placeholder="如 preview.lan（可选，已配 Traefik 时填写）" placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!readOnly && values.previewEnabled} style={inputStyle}
                  onChangeText={value => update({ remotePreviewDomain: value })} />
                <FactoryText theme={theme} kind="small">远端临时同步目录</FactoryText>
                <TextInput accessibilityLabel="远端临时同步目录" value={values.remoteBaseDir}
                  placeholder="/var/tmp/paseo-factory-runs" placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!readOnly && values.previewEnabled} style={inputStyle}
                  onChangeText={value => update({ remoteBaseDir: value })} />
                <SettingsSelect label="预览环境默认保留时长" value={String(values.previewTtlMinutes)}
                  options={PREVIEW_TTL_OPTIONS} disabled={readOnly || !values.previewEnabled}
                  onValueChange={value => update({ previewTtlMinutes: Number(value) })} />
              </View>
            )}
            <View style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 8 }}>
              <View style={factoryStyles.row}>
                <Button theme={theme} size="sm"
                  label={probing ? "正在检测…" : values.previewRuntimeMode === "remote-docker" ? "检测远端 Docker 连接" : "检测本机预览引擎"}
                  disabled={!values.previewEnabled || probing}
                  onPress={() => void runProbe()} />
                {probeResult && (
                  <FactoryTag theme={theme} label={probeResult.ok ? "已就绪" : "连接失败"}
                    tone={probeResult.ok ? "success" : "danger"} />
                )}
              </View>
              {probeResult && (
                <FactoryText theme={theme} kind="small" tone={probeResult.ok ? "muted" : "danger"}>
                  {probeResult.summary}
                </FactoryText>
              )}
              <FactoryText theme={theme} kind="small" tone="muted">本机 Lume API 地址（可选 · Mac App 干净 VM 验收）</FactoryText>
              <TextInput accessibilityLabel="本机 Lume API 地址" value={values.lumeApiUrl}
                placeholder="http://127.0.0.1:7777" placeholderTextColor={theme.colors.foregroundMuted}
                editable={!readOnly && values.previewEnabled} style={inputStyle}
                onChangeText={value => update({ lumeApiUrl: value })} />
            </View>
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="长期测试 / 演示环境（独立测试机）">
          <SettingsCard>
            <SettingsSwitch label="合入 main 后自动更新长期测试机" value={values.releaseAutoPromote}
              disabled={readOnly}
              hint="仅针对独立部署的长期展示机，不会影响开发验证机上的临时分支预览。"
              onValueChange={value => update({ releaseAutoPromote: value })} />
            <View style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 8 }}>
              <FactoryText theme={theme} kind="small">长期测试机 Docker SSH 地址（纯原生 SSH 直连，与验证机物理隔离）</FactoryText>
              <TextInput accessibilityLabel="长期测试机 Docker SSH 地址" value={values.releaseDockerHost}
                placeholder="例如 ssh://dev@pve-demo 或 SSH 别名（留空则仅用项目 Webhook / 核验）"
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!readOnly}
                style={inputStyle}
                onChangeText={value => {
                  setReleaseProbeResult(null);
                  update({ releaseDockerHost: value });
                }} />
              <FactoryText theme={theme} kind="small">长期部署根目录（持久化保存项目代码，保留容器卷与宿主机 .env）</FactoryText>
              <TextInput accessibilityLabel="长期部署根目录" value={values.releaseBaseDir}
                placeholder="~/paseo-factory-releases" placeholderTextColor={theme.colors.foregroundMuted}
                editable={!readOnly}
                style={inputStyle}
                onChangeText={value => update({ releaseBaseDir: value })} />
              <View style={factoryStyles.row}>
                <Button theme={theme} size="sm"
                  label={probingRelease ? "正在检测…" : "检测测试机 SSH 连接"}
                  disabled={!values.releaseDockerHost.trim() || probingRelease}
                  onPress={() => void runReleaseProbe()} />
                {releaseProbeResult && (
                  <FactoryTag theme={theme} label={releaseProbeResult.ok ? "已就绪" : "连接失败"}
                    tone={releaseProbeResult.ok ? "success" : "danger"} />
                )}
              </View>
              {releaseProbeResult && (
                <FactoryText theme={theme} kind="small" tone={releaseProbeResult.ok ? "muted" : "danger"}>
                  {releaseProbeResult.summary}
                </FactoryText>
              )}
            </View>
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="岗位模型配置 · 全厂默认">
          {snapshot && FACTORY_ROLES.map(role => {
            const profile = snapshot.profiles.find(item => item.id === snapshot.roleBindings[role]);
            return <SettingsCard key={role}>
              <FactoryButton theme={theme} label={FACTORY_ROLE_LABELS[role] + " · " +
                (profile ? profile.name + " / " + profile.model : "未配置默认模型")}
                expanded={editing === role} onPress={() => setEditing(editing === role ? null : role)} />
              {editing === role && <PersonnelEditor key={role} theme={theme} role={role} snapshot={snapshot}
                disabled={readOnly} />}
            </SettingsCard>;
          })}
        </SettingsSection>
      </>}
    </SettingsPage>
  );
}
