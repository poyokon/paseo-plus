import { useSettings } from "@getpaseo/plugin/client";
import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_LIVE_SPEED_VIEW_SETTINGS,
  liveSpeedViewSettings,
  type SidebarRateMode,
} from "../../shared/live-speed";

type ModeStoreState = {
  override: SidebarRateMode | null;
  pendingFromRevision: string | null;
};

function createSidebarModeStore() {
  let state: ModeStoreState = { override: null, pendingFromRevision: null };
  const listeners = new Set<() => void>();
  const publish = (next: ModeStoreState) => {
    if (next.override === state.override && next.pendingFromRevision === state.pendingFromRevision) return;
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setOverride(mode: SidebarRateMode, fromRevision: string | null) {
      publish({ override: mode, pendingFromRevision: fromRevision });
    },
    clear() {
      publish({ override: null, pendingFromRevision: null });
    },
  };
}

const MODE_STORE_KEY = Symbol.for("paseo-plus.live-speed-sidebar-mode.v1");
const globalScope = globalThis as typeof globalThis & {
  [MODE_STORE_KEY]?: ReturnType<typeof createSidebarModeStore>;
};
export const sidebarRateModeStore = globalScope[MODE_STORE_KEY] ??= createSidebarModeStore();

export function useSidebarRateMode() {
  const settings = useSettings(liveSpeedViewSettings);
  const local = useSyncExternalStore(
    sidebarRateModeStore.subscribe,
    sidebarRateModeStore.read,
    sidebarRateModeStore.read,
  );
  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const persistedMode: SidebarRateMode =
    settings.status === "ready"
      ? settings.values.sidebarRateMode
      : DEFAULT_LIVE_SPEED_VIEW_SETTINGS.sidebarRateMode;
  const overrideActive =
    local.override !== null &&
    (readyRevision === null ||
      local.pendingFromRevision === null ||
      readyRevision === local.pendingFromRevision);
  const mode: SidebarRateMode = overrideActive ? local.override! : persistedMode;

  const setMode = useCallback(
    (next: SidebarRateMode) => {
      const currentRevision = settings.status === "ready" ? settings.revision : null;
      sidebarRateModeStore.setOverride(next, currentRevision);
      if (settings.status === "ready") {
        void settings.save({ ...settings.values, sidebarRateMode: next }, settings.revision).catch(() => {});
      } else if (settings.status === "invalid") {
        void settings.reset().catch(() => {});
      }
    },
    [settings],
  );

  return { mode, setMode };
}
