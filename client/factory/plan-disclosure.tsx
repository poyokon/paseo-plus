import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FactoryPlan } from "../../shared/factory";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createUiTokens, readableTextColor, font, space, stroke } from "../ui/tokens";

export function FactoryPlanDisclosure({ theme, plan, summaryVisible = false }: {
  summaryVisible?: boolean;
  theme: PluginHostProps["theme"];
  plan: FactoryPlan | null;
}) {
  const [open, setOpen] = useState(false);
  const t = createUiTokens(theme);
  const linkColor = readableTextColor(t.info, t.surface0, t.surface1);
  const body = { color: t.foreground, fontSize: font.body, lineHeight: 21 };
  return (
    <View style={{ gap: space.sm }}>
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
              {!summaryVisible ? <Text selectable style={body}>{plan.summary}</Text> : null}
              <View style={{ gap: space.xs }}>
                <Text accessibilityRole="header" style={{ ...body, fontWeight: "600" }}>执行步骤</Text>
                {plan.steps.map((step, index) => (
                  <Text key={index} selectable style={body}>{`${index + 1}. ${step}`}</Text>
                ))}
              </View>
              <View style={{ gap: space.xs }}>
                <Text accessibilityRole="header" style={{ ...body, fontWeight: "600" }}>验收标准</Text>
                {plan.acceptance.map((item, index) => (
                  <Text key={index} selectable style={body}>{item}</Text>
                ))}
              </View>
            </>
          ) : (
            <Text style={{ ...body, color: t.muted }}>暂无规划</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
