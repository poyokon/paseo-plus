import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  DEFAULT_FINGERPRINT_SETTINGS,
  fingerprintSettings,
  resetFingerprintBaselineRpc,
  type FingerprintPillMode,
  type FingerprintSettingsValues,
} from "../../shared/fingerprint";

const PILL_MODE_OPTIONS: readonly { value: FingerprintPillMode; label: string }[] = [
  { value: "mismatch", label: "仅记录差异或切模型时显示（推荐）" },
  { value: "always", label: "所有活跃会话常驻极简胶囊" },
  { value: "off", label: "关闭胶囊（仅通过详情面板与大盘查看）" },
];

export function FingerprintSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(fingerprintSettings);
  const resetBaseline = useRpc(resetFingerprintBaselineRpc);
  const toast = useToast();

  const [draft, setDraft] = useState<FingerprintSettingsValues>(DEFAULT_FINGERPRINT_SETTINGS);
  const [syncedRev, setSyncedRev] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  if (settings.status === "ready" && syncedRev !== settings.revision) {
    setSyncedRev(settings.revision);
    setDraft(settings.values);
  }

  const { colors } = theme;

  const commit = async (next: FingerprintSettingsValues) => {
    setDraft(next);
    if (settings.status !== "ready") return;
    setSaving(true);
    try {
      const ok = await settings.save(next, settings.revision);
      if (!ok) {
        toast.error("设置已被其他窗口更新，请重试");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存会话指纹设置失败");
    } finally {
      setSaving(false);
    }
  };

  const handleResetBaseline = async () => {
    if (!confirmReset) {
      setConfirmReset(true);
      setTimeout(() => setConfirmReset(false), 3_500);
      return;
    }
    setConfirmReset(false);
    setResetting(true);
    try {
      await resetBaseline({});
      toast.show("已清空 14 天动力学参考基线", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "清空基线失败");
    } finally {
      setResetting(false);
    }
  };

  if (settings.status === "loading") {
    return (
      <View style={[styles.center, { backgroundColor: colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 16,
        maxWidth: 720,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <SettingsSection title="会话指纹显示">
        <SettingsCard>
          <SettingsSelect
            label="输入区胶囊策略"
            hint="默认仅在三方记录冲突或中途切模型时显示，避免与提示词书签及 Next Prompt 胶囊挤压输入区。"
            value={draft.pillMode}
            options={PILL_MODE_OPTIONS}
            disabled={saving}
            onValueChange={(pillMode) => void commit({ ...draft, pillMode })}
          />
          <SettingsSwitch
            label="速度大盘显示状态徽标"
            hint="在「Token 与速度」大盘的活跃会话行末显示会话指纹核对徽标。"
            value={draft.showDashboardBadges}
            disabled={saving}
            onValueChange={(showDashboardBadges) => void commit({ ...draft, showDashboardBadges })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="核对口径与基线管理">
        <SettingsCard>
          <View style={styles.infoBox}>
            <Text style={[styles.infoText, { color: colors.foreground }]}>
              核心算法采用纯 TypeScript 实现：
            </Text>
            <Text style={[styles.mutedText, { color: colors.foregroundMuted }]}>
              1. 硬证据层：核对本轮预期模型、Paseo 快照、运行时模型与本机原生日志实录，以及会话中途切模型轨迹。
            </Text>
            <Text style={[styles.mutedText, { color: colors.foregroundMuted }]}>
              2. 软观测层：按「Provider × 声明模型 × 推理档 × 测量口径」维护 14 天动力学分位数，仅供详情面板中性对照，不触发异常告警。
            </Text>
            <Text style={[styles.mutedText, { color: colors.foregroundMuted }]}>
              3. 隐私边界：仅在 ~/.paseo-plus/session-fingerprint.json 保存数值统计摘要，不落盘任何对话原文。
            </Text>
            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                disabled={resetting}
                onPress={() => void handleResetBaseline()}
                style={({ pressed }) => [
                  styles.resetBtn,
                  {
                    borderColor: confirmReset ? colors.statusDanger : colors.border,
                    backgroundColor: colors.surface0,
                    opacity: pressed || resetting ? 0.65 : 1,
                  },
                ]}
              >
                <Icon
                  name={confirmReset ? "TriangleAlert" : "RotateCcw"}
                  size={13}
                  color={confirmReset ? colors.statusDanger : colors.foreground}
                />
                <Text
                  style={[
                    styles.resetText,
                    { color: confirmReset ? colors.statusDanger : colors.foreground },
                  ]}
                >
                  {resetting ? "清空中…" : confirmReset ? "再次点击确认清空基线" : "清空 14 天动力学基线"}
                </Text>
              </Pressable>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  infoBox: {
    padding: 14,
    gap: 8,
  },
  infoText: {
    fontSize: 13,
    fontWeight: "600",
  },
  mutedText: {
    fontSize: 12,
    lineHeight: 18,
  },
  actions: {
    flexDirection: "row",
    paddingTop: 6,
  },
  resetBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  resetText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
