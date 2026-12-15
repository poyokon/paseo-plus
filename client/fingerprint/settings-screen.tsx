import { SettingsPage, SettingsFeedback } from "../ui/settings-page";
import { Button, Notice } from "../ui/primitives";
import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  DEFAULT_FINGERPRINT_SETTINGS,
  fingerprintSettings,
  resetFingerprintBaselineRpc,
  type FingerprintPillMode,
  type FingerprintSettingsValues,
} from "../../shared/fingerprint";

const PILL_MODE_OPTIONS: readonly { value: FingerprintPillMode; label: string }[] = [
  { value: "mismatch", label: "仅记录差异或切模型时显示（推荐）" },
  { value: "always", label: "所有活跃会话均显示" },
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
    if (settings.status !== "ready" || saving) return;
    setDraft(next);
    setSaving(true);
    try {
      const ok = await settings.save(next, settings.revision);
      if (!ok) {
        setDraft(settings.values);
        toast.error("设置已被其他窗口更新，请重试");
      }
    } catch (error) {
      setDraft(settings.values);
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

  if (settings.status !== "ready") return <SettingsPage theme={theme} layout={layout}>
    <SettingsFeedback theme={theme} source={settings} />
  </SettingsPage>;

  return (
    <SettingsPage theme={theme} layout={layout}>
      {settings.saveError && <Notice theme={theme} tone="danger" message={settings.saveError}>
        <Button theme={theme} label="重新加载" onPress={() => void settings.reload()} />
      </Notice>}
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
              本地记录无法证明服务端实际使用的模型。
            </Text>
            <Text style={[styles.mutedText, { color: colors.foregroundMuted }]}>
              核对本轮预期模型、Paseo 快照、运行时模型与本机原生日志实录，以及会话中途切模型轨迹。
            </Text>
            <Text style={[styles.mutedText, { color: colors.foregroundMuted }]}>
              按「Provider × 声明模型 × 推理档 × 测量口径」维护 14 天动力学分位数，仅供详情面板中性对照，不触发异常告警。
            </Text>
            <Text style={[styles.mutedText, { color: colors.foregroundMuted }]}>
              仅在 ~/.paseo-plus/session-fingerprint.json 保存数值统计摘要，不落盘任何对话原文。
            </Text>
            <View style={styles.actions}>
              <Button theme={theme} variant={confirmReset ? "danger" : "secondary"}
                disabled={resetting} onPress={() => void handleResetBaseline()}
                label={resetting ? "清空中…" : confirmReset ? "再次点击确认清空基线" : "清空 14 天参考基线"} />
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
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
});
