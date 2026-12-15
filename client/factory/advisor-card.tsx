import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import {
  factoryAdviseRpc,
  factorySettings,
  FactorySettingsSchema,
  type FactoryAdvisoryAction,
  type FactoryRun,
} from "../../shared/factory";
import {
  FactoryButton,
  FactoryGhostButton,
  FactoryTag,
  FactoryText,
  factoryStyles,
  type FactoryTheme,
} from "./ui";

const DEFAULT_SETTINGS = FactorySettingsSchema.parse({});

export function FactoryAdvisorCard({
  theme,
  compact,
  run,
  targetKey,
  workspaceArchived = false,
  disabled,
  onApply,
  onFillNote,
}: {
  theme: FactoryTheme;
  compact: boolean;
  run: FactoryRun;
  targetKey: string;
  workspaceArchived?: boolean;
  disabled: boolean;
  onApply(action: FactoryAdvisoryAction, note?: string | null): void;
  onFillNote?(note: string): void;
}) {
  const settingsState = useSettings(factorySettings);
  const values = settingsState.status === "ready" ? settingsState.values : DEFAULT_SETTINGS;
  const advise = useRpc(factoryAdviseRpc);
  const tone = values.advisorTone;
  const imperial = tone === "imperial";
  const requestKey = `${run.id}:${run.revision}:${targetKey}:${tone}:${workspaceArchived ? 1 : 0}`;
  const [manualKey, setManualKey] = useState<string | null>(null);
  const [refreshState, setRefreshState] = useState<{ key: string; nonce: number }>({ key: "", nonce: 0 });
  const [altState, setAltState] = useState<{ key: string; open: boolean }>({ key: "", open: false });

  const refreshNonce = refreshState.key === requestKey ? refreshState.nonce : 0;
  const showAlternatives = altState.key === requestKey && altState.open;
  const shouldFetch = values.advisorEnabled && (values.advisorAutoTrigger || manualKey === requestKey);

  const query = useQuery({
    queryKey: ["factory-advisor", requestKey, refreshNonce],
    queryFn: shouldFetch
      ? () => advise({
          runId: run.id,
          targetKey,
          force: refreshNonce > 0,
          workspaceArchived,
        })
      : skipToken,
    staleTime: Infinity,
    retry: false,
  });

  if (!values.advisorEnabled) return null;

  if (!shouldFetch) {
    return (
      <View style={factoryStyles.row}>
        <FactoryGhostButton
          theme={theme}
          icon="Sparkles"
          tone="warning"
          label={imperial ? "宣辅政太监拟票" : "生成决策建议"}
          disabled={disabled}
          onPress={() => setManualKey(requestKey)}
        />
      </View>
    );
  }

  const loading = query.isPending || query.isFetching;
  const advisory = query.data?.advisory ?? null;
  const errorText = query.isError ? (query.error instanceof Error ? query.error.message : "票拟生成失败") : null;

  function triggerRefresh() {
    setManualKey(requestKey);
    setRefreshState({ key: requestKey, nonce: refreshNonce + 1 });
  }

  return (
    <View style={{
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderLeftColor: theme.colors.statusWarning,
      borderWidth: 1,
      borderLeftWidth: 3,
      borderRadius: 10,
      padding: compact ? 10 : 12,
      gap: 8,
    }}>
      <View style={[factoryStyles.row, { justifyContent: "space-between" }]}>
        <View style={factoryStyles.row}>
          <FactoryTag
            theme={theme}
            label={imperial ? "司礼监票拟" : "参谋建议"}
            icon="Sparkles"
            tone="warning"
          />
          {advisory?.source === "fallback" && (
            <FactoryTag theme={theme} label={imperial ? "规则拟票" : "规则兜底"} tone="muted" />
          )}
        </View>
        {!loading && (
          <FactoryGhostButton
            theme={theme}
            icon="RefreshCw"
            label={imperial ? "重拟" : "重新生成"}
            disabled={disabled}
            onPress={triggerRefresh}
          />
        )}
      </View>

      {loading ? (
        <FactoryText theme={theme} kind="small" tone="muted">
          {imperial ? "司礼监正在审阅卷宗拟票，稍候呈报…" : "正在分析案卷并生成决策建议…"}
        </FactoryText>
      ) : errorText ? (
        <View style={factoryStyles.row}>
          <FactoryText theme={theme} kind="small" tone="warning">
            {imperial ? `拟票暂未呈送（${errorText}）` : `建议暂不可用（${errorText}）`}
          </FactoryText>
          <FactoryGhostButton theme={theme} icon="RefreshCw" label="重试" disabled={disabled} onPress={triggerRefresh} />
        </View>
      ) : advisory ? (
        <View style={{ gap: 8 }}>
          <FactoryText theme={theme}>{advisory.verdict}</FactoryText>
          <FactoryText theme={theme} kind="small" tone="muted">
            {`${imperial ? "臣拟" : "建议"}：${advisory.recommendedLabel} · ${advisory.reason}`}
          </FactoryText>
          {advisory.suggestedNote ? (
            <View style={{
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
              borderLeftColor: theme.colors.accent,
              borderWidth: 1,
              borderLeftWidth: 2,
              borderRadius: 8,
              padding: compact ? 8 : 10,
              gap: 4,
            }}>
              <FactoryText theme={theme} kind="small" tone="muted">
                {imperial ? "拟定朱批" : "建议附加说明"}
              </FactoryText>
              <FactoryText theme={theme} kind="small" selectable>{advisory.suggestedNote}</FactoryText>
            </View>
          ) : null}
          {advisory.risk ? (
            <FactoryText theme={theme} kind="small" tone="warning">
              {`${imperial ? "留神" : "风险"}：${advisory.risk}`}
            </FactoryText>
          ) : null}
          <View style={factoryStyles.row}>
            <FactoryButton
              theme={theme}
              size="sm"
              variant="primary"
              icon="CheckCircle2"
              disabled={disabled}
              label={`${imperial ? "依拟批红" : "采纳"} · ${advisory.recommendedLabel}`}
              onPress={() => onApply(advisory.recommendedAction, advisory.suggestedNote)}
            />
            {advisory.suggestedNote && onFillNote ? (
              <FactoryGhostButton
                theme={theme}
                icon="FileText"
                disabled={disabled}
                label={imperial ? "填入朱批微调" : "填入备注编辑"}
                onPress={() => onFillNote(advisory.suggestedNote!)}
              />
            ) : null}
            {advisory.alternatives.length > 0 && (
              <FactoryGhostButton
                theme={theme}
                icon={showAlternatives ? "ChevronUp" : "ChevronDown"}
                active={showAlternatives}
                label={imperial ? `备选票签（${advisory.alternatives.length}）` : `其他方案（${advisory.alternatives.length}）`}
                onPress={() => setAltState({ key: requestKey, open: !showAlternatives })}
              />
            )}
          </View>
          {showAlternatives && advisory.alternatives.length > 0 && (
            <View style={{ gap: 6 }}>
              {advisory.alternatives.map(option => (
                <View key={option.action} style={{
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: compact ? 8 : 10,
                  gap: 6,
                }}>
                  <View style={[factoryStyles.row, { justifyContent: "space-between" }]}>
                    <FactoryText theme={theme} kind="small">{option.label}</FactoryText>
                    <FactoryGhostButton
                      theme={theme}
                      icon="CheckCircle2"
                      disabled={disabled}
                      label={imperial ? "改用此票" : "采用此项"}
                      onPress={() => onApply(option.action, option.note)}
                    />
                  </View>
                  <FactoryText theme={theme} kind="small" tone="muted">{option.reason}</FactoryText>
                </View>
              ))}
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
