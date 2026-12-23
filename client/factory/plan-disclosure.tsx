import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FactoryRun } from "../../shared/factory";
import { Icon } from "@getpaseo/plugin/client/ui";
import { alphaHex, createUiTokens, readableTextColor, font, radius, space, stroke } from "../ui/tokens";
import { CompactProgressBar } from "./session-detail";

export function FactoryPlanDisclosure({ theme, run, view = "full", summaryVisible = false }: {
  view?: "full" | "conversation-list" | "details";
  summaryVisible?: boolean;
  theme: PluginHostProps["theme"];
  run: Pick<FactoryRun, "plan" | "phase" | "status"> & { activeSlot?: FactoryRun["activeSlot"] };
}) {
  const { plan } = run;
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const t = createUiTokens(theme);
  const compact = view === "conversation-list";
  const connector = alphaHex(t.muted, 0.42);
  const linkColor = readableTextColor(t.info, t.surface0, t.surface1);
  const items = plan?.items ?? [];
  const isTerminal = run.phase === "done" || run.phase === "canceled" || run.status === "done" || run.status === "canceled";
  const inBuild = run.phase === "build" && run.activeSlot !== "reviewer" && !isTerminal;
  const verified = items.filter(item => item.state === "verified").length;
  const developed = items.filter(item => item.state === "ready" || item.state === "verified").length;
  const showDeveloped = inBuild && developed > verified;
  const remainingDeveloped = items.length - developed;
  const remainingVerified = items.length - verified;
  const progressLabel = showDeveloped
    ? verified > 0
      ? `已开发 ${developed}/${items.length} · 已验收 ${verified} · 剩余 ${remainingDeveloped} 项`
      : `已开发 ${developed}/${items.length} · 剩余 ${remainingDeveloped} 项`
    : `已验收 ${verified}/${items.length} · 剩余 ${remainingVerified} 项`;
  const badgeText = showDeveloped ? `已开发 ${developed}/${items.length}` : `${verified}/${items.length}`;
  const badgeBase = showDeveloped ? t.statusInfo : t.success;
  const badgeColor = readableTextColor(badgeBase, t.surface0, t.surface1);
  const visible = !compact && collapsed ? items.filter(item => item.state !== "verified") : items;
  const current = inBuild && run.status === "running"
    ? items.find(item => item.state === "pending") : undefined;
  const body = { color: t.foreground, fontSize: font.body, lineHeight: 21 };
  const caption = { color: t.muted, fontSize: font.small, lineHeight: 18 };
  const timeline = view !== "details" && plan && items.length > 0 ? (
    <View style={{ gap: space.sm }}>
      <View>
        {visible.map((item, index) => {
          const active = item === current;
          const accepted = item.state === "verified";
          const ready = item.state === "ready";
          const developedItem = ready && inBuild;
          const detail = item.detail?.trim();
          const label = accepted ? "已验收" : developedItem ? "已开发" : ready ? "待复核" : active ? "当前" : "未开始";
          const color = accepted ? t.success : developedItem ? t.statusInfo : ready ? t.warning : active ? t.accent : t.muted;
          const line = compact && accepted ? t.success : connector;
          const icon = accepted ? "CheckCircle2" : developedItem ? "Check" : ready ? "Clock" : active ? "CircleDot" : "Circle";
          return (
            <View key={item.id} style={{ flexDirection: "row", gap: space.sm, paddingHorizontal: space.sm,
              borderRadius: radius.medium, backgroundColor: active ? t.accentSoft : "transparent" }}>
              <View style={{ width: 18, alignItems: "center" }}>
                <View style={{ width: stroke.thin, height: space.sm + (compact && accepted ? 2 : 1),
                  backgroundColor: !index ? "transparent" : compact && visible[index - 1]?.state === "verified" ? t.success : connector }} />
                <Icon name={icon} size={compact ? 18 : 16} color={color} />
                {index < visible.length - 1 ? <View style={{ width: stroke.thin, flex: 1, backgroundColor: line }} /> : null}
              </View>
              <View style={{ flex: 1, minWidth: 0, paddingVertical: space.sm }}>
                {!compact || !accepted ? <Text style={{ ...caption, fontWeight: "600", color: readableTextColor(color, t.surface0, t.surface1) }}>
                  {`${item.id} · ${label}`}
                </Text> : null}
                <Text selectable accessibilityLabel={compact && accepted ? `${item.id} · ${label} · ${item.criterion}` : undefined}
                  style={{ ...body, color: active || ready || accepted && compact ? t.foreground : t.muted, fontWeight: active ? "600" : "400" }}>
                  {item.criterion}
                </Text>
                {developedItem && detail ? (
                  <Text selectable numberOfLines={compact ? 2 : 3} style={{ ...caption, marginTop: 2 }}>
                    {detail}
                  </Text>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
      {!compact || plan.nonGoals?.length ? <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, padding: space.sm,
        borderRadius: radius.medium, backgroundColor: t.tint(t.muted) }}>
        <View style={{ width: 18, alignItems: "center", paddingTop: 2 }}>
          <Icon name="Lock" size={14} color={t.muted} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ ...caption, fontWeight: "600" }}>排除项</Text>
          <Text selectable style={{ ...body, color: t.muted }}>{plan.nonGoals?.join("、") || "无"}</Text>
        </View>
      </View> : null}
    </View>
  ) : null;
  if (compact) {
    if (!timeline) return null;
    return (
      <View style={{ gap: space.xs }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: !collapsed }}
          onPress={() => setCollapsed(value => !value)}
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minHeight: 32 }}>
          <Text style={{ ...body, fontWeight: "700" }}>MVP 执行清单</Text>
          <Text accessibilityLabel={progressLabel}
            style={{ ...caption, color: badgeColor, fontWeight: "700", backgroundColor: t.tint(badgeBase),
              paddingHorizontal: space.sm, borderRadius: radius.small }}>{badgeText}</Text>
          <Icon name={collapsed ? "ChevronDown" : "ChevronUp"} size={16} color={t.muted} />
        </Pressable>
        {!collapsed ? timeline : null}
      </View>
    );
  }
  return (
    <View style={{ gap: space.sm, minWidth: 0 }}>
      {view === "full" && timeline && plan ? (
        <View style={{ gap: space.sm }}>
          <Text accessibilityRole="header" selectable style={{ color: t.foreground, fontSize: font.title, lineHeight: 23, fontWeight: "700" }}>
            {plan.goal || plan.summary}
          </Text>
          <View style={{ gap: space.xs }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.xs }}>
              <Text style={caption}>{progressLabel}</Text>
              {verified > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !collapsed }}
                  onPress={() => setCollapsed(value => !value)}
                  hitSlop={space.xs}
                  style={{ flexDirection: "row", gap: space.xs, alignItems: "center", minHeight: 28 }}
                >
                  <Text style={{ ...caption, color: linkColor }}>{collapsed ? "展开已验收" : "收起已验收"}</Text>
                  <Icon name={collapsed ? "ChevronDown" : "ChevronUp"} size={14} color={linkColor} />
                </Pressable>
              ) : null}
            </View>
            <CompactProgressBar
              theme={theme}
              percent={100 * (showDeveloped ? developed : verified) / items.length}
              tone={showDeveloped ? "info" : "success"}
            />
          </View>
          {timeline}
        </View>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{
          alignSelf: "flex-start", flexDirection: "row", alignItems: "center",
          minHeight: 44, gap: space.xs,
        }}
      >
        <Text style={{ ...body, color: linkColor, fontWeight: "600" }}>{open ? "收起规划" : "查看规划"}</Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={linkColor} />
      </Pressable>
      {open ? (
        <View style={{
          borderLeftWidth: stroke.thin, borderLeftColor: t.border,
          paddingLeft: space.md, gap: space.md,
        }}>
          {plan ? (
            <>
              {view === "details" && plan.goal && plan.goal !== plan.summary ? <Text selectable style={body}>{plan.goal}</Text> : null}
              {!summaryVisible ? <Text selectable style={body}>{plan.summary}</Text> : null}
              <View style={{ gap: space.xs }}>
                <Text accessibilityRole="header" style={{ ...body, fontWeight: "600" }}>执行步骤</Text>
                {plan.steps.map((step, index) => (
                  <Text key={index} selectable style={body}>{`${index + 1}. ${step}`}</Text>
                ))}
              </View>
              <View style={{ gap: space.xs }}>
                <Text accessibilityRole="header" style={{ ...body, fontWeight: "600" }}>验收标准</Text>
                {items.length ? items.map(item => (
                  <Text key={item.id} selectable style={body}>{item.id} · {item.criterion}{item.detail ? "\n" + item.detail : ""}</Text>
                )) : plan.acceptance.map((item, index) => (
                  <Text key={index} selectable style={body}>{item}</Text>
                ))}
              </View>
              {plan.stopConditions?.length ? <Text selectable style={body}>停止条件 · {plan.stopConditions.join("、")}</Text> : null}
            </>
          ) : (
            <Text style={{ ...body, color: t.muted }}>暂无规划</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
