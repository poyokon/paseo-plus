import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Platform, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { botColumns } from "./columns";
import { nativeTokens } from "./native";

type PointerListener = (event: { clientX: number }) => void;
const win = globalThis as unknown as {
  addEventListener?: (type: "pointermove" | "pointerup" | "pointercancel", listener: PointerListener) => void;
  removeEventListener?: (type: "pointermove" | "pointerup" | "pointercancel", listener: PointerListener) => void;
};

export function ResizeHandle({ side, width, onResize }: { side: "left" | "right"; width: number; onResize(width: number): void; }) {
  const latest = useRef(width);
  latest.current = width;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  const stop = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => stop.current?.(), []);
  if (Platform.OS !== "web" || !win.addEventListener) return null;

  const begin = (event: { nativeEvent: { clientX?: number; pageX?: number } }) => {
    stop.current?.();
    const startX = event.nativeEvent.clientX ?? event.nativeEvent.pageX ?? 0;
    const startWidth = latest.current;
    const move: PointerListener = (next) => {
      const dx = next.clientX - startX;
      onResizeRef.current(startWidth + (side === "right" ? dx : -dx));
    };
    const end = () => {
      stop.current?.();
    };
    stop.current = () => {
      stop.current = null;
      win.removeEventListener?.("pointermove", move);
      win.removeEventListener?.("pointerup", end);
      win.removeEventListener?.("pointercancel", end);
    };
    win.addEventListener?.("pointermove", move);
    win.addEventListener?.("pointerup", end);
    win.addEventListener?.("pointercancel", end);
  };

  return (
    <View
      accessibilityRole="adjustable"
      accessibilityLabel={side === "left" ? "调整设置宽度" : "调整列表宽度"}
      onPointerDown={begin}
      style={[{ position: "absolute", top: 0, bottom: 0, width: 10, zIndex: 10, [side]: -5 }, { cursor: "col-resize" } as object]}
    />
  );
}

export function BotsSurface({ theme: { colors }, sidebar, children, settingsPanel, columns, resizeList, resizePanel }: {
  theme: PluginTheme; sidebar: ReactNode; children: ReactNode; settingsPanel: ReactNode;
  columns: ReturnType<typeof botColumns>; resizeList(width: number): void; resizePanel(width: number): void;
}) {
  const overlay = !!settingsPanel && columns.panel === null;
  return (
    <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
      {sidebar && <View style={{ width: columns.stacked ? "100%" : columns.list, borderRightWidth: columns.stacked ? 0 : 1,
        borderRightColor: colors.border, backgroundColor: nativeTokens(colors).surfaceSidebar }}>
        {sidebar}
        {!columns.stacked && <ResizeHandle side="right" width={columns.list} onResize={resizeList} />}
      </View>}
      <View key="chat" accessibilityElementsHidden={overlay} importantForAccessibility={overlay ? "no-hide-descendants" : "auto"}
        style={{ flex: 1, minWidth: 0 }}>{children}</View>
      {settingsPanel && <View testID={columns.drawer ? "bots-drawer" : columns.stacked ? "bots-level" : "bots-panel"}
        accessibilityViewIsModal={overlay}
        style={[{ borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface0 },
          columns.panel !== null ? { width: columns.panel } : {
            position: "absolute", top: 0, bottom: 0, right: 0, width: columns.stacked ? "100%" : "52%", zIndex: 12,
          }]}>
        {settingsPanel}
        {columns.panel !== null && <ResizeHandle side="left" width={columns.panel} onResize={resizePanel} />}
      </View>}
    </View>
  );
}
