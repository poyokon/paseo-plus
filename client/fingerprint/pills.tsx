import { Button } from "../ui/primitives";
import { space, radius, font } from "../ui/tokens";
import { settingsRpc } from "@getpaseo/plugin";
import {
  type PluginButton,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useRpc,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import {
  DEFAULT_FINGERPRINT_SETTINGS,
  FINGERPRINT_PANEL_ID,
  FINGERPRINT_PILL_ID,
  FINGERPRINT_SETTINGS_ID,
  fingerprintSettingsSchema,
  readFingerprintDetailRpc,
  type FingerprintPillMode,
  type SessionFingerprintDetail,
  type SessionFingerprintSummary,
} from "../../shared/fingerprint";
import {
  FingerprintStatusBadge,
  fingerprintStatusMeta,
  formatMs,
  formatRateVal,
  formatStamp,
} from "./badge";
import {
  getAllFingerprintSummaries,
  subscribeFingerprintStore,
  useFingerprintSummary,
} from "./store";

interface PillEntry {
  workspaceId: string;
  registration: PluginButtonRegistration | null;
  PopoverContent: ComponentType<PluginButtonContentProps>;
}

function shouldShowPill(summary: SessionFingerprintSummary, mode: FingerprintPillMode): boolean {
  if (mode === "off") return false;
  if (mode === "always") return true;
  return summary.status === "mismatch" || summary.status === "switched";
}

function createPopoverComponent(
  client: PluginClientContext,
  agentId: string,
  workspaceId: string,
): ComponentType<PluginButtonContentProps> {
  return function FingerprintPopover({ theme, close }: PluginButtonContentProps) {
    const summary = useFingerprintSummary(agentId);
    const readDetail = useRpc(readFingerprintDetailRpc);
    const [detail, setDetail] = useState<SessionFingerprintDetail | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
      let alive = true;
      setLoading(true);
      void readDetail({ agentId })
        .then((next) => {
          if (alive) setDetail(next);
        })
        .catch(() => {})
        .finally(() => {
          if (alive) setLoading(false);
        });
      return () => {
        alive = false;
      };
    }, [readDetail, summary?.updatedAt]);

    const current = detail ?? summary ?? null;
    const { colors } = theme;
    const dynamics = detail?.dynamics ?? null;
    const baseline = dynamics?.baseline ?? null;

    const openPanel = () => {
      close();
      try {
        client
          .workspaceLayout(workspaceId)
          .open({ panelId: FINGERPRINT_PANEL_ID, params: { agentId } }, { placement: { type: "beside" } });
      } catch {
      }
    };

    return (
      <ScrollView style={{ maxHeight: 420, backgroundColor: colors.surface1 }} contentContainerStyle={styles.popover}>
        {current ? (
          <>
            <View style={styles.headerRow}>
              <FingerprintStatusBadge status={current.status} theme={theme} />
              <Text style={[styles.stamp, { color: colors.foregroundMuted }]}>
                {formatStamp(current.logObservedAt ?? current.updatedAt)}
              </Text>
            </View>
            <Text style={[styles.reason, { color: colors.foreground }]}>{current.reason}</Text>

            <View style={[styles.box, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
              <View style={styles.kvRow}>
                <Text style={[styles.kvLabel, { color: colors.foregroundMuted }]}>本轮预期</Text>
                <Text selectable style={[styles.kvValue, { color: colors.foreground }]}>
                  {current.expectedModel ?? "—"}
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={[styles.kvLabel, { color: colors.foregroundMuted }]}>Paseo 快照</Text>
                <Text selectable style={[styles.kvValue, { color: colors.foreground }]}>
                  {current.snapshotModel ?? "—"}
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={[styles.kvLabel, { color: colors.foregroundMuted }]}>运行时上报</Text>
                <Text selectable style={[styles.kvValue, { color: colors.foreground }]}>
                  {current.runtimeModel ?? "—"}
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={[styles.kvLabel, { color: colors.foregroundMuted }]}>原生日志</Text>
                <Text selectable style={[styles.kvValue, { color: colors.foreground }]}>
                  {current.logModel ?? "未匹配"}
                </Text>
              </View>
            </View>

            {current.observedModels.length > 1 && (
              <Text style={[styles.trail, { color: colors.statusWarning }]}>
                轨迹：{current.observedModels.join(" → ")}
              </Text>
            )}

            {loading && !detail ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[styles.hint, { color: colors.foregroundMuted }]}>读取动力学参考…</Text>
              </View>
            ) : dynamics ? (
              <View style={[styles.box, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
                <Text style={[styles.hintBold, { color: colors.foregroundMuted }]}>
                  动力学参考（{dynamics.source === "native-log" ? "原生日志" : "实时流"} · 仅观测）
                </Text>
                <Text style={[styles.kvValueLeft, { color: colors.foreground }]}>
                  速率 {formatRateVal(dynamics.decodeTokPerSec)}
                  {dynamics.firstTextMs !== null ? ` · 首字 ${formatMs(dynamics.firstTextMs)}` : ""}
                </Text>
                <Text style={[styles.hint, { color: colors.foregroundMuted }]}>
                  {baseline && baseline.scope !== "none"
                    ? `14天基线 P25–P75：${formatRateVal(baseline.decodeP25)} – ${formatRateVal(baseline.decodeP75)}（${baseline.sampleCount} 样本）`
                    : baseline?.note ?? "历史基线样本积累中"}
                </Text>
              </View>
            ) : null}

            <Button theme={theme} label="查看完整指纹" icon="Gauge" onPress={openPanel} />
          </>
        ) : (
          <Text style={[styles.hint, { color: colors.foregroundMuted }]}>暂无此会话的指纹数据。</Text>
        )}
      </ScrollView>
    );
  };
}

export function mountFingerprintPills(client: PluginClientContext): () => void {
  const entries = new Map<string, PillEntry>();
  const settingsContract = settingsRpc(FINGERPRINT_SETTINGS_ID);
  let pillMode: FingerprintPillMode = DEFAULT_FINGERPRINT_SETTINGS.pillMode;
  let disposed = false;

  const removePill = (agentId: string): void => {
    const entry = entries.get(agentId);
    if (!entry) return;
    entry.registration?.remove();
    entries.delete(agentId);
  };

  const syncSummary = (summary: SessionFingerprintSummary): void => {
    if (disposed || !summary.workspaceId || !shouldShowPill(summary, pillMode)) {
      removePill(summary.agentId);
      return;
    }

    let entry = entries.get(summary.agentId);
    if (entry && entry.workspaceId !== summary.workspaceId) {
      removePill(summary.agentId);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        workspaceId: summary.workspaceId,
        registration: null,
        PopoverContent: createPopoverComponent(client, summary.agentId, summary.workspaceId),
      };
      entries.set(summary.agentId, entry);
    }

    const presentation = fingerprintStatusMeta(summary.status);

    const button: PluginButton = {
      title: `会话指纹：${presentation.label}`,
      label: presentation.pillLabel,
      icon: presentation.icon,
      disabled: false,
      behavior: {
        kind: "popover",
        Content: entry.PopoverContent,
      },
    };

    if (entry.registration) {
      entry.registration.update(button);
    } else {
      entry.registration = client.addComposerPill({
        id: FINGERPRINT_PILL_ID,
        workspaceId: summary.workspaceId,
        agentId: summary.agentId,
        button,
      });
    }
  };

  const syncAll = (): void => {
    if (disposed) return;
    const list = getAllFingerprintSummaries();
    const active = new Set<string>();
    for (const item of list) active.add(item.agentId);
    for (const agentId of Array.from(entries.keys())) {
      if (!active.has(agentId)) removePill(agentId);
    }
    for (const item of list) syncSummary(item);
  };

  const refreshSettings = async () => {
    try {
      const result = await client.rpc(settingsContract.read, {});
      if (disposed || result.status !== "ready") return;
      const parsed = fingerprintSettingsSchema.safeParse(result.values);
      if (parsed.success && parsed.data.pillMode !== pillMode) {
        pillMode = parsed.data.pillMode;
        syncAll();
      }
    } catch {
      // Keep current/default setting if read fails transiently.
    }
  };

  void refreshSettings();

  const settingsEvents = client.paseo.observeEvents(["status.plugin_settings_changed"]);
  void settingsEvents.ready.catch(() => undefined);
  const stopObservingSettings = settingsEvents.subscribe({
    snapshot: () => undefined,
    update: (message) => {
      if (
        message.type === "status" &&
        message.payload.status === "plugin_settings_changed" &&
        message.payload.settingsId === FINGERPRINT_SETTINGS_ID
      ) {
        void refreshSettings();
      }
    },
  });
  const releaseSettingsEvents = () => {
    void settingsEvents.release().catch(() => undefined);
  };

  const unsubStore = subscribeFingerprintStore(syncAll);
  syncAll();

  return () => {
    disposed = true;
    unsubStore();
    stopObservingSettings?.();
    releaseSettingsEvents?.();
    for (const agentId of Array.from(entries.keys())) {
      removePill(agentId);
    }
  };
}

const styles = StyleSheet.create({
  popover: {
    width: 360,
    maxWidth: "100%",
    padding: 12,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  stamp: {
    fontSize: font.small,
    fontVariant: ["tabular-nums"],
  },
  reason: {
    fontSize: 12,
    lineHeight: 17,
  },
  box: {
    borderRadius: radius.medium,
    borderWidth: 0,
    padding: 9,
    gap: 5,
  },
  kvRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: space.sm,
  },
  kvLabel: {
    fontSize: font.small,
  },
  kvValue: {
    fontSize: font.small,
    fontWeight: "600",
    flex: 1,
    textAlign: "right",
  },
  kvValueLeft: {
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  trail: {
    fontSize: font.small,
    fontWeight: "600",
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  hintBold: {
    fontSize: font.small,
    fontWeight: "600",
  },
  hint: {
    fontSize: font.small,
    lineHeight: 16,
  },
});
