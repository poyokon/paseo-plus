import type { PluginTheme } from "@getpaseo/plugin";
import type { ComponentProps, ReactNode } from "react";
import { KeyboardAvoidingView, Platform, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { BotAvatar } from "./identity";
import { Composer } from "./Composer";

export function ChatPane({ theme, bot, children, composer, footer }: {
  theme: PluginTheme; bot?: BotRecord; children?: ReactNode; footer?: ReactNode; composer?: Omit<ComponentProps<typeof Composer>, "theme">;
}) {
  const { colors } = theme;
  return <KeyboardAvoidingView style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
    behavior={Platform.OS === "ios" ? "padding" : undefined}>
    {children ?? <EmptyChat theme={theme} bot={bot} />}
    {footer}
    {composer && <Composer theme={theme} {...composer} />}
  </KeyboardAvoidingView>;
}

export function EmptyChat({ theme: { colors }, bot }: { theme: PluginTheme; bot?: BotRecord }) {
  const description = bot?.persona.greeting || bot?.roleTitle;
  return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, overflow: "hidden" }}>
        {bot && <BotAvatar bot={bot} size={56} surface={colors.surface0} />}
        <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "500" }}>{bot?.name}</Text>
        {description ? (
          <Text numberOfLines={4} style={{ color: colors.foregroundMuted, fontSize: 14, textAlign: "center", maxWidth: 420 }}>{description}</Text>
        ) : null}
      </View>
  );
}
