import type { PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Component, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

interface SectionErrorBoundaryProps {
  readonly label: string;
  readonly theme: PluginSidebarViewProps["theme"];
  readonly children: ReactNode;
}

interface SectionErrorBoundaryState {
  readonly hasError: boolean;
}

export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  override state: SectionErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): SectionErrorBoundaryState {
    return { hasError: true };
  }

  private readonly handleRetry = () => {
    this.setState({ hasError: false });
  };

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }
    const { colors } = this.props.theme;
    return (
      <View
        style={{
          marginHorizontal: 8,
          marginVertical: 4,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
        <Text
          numberOfLines={1}
          style={{ flex: 1, color: colors.foregroundMuted, fontSize: 12 }}
        >
          {this.props.label}加载异常
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`重试加载${this.props.label}`}
          onPress={this.handleRetry}
          style={({ pressed }) => ({
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 5,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
          })}
        >
          <Text style={{ color: colors.foreground, fontSize: 12 }}>重试</Text>
        </Pressable>
      </View>
    );
  }
}
