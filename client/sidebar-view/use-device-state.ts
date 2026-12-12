import { useSettings } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_SIDEBAR_VIEW_SETTINGS,
  sidebarViewSettings,
  type SidebarViewSettings,
} from "../../shared/sidebar-view";
import { createDeviceWriteQueue } from "./device-queue";
import { areSidebarSettingsEqual } from "./model";

export interface SidebarDeviceState {
  readonly values: SidebarViewSettings;
  readonly hydrated: boolean;
  readonly degraded: boolean;
  readonly saveError: string | null;
  readonly update: (updater: (current: SidebarViewSettings) => SidebarViewSettings) => void;
  readonly reset: () => void;
}

export function useSidebarDeviceState(): SidebarDeviceState {
  const settings = useSettings(sidebarViewSettings);
  const [values, setValues] = useState<SidebarViewSettings>(DEFAULT_SIDEBAR_VIEW_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);

  const settingsSaveRef = useRef(settings.save);
  settingsSaveRef.current = settings.save;
  const settingsReloadRef = useRef(settings.reload);
  settingsReloadRef.current = settings.reload;
  const settingsResetRef = useRef(settings.reset);
  settingsResetRef.current = settings.reset;

  const queueRef = useRef<ReturnType<typeof createDeviceWriteQueue<SidebarViewSettings>> | null>(
    null,
  );
  if (!queueRef.current) {
    queueRef.current = createDeviceWriteQueue(DEFAULT_SIDEBAR_VIEW_SETTINGS, {
      save: (nextValues, revision) => settingsSaveRef.current(nextValues, revision),
      reload: () => settingsReloadRef.current(),
      isEqual: areSidebarSettingsEqual,
      onSaveError: (message) => setQueueError(message),
    });
  }

  useEffect(() => {
    const queue = queueRef.current;
    return () => {
      queue?.dispose();
    };
  }, []);

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyValues = settings.status === "ready" ? settings.values : null;

  useEffect(() => {
    if (!readyRevision || !readyValues || !queueRef.current) {
      return;
    }
    const next = queueRef.current.syncRemote(readyRevision, readyValues);
    setHydrated(true);
    setValues((prev) => (areSidebarSettingsEqual(prev, next) ? prev : next));
  }, [readyRevision, readyValues]);

  const resetAttemptedRef = useRef(false);
  useEffect(() => {
    if (settings.status === "invalid" && !resetAttemptedRef.current) {
      resetAttemptedRef.current = true;
      void settingsResetRef.current();
    }
  }, [settings.status]);

  const update = useCallback(
    (updater: (current: SidebarViewSettings) => SidebarViewSettings) => {
      const queue = queueRef.current;
      if (!queue) {
        return;
      }
      const current = queue.getSnapshot().values;
      const next = updater(current);
      if (areSidebarSettingsEqual(current, next)) {
        return;
      }
      queue.enqueue(next);
      setValues(next);
    },
    [],
  );

  const reset = useCallback(() => {
    queueRef.current?.clearPending(DEFAULT_SIDEBAR_VIEW_SETTINGS);
    setValues(DEFAULT_SIDEBAR_VIEW_SETTINGS);
    setQueueError(null);
    void settingsResetRef.current();
  }, []);

  return {
    values,
    hydrated,
    degraded: settings.status === "error",
    saveError: queueError ?? settings.saveError,
    update,
    reset,
  };
}
