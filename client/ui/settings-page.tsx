import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Button, Notice } from "./primitives";
import { space } from "./tokens";

type PageProps = Pick<PluginSurfaceProps, "theme" | "layout">;

export function SettingsPage({ theme, layout, children }: PageProps & { children: ReactNode }) {
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
    keyboardShouldPersistTaps="handled" contentContainerStyle={{
      width: "100%", maxWidth: 720, alignSelf: "center", gap: space.lg,
      padding: layout.compact ? space.lg : space.xl,
    }}>
    {children}
  </ScrollView>;
}

type Unavailable = {
  saving: boolean;
  saveError: string | null;
  reload(): Promise<void>;
} & (
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "invalid"; error: string; reset(): Promise<boolean> }
);

export function SettingsFeedback({ theme, source, resetLabel = "恢复默认设置", context, readOnly = false }: {
  theme: PageProps["theme"]; source: Unavailable; resetLabel?: string; context?: string; readOnly?: boolean;
}) {
  if (source.status === "loading") return <Notice theme={theme} message="正在读取设置…" />;
  const invalid = source.status === "invalid";
  const title = invalid ? "设置格式无效" : "读取设置失败";
  return <Notice theme={theme} tone={invalid ? "warning" : "danger"}
    message={[title, context, source.saveError ?? source.error].filter(Boolean).join(" · ")}>
    <Button theme={theme} label="重新加载" disabled={source.saving} onPress={() => void source.reload()} />
    {invalid && <Button theme={theme} variant="danger" label={resetLabel}
      disabled={source.saving || readOnly} onPress={() => { if (!readOnly) void source.reset(); }} />}
  </Notice>;
}
