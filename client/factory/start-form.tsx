import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ENV_TARGETS, FACTORY_ENV_TARGET_LABELS, FACTORY_GATE_POLICIES,
  FACTORY_GATE_POLICY_LABELS, FACTORY_LOCAL_CHECKS, FACTORY_TEMPLATES,
  factoryStartRunRpc, type FactoryProfileInfo, type FactoryRun, type FactorySettings,
} from "../../shared/factory";
import { localCheckHint } from "./model";
import { inputStyle, useFactoryAction } from "./run-controls";
import { useFactoryDraft } from "./store";
import { FactoryButton, FactoryGhostButton, factoryStyles, FactoryText, type FactoryTheme } from "./ui";

export function FactoryStartForm({
  theme, layout, workspaceId, tester, settings, blocked, onStarted,
}: {
  theme: FactoryTheme;
  layout: PluginHostProps["layout"];
  workspaceId: string;
  tester?: FactoryProfileInfo;
  settings: FactorySettings;
  blocked: boolean;
  onStarted(run: FactoryRun): void;
}) {
  const { draft, update, clear } = useFactoryDraft(workspaceId);
  const {
    factoryName, title, requirement, issueNumberText, reviewLocalChecks = true,
    reviewStageActions = true, templateId = settings.defaultTemplateId,
    gatePolicy = settings.defaultGatePolicy, createIssue = settings.createIssueByDefault,
    envTarget = "auto",
  } = draft;
  const [advanced, setAdvanced] = useState(false);
  const start = useRpc(factoryStartRunRpc);
  const { pendingAction, submit } = useFactoryAction();
  const disabled = blocked || Boolean(pendingAction);
  const issueNumber = /^\d+$/.test(issueNumberText.trim()) ? Number(issueNumberText.trim()) : undefined;
  const invalid = Boolean(issueNumberText.trim()) && (!issueNumber || !Number.isSafeInteger(issueNumber));

  function startRun() {
    if (disabled || !requirement.trim() || invalid) return;
    void submit("start", "流水线已启动", () => start({
      workspaceId,
      factoryName: factoryName.trim(),
      reviewStageActions: reviewStageActions && reviewLocalChecks && gatePolicy === "strict-gates",
      reviewLocalChecks: reviewLocalChecks && gatePolicy === "strict-gates",
      title: title.trim() || undefined,
      requirement: requirement.trim(),
      templateId,
      gatePolicy,
      maxAutoRework: settings.maxAutoRework,
      createIssue: issueNumber ? false : createIssue,
      issueTrackerMode: settings.issueTrackerMode,
      issueNumber,
      envTarget,
    }), run => { clear(); onStarted(run); });
  }

  return (
    <View style={{ gap: layout.compact ? 10 : 12 }}>
      <FactoryText theme={theme} kind="title">要做什么（任务需求）</FactoryText>
      <TextInput
        accessibilityLabel="任务需求"
        value={requirement}
        onChangeText={value => update({ requirement: value })}
        placeholder="写下目标、范围和验收要求"
        placeholderTextColor={theme.colors.foregroundMuted}
        multiline
        editable={!disabled}
        style={[inputStyle(theme), { minHeight: 112, textAlignVertical: "top" }]}
      />
      <View style={factoryStyles.row}>
        {FACTORY_TEMPLATES.map(template => (
          <FactoryButton
            key={template.id}
            theme={theme}
            size="sm"
            label={template.label}
            selected={template.id === templateId}
            disabled={disabled}
            onPress={() => update({ templateId: template.id })}
          />
        ))}
      </View>
      <FactoryText theme={theme} kind="small" tone="muted" lines={1}>
        {FACTORY_GATE_POLICY_LABELS[gatePolicy]} · {FACTORY_TEMPLATES.find(template => template.id === templateId)?.description}
      </FactoryText>
      {invalid && <FactoryText theme={theme} tone="danger">请在高级选项中填写有效的正整数 Issue 编号。</FactoryText>}
      <View style={factoryStyles.row}>
        <FactoryButton
          theme={theme}
          label={pendingAction === "start" ? "正在启动…" : "启动流水线"}
          icon="Play"
          variant="primary"
          disabled={disabled || !requirement.trim() || invalid}
          onPress={startRun}
        />
        <FactoryGhostButton
          theme={theme}
          label={advanced ? "收起高级选项" : "高级选项"}
          icon={advanced ? "ChevronUp" : "ChevronDown"}
          active={advanced}
          onPress={() => setAdvanced(!advanced)}
        />
      </View>
      {advanced && (
        <View style={{
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          paddingTop: 12,
          gap: 10,
        }}>
          {gatePolicy === "strict-gates" && (
            <SettingsSwitch
              label="授权审核本地 Git 检查与项目测试"
              hint={reviewStageActions && reviewLocalChecks
                ? "本轮按阶段审核，范围见下方说明。"
                : localCheckHint(tester) + "限单条命令 " + FACTORY_LOCAL_CHECKS.join("、") + "。"}
              value={reviewLocalChecks}
              disabled={disabled}
              onValueChange={value => {
                update(value ? { reviewLocalChecks: true } : { reviewLocalChecks: false, reviewStageActions: false });
              }}
            />
          )}
          {gatePolicy === "strict-gates" && reviewLocalChecks && (
            <SettingsSwitch
              label="扩展为按阶段审核"
              hint="仅用于可信项目。允许 Gemini 在 Plan 等模式下按阶段审核复合命令、文件和工具操作，包括实现阶段的编辑与依赖安装。发布和合并仍需人工门禁。"
              value={reviewStageActions}
              disabled={disabled}
              onValueChange={value => update({ reviewStageActions: value })}
            />
          )}
          <FactoryText theme={theme} kind="small" tone="muted">工厂名称</FactoryText>
          <TextInput
            accessibilityLabel="工厂名称"
            value={factoryName}
            onChangeText={value => update({ factoryName: value })}
            maxLength={48}
            placeholder="留空使用工作区名和任务编号"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!disabled}
            style={inputStyle(theme)}
          />
          <FactoryText theme={theme} kind="small" tone="muted">任务标题（可选）</FactoryText>
          <TextInput
            accessibilityLabel="任务标题"
            value={title}
            onChangeText={value => update({ title: value })}
            editable={!disabled}
            style={inputStyle(theme)}
          />
          <FactoryText theme={theme} kind="small" tone="muted">确认策略</FactoryText>
          <View style={factoryStyles.row}>
            {FACTORY_GATE_POLICIES.map(policy => (
              <FactoryButton
                key={policy}
                theme={theme}
                size="sm"
                label={FACTORY_GATE_POLICY_LABELS[policy]}
                selected={policy === gatePolicy}
                disabled={disabled}
                onPress={() => update({ gatePolicy: policy })}
              />
            ))}
          </View>
          <FactoryText theme={theme} kind="small" tone="muted">预览与验证轨道</FactoryText>
          <View style={factoryStyles.row}>
            {FACTORY_ENV_TARGETS.map(target => (
              <FactoryButton
                key={target}
                theme={theme}
                size="sm"
                label={FACTORY_ENV_TARGET_LABELS[target]}
                selected={target === envTarget}
                disabled={disabled}
                onPress={() => update({ envTarget: target })}
              />
            ))}
          </View>
          <FactoryText theme={theme} kind="small" tone="muted">关联已有 Issue 编号（可选）</FactoryText>
          <TextInput
            accessibilityLabel="已有 Issue 编号"
            value={issueNumberText}
            onChangeText={value => update({ issueNumberText: value })}
            placeholder="如 42，填写后不重复建单"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!disabled}
            style={inputStyle(theme)}
          />
          {!issueNumber && (
            <SettingsSwitch
              label="需求分析后自动创建 Issue"
              hint={settings.confirmPublicRepoIssue ? "公开仓库或可见性未知时先确认。" : "将向代码托管平台发送任务信息。"}
              value={createIssue}
              disabled={disabled}
              onValueChange={value => update({ createIssue: value })}
            />
          )}
        </View>
      )}
    </View>
  );
}
