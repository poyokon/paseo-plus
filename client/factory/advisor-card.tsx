import { issueReport } from "../../shared/factory-report";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import {
  factoryAdviseRpc, factorySettings, type FactoryAdvisoryAction, type FactoryRun,
} from "../../shared/factory";
import { Badge, Button, Card, Notice, row } from "../ui/primitives";
import { radius, space } from "../ui/tokens";
import { FactoryText, type FactoryTheme } from "./ui";

type AdvisorOperation = {
  action: FactoryAdvisoryAction;
  label: string;
  variant?: "primary" | "danger";
};

export function FactoryAdvisorCard({
  theme, compact, run, targetKey, workspaceArchived = false, disabled, operations, onApply, onFillNote,
}: {
  theme: FactoryTheme;
  compact: boolean;
  run: FactoryRun;
  targetKey: string;
  workspaceArchived?: boolean;
  disabled: boolean;
  operations: readonly AdvisorOperation[];
  onApply(action: FactoryAdvisoryAction, note?: string | null): void;
  onFillNote?(note: string): void;
}) {
  const settings = useSettings(factorySettings);
  const values = settings.status === "ready" ? settings.values : null;
  const advise = useRpc(factoryAdviseRpc);
  const requestKey = JSON.stringify([run.id, run.revision, targetKey, values?.advisorTone, workspaceArchived]);
  const [manualKey, setManualKey] = useState<string | null>(null);
  const [refreshState, setRefreshState] = useState({ key: "", nonce: 0 });
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const refreshNonce = refreshState.key === requestKey ? refreshState.nonce : 0;
  const escalation = run.pendingGate?.kind === "rework_escalation";
  const requested = !escalation && values?.advisorEnabled && (values.advisorAutoTrigger || manualKey === requestKey);
  const query = useQuery({
    queryKey: ["factory-advisor", requestKey, refreshNonce],
    queryFn: requested && !disabled
      ? () => advise({ runId: run.id, targetKey, force: refreshNonce > 0, workspaceArchived })
      : skipToken,
    staleTime: Infinity,
    retry: false,
  });

  if (!values?.advisorEnabled) return null;
  if (escalation) return <FactoryText theme={theme} kind="small" tone="warning">
    {issueReport(run).summary}。批准将再执行一轮。
  </FactoryText>;
  if (!requested) {
    return <View style={row}>
      <Button theme={theme} size="sm" variant="ghost" icon="Sparkles" label="生成决策建议"
        disabled={disabled} onPress={() => setManualKey(requestKey)} />
    </View>;
  }

  const loading = query.isPending || query.isFetching;
  if (disabled && loading) return null;
  const advisory = query.data?.advisory;
  const operation = operations.find(item => item.action === advisory?.recommendedAction);
  const expanded = expandedKey === requestKey;
  function refresh() {
    setManualKey(requestKey);
    setExpandedKey(null);
    setRefreshState({ key: requestKey, nonce: refreshNonce + 1 });
  }

  if (loading) return <FactoryText theme={theme} kind="small" tone="muted">正在生成决策建议…</FactoryText>;
  if (query.isError || !advisory || advisory.targetKey !== targetKey || advisory.tone !== values.advisorTone || !operation) {
    const message = query.error instanceof Error ? query.error.message : "当前没有适用的建议，可直接选择下方操作。";
    return <Notice theme={theme} tone="warning" message={message}>
      <Button theme={theme} size="sm" variant="ghost" icon="RefreshCw" label="重试" disabled={disabled} onPress={refresh} />
    </Notice>;
  }

  const note = advisory.suggestedNote?.trim();
  const alternatives = advisory.alternatives.flatMap(option => {
    const match = operations.find(item => item.action === option.action);
    return match ? [{ ...option, operation: match }] : [];
  });
  const applyButton = (item: AdvisorOperation, text?: string | null) => (
    <Button theme={theme} size="sm" variant={item.variant === "danger" ? "danger" : "secondary"}
      label={`采纳 · ${item.label}`} disabled={disabled} onPress={() => onApply(item.action, text)} />
  );

  return <Card theme={theme} compact={compact} style={{
    backgroundColor: theme.colors.surface0, borderRadius: radius.medium, gap: space.sm,
  }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <Badge theme={theme} icon="Sparkles" tone="info"
        label={advisory.source === "fallback" ? "决策顾问 · 规则建议" : "决策顾问 · 模型建议"} />
      <Button theme={theme} size="sm" variant="ghost" icon="RefreshCw" label="重新生成"
        disabled={disabled} onPress={refresh} />
    </View>
    <FactoryText theme={theme} selectable>{advisory.verdict}</FactoryText>
    <FactoryText theme={theme} kind="small" tone="muted" selectable>{advisory.reason}</FactoryText>
    {advisory.risk && <FactoryText theme={theme} kind="small" tone="warning" selectable>
      风险提示 · {advisory.risk}
    </FactoryText>}
    {note && onFillNote && <View style={{ gap: space.xs }}>
      <FactoryText theme={theme} kind="small" tone="muted">建议处理意见（仅内部）</FactoryText>
      <FactoryText theme={theme} kind="small" selectable>{note}</FactoryText>
    </View>}
    <View style={row}>
      {applyButton(operation, note)}
      {note && onFillNote && <Button theme={theme} variant="ghost" size="sm" icon="FileText"
        label="填入处理意见" disabled={disabled} onPress={() => onFillNote(note)} />}
      {alternatives.length > 0 && <Button theme={theme} variant="ghost" size="sm"
        icon={expanded ? "ChevronUp" : "ChevronDown"} expanded={expanded}
        label={expanded ? "收起其他方案" : `其他方案（${alternatives.length}）`}
        onPress={() => setExpandedKey(expanded ? null : requestKey)} />}
    </View>
    {expanded && alternatives.map(option => (
      <View key={option.action} style={{ gap: space.xs, alignItems: "flex-start", paddingTop: space.sm }}>
        <FactoryText theme={theme} kind="small" selectable>{option.reason}</FactoryText>
        {option.note && onFillNote && <FactoryText theme={theme} kind="small" tone="muted" selectable>
          内部处理意见 · {option.note}
        </FactoryText>}
        {applyButton(option.operation, option.note)}
      </View>
    ))}
  </Card>;
}
