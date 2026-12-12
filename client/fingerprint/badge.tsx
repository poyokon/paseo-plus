import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ComponentProps } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { FingerprintStatus } from "../../shared/fingerprint";
import { withAlpha } from "../live-speed/format";

type IconName = NonNullable<ComponentProps<typeof Icon>["name"]>;

export interface FingerprintStatusMeta {
  label: string;
  shortLabel: string;
  pillLabel: string;
  icon: IconName;
}

export interface FingerprintStatusPresentation extends FingerprintStatusMeta {
  color: string;
  background: string;
  border: string;
}

export function fingerprintStatusMeta(status: FingerprintStatus): FingerprintStatusMeta {
  switch (status) {
    case "consistent":
      return {
        label: "记录一致",
        shortLabel: "一致",
        pillLabel: "指纹一致",
        icon: "Check",
      };
    case "mismatch":
      return {
        label: "记录有差异",
        shortLabel: "差异",
        pillLabel: "模型差异",
        icon: "TriangleAlert",
      };
    case "switched":
      return {
        label: "中途切模型",
        shortLabel: "已切换",
        pillLabel: "模型切换",
        icon: "Repeat2",
      };
    case "insufficient":
    default:
      return {
        label: "证据不足",
        shortLabel: "待核对",
        pillLabel: "待核对",
        icon: "Clock",
      };
  }
}

export function fingerprintPresentation(
  status: FingerprintStatus,
  theme: PluginTheme,
): FingerprintStatusPresentation {
  const { colors } = theme;
  const meta = fingerprintStatusMeta(status);
  switch (status) {
    case "consistent":
      return {
        ...meta,
        color: colors.statusSuccess,
        background: withAlpha(colors.statusSuccess, 0.12),
        border: withAlpha(colors.statusSuccess, 0.32),
      };
    case "mismatch":
      return {
        ...meta,
        color: colors.statusDanger,
        background: withAlpha(colors.statusDanger, 0.14),
        border: withAlpha(colors.statusDanger, 0.4),
      };
    case "switched":
      return {
        ...meta,
        color: colors.statusWarning,
        background: withAlpha(colors.statusWarning, 0.14),
        border: withAlpha(colors.statusWarning, 0.4),
      };
    case "insufficient":
    default:
      return {
        ...meta,
        color: colors.foregroundMuted,
        background: withAlpha(colors.foregroundMuted, 0.12),
        border: colors.border,
      };
  }
}

export function FingerprintStatusBadge({
  status,
  theme,
  compact = false,
}: {
  status: FingerprintStatus;
  theme: PluginTheme;
  compact?: boolean;
}) {
  const meta = fingerprintPresentation(status, theme);
  return (
    <View
      style={[
        styles.badge,
        compact && styles.compactBadge,
        {
          backgroundColor: meta.background,
          borderColor: meta.border,
        },
      ]}
    >
      <Icon name={meta.icon} size={compact ? 10 : 12} color={meta.color} />
      <Text
        numberOfLines={1}
        style={[
          compact ? styles.compactText : styles.text,
          { color: meta.color },
        ]}
      >
        {compact ? meta.shortLabel : meta.label}
      </Text>
    </View>
  );
}

export function formatStamp(ms: number | null): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

export function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function formatRateVal(tps: number | null): string {
  if (tps === null) return "—";
  return `${tps.toFixed(1)} tok/s`;
}

const styles = StyleSheet.create({
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    alignSelf: "flex-start",
  },
  compactBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    gap: 3,
  },
  text: {
    fontSize: 11,
    fontWeight: "600",
  },
  compactText: {
    fontSize: 10,
    fontWeight: "600",
  },
});
