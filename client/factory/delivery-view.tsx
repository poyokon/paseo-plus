import { useState } from "react";
import { View } from "react-native";
import { FACTORY_ROLE_LABELS, FACTORY_STAGE_META, type FactoryRun } from "../../shared/factory";
import { issueReport } from "../../shared/factory-report";
import { deliveryEvidence } from "./overview-model";
import {
  FactoryFactRow, FactoryFormattedText, FactoryGhostButton, FactoryLink,
  factoryStyles, FactoryTag, FactoryText, type FactoryTheme,
} from "./ui";

export function FactoryDeliveryView({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
  const [showHistoricalGaps, setShowHistoricalGaps] = useState(false);
  const data = deliveryEvidence(run);
  const issue = run.reworkCount ? issueReport(run) : null;
  const stageArtifacts = run.stages.filter(stage =>
    stage.summary ||
    stage.error ||
    stage.artifacts.changedFiles.length > 0 ||
    stage.artifacts.verificationCommands.length > 0 ||
    stage.artifacts.commitSha,
  );
  const summaryFacts = [
    { label: data.conclusion },
    { label: `${data.files.length} 个文件` },
    { label: `${data.checks.length} 条测试命令` },
    ...(run.reworkCount > 0 ? [{ label: `返工 ${run.reworkCount} 轮`, tone: "warning" as const }] : []),
  ];

  return (
    <View style={factoryStyles.stack}>
      <View style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 14,
        gap: 10,
      }}>
        <View style={[factoryStyles.row, { justifyContent: "space-between" }]}>
          <View style={factoryStyles.row}>
            <FactoryTag theme={theme} label={data.verification} tone={data.verified ? "success" : "warning"} />
            <FactoryFactRow theme={theme} items={summaryFacts} />
          </View>
          {(run.issueUrl || run.prUrl || run.reviewUrl) && (
            <View style={factoryStyles.row}>
              {run.issueUrl && <FactoryLink theme={theme} label="Issue" url={run.issueUrl} />}
              {run.prUrl && <FactoryLink theme={theme} label="PR" url={run.prUrl} />}
              {run.reviewUrl && <FactoryLink theme={theme} label="评审" url={run.reviewUrl} />}
            </View>
          )}
        </View>
        {data.caveats.length > 0 && (
          <FactoryText theme={theme} kind="small" tone="warning">
            需核对 · {data.caveats.join("。")}
          </FactoryText>
        )}
        {issue && (
          <FactoryText theme={theme} kind="small" tone="muted">
            返工 {run.reworkCount} 轮 · {issue.summary}
          </FactoryText>
        )}
        {data.returns.length > 0 && (
          <FactoryText theme={theme} kind="small" tone="muted" lines={3}>
            最近一次打回 · {data.returns.at(-1)?.detail}
          </FactoryText>
        )}
      </View>

      <View style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 14,
        gap: 8,
      }}>
        <FactoryText theme={theme} kind="title">交付报告</FactoryText>
        {run.deliveryReport?.trim()
          ? <FactoryFormattedText theme={theme} text={run.deliveryReport} boxed />
          : <FactoryText theme={theme} tone="muted">尚无交付报告。</FactoryText>}
      </View>

      <View style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 14,
        gap: 8,
      }}>
        <FactoryText theme={theme} kind="title">验收标准</FactoryText>
        <FactoryFormattedText
          theme={theme}
          text={run.acceptanceCriteria.length
            ? run.acceptanceCriteria.map((item, index) => `${index + 1}. ${item}`).join("\n")
            : run.requirement}
          boxed
        />
      </View>

      {issue && (
        <View style={{
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 14,
          gap: 8,
        }}>
          <FactoryText theme={theme} kind="title">返工收敛记录</FactoryText>
          <FactoryFormattedText theme={theme} text={issue.text} kind="small" boxed />
        </View>
      )}

      {stageArtifacts.length > 0 && (
        <View style={{
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 14,
          gap: 10,
        }}>
          <FactoryText theme={theme} kind="title">阶段产物与验证</FactoryText>
          {stageArtifacts.map(stage => {
            const lines = [
              stage.summary,
              stage.error,
              stage.artifacts.commitSha ? `Commit · ${stage.artifacts.commitSha}` : "",
              ...stage.artifacts.changedFiles.map(file => `文件 · ${file}`),
              ...stage.artifacts.verificationCommands.map(command => `验证 · ${command}`),
            ].filter(Boolean).join("\n");
            return (
              <View
                key={stage.id}
                style={{
                  borderTopWidth: 1,
                  borderTopColor: theme.colors.border,
                  paddingTop: 10,
                  gap: 6,
                }}
              >
                <FactoryText theme={theme} kind="small" tone="muted">
                  {stage.title} · {FACTORY_ROLE_LABELS[stage.role]} · {stage.profileName || "执行者未知"}
                </FactoryText>
                <FactoryText theme={theme} kind="small" selectable>{lines}</FactoryText>
              </View>
            );
          })}
        </View>
      )}

      {data.historicalGaps.length > 0 && (
        <View style={{ gap: 8 }}>
          <View style={factoryStyles.row}>
            <FactoryGhostButton
              theme={theme}
              icon={showHistoricalGaps ? "ChevronUp" : "ChevronDown"}
              active={showHistoricalGaps}
              label={showHistoricalGaps ? "收起历史例外" : `历史例外（${data.historicalGaps.length}）`}
              onPress={() => setShowHistoricalGaps(!showHistoricalGaps)}
            />
          </View>
          {showHistoricalGaps && (
            <View style={{
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 6,
            }}>
              <FactoryText theme={theme} kind="small" tone="muted">历史例外 · 不代表当前仍受阻</FactoryText>
              <FactoryText theme={theme} kind="small" selectable>
                {data.historicalGaps.map(entry => `${entry.at} · ${FACTORY_STAGE_META[entry.stageId].title} · ${entry.detail}`).join("\n")}
              </FactoryText>
            </View>
          )}
        </View>
      )}
    </View>
  );
}
