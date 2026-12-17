import { withTimeout } from "./device-queue";

export interface OptimisticPinEntry {
  readonly pinned: boolean;
  readonly pinnedAt: string | null;
  readonly createdAtMs: number;
}

export interface PendingArchiveEntry<RefT extends { readonly key: string }> {
  readonly ref: RefT;
  readonly title: string;
  readonly queuedAtMs: number;
  readonly commitAtMs: number;
  readonly phase: "grace" | "committing";
}

export interface OptimisticWorkspaceState<RefT extends { readonly key: string }> {
  readonly pinOverrides: ReadonlyMap<string, OptimisticPinEntry>;
  readonly pendingArchives: ReadonlyMap<string, PendingArchiveEntry<RefT>>;
  readonly hitstopKeys: ReadonlySet<string>;
}

export interface OptimisticControllerOptions<RefT extends { readonly key: string }> {
  readonly coyoteTimeMs?: number;
  readonly hitstopMs?: number;
  readonly pinTimeoutMs?: number;
  readonly archiveTimeoutMs?: number;
  readonly now?: () => number;
  readonly commitPin: (ref: RefT, pinned: boolean) => Promise<void>;
  readonly commitArchive: (ref: RefT) => Promise<{ error: string | null }>;
  readonly onChange: (state: OptimisticWorkspaceState<RefT>) => void;
  readonly onNotice?: (message: string, variant: "info" | "error") => void;
}

export const DEFAULT_COYOTE_TIME_MS = 3_500;
export const DEFAULT_HITSTOP_MS = 220;
const DEFAULT_PIN_TIMEOUT_MS = 10_000;
const DEFAULT_ARCHIVE_TIMEOUT_MS = 60_000;

export function createOptimisticWorkspaceController<RefT extends { readonly key: string }>(
  options: OptimisticControllerOptions<RefT>,
) {
  const coyoteTimeMs = options.coyoteTimeMs ?? DEFAULT_COYOTE_TIME_MS;
  const hitstopMs = options.hitstopMs ?? DEFAULT_HITSTOP_MS;
  const pinTimeoutMs = options.pinTimeoutMs ?? DEFAULT_PIN_TIMEOUT_MS;
  const archiveTimeoutMs = options.archiveTimeoutMs ?? DEFAULT_ARCHIVE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());

  const pinOverrides = new Map<string, OptimisticPinEntry>();
  const pendingArchives = new Map<string, PendingArchiveEntry<RefT>>();
  const archiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const hitstopKeys = new Set<string>();
  const hitstopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pinRequestSeq = new Map<string, number>();

  let disposed = false;

  const emit = () => {
    if (disposed) {
      return;
    }
    options.onChange({
      pinOverrides: new Map(pinOverrides),
      pendingArchives: new Map(pendingArchives),
      hitstopKeys: new Set(hitstopKeys),
    });
  };

  const triggerHitstop = (key: string) => {
    const existing = hitstopTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    hitstopKeys.add(key);
    if (hitstopMs > 0) {
      const timer = setTimeout(() => {
        hitstopTimers.delete(key);
        if (hitstopKeys.delete(key)) {
          emit();
        }
      }, hitstopMs);
      hitstopTimers.set(key, timer);
    }
  };

  const executeArchive = (key: string) => {
    const entry = pendingArchives.get(key);
    if (!entry || entry.phase === "committing") {
      return;
    }
    const timer = archiveTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      archiveTimers.delete(key);
    }

    pendingArchives.set(key, { ...entry, phase: "committing" });
    emit();

    void withTimeout(options.commitArchive(entry.ref), archiveTimeoutMs, "归档工作区")
      .then((result) => {
        if (result.error) {
          pendingArchives.delete(key);
          emit();
          options.onNotice?.(`归档失败：${result.error}`, "error");
          return;
        }
        if (disposed) {
          pendingArchives.delete(key);
        }
      })
      .catch((error: unknown) => {
        pendingArchives.delete(key);
        emit();
        const message = error instanceof Error ? error.message : "操作失败";
        options.onNotice?.(`归档失败：${message}`, "error");
      });
  };

  return {
    togglePin(ref: RefT, currentPinned: boolean) {
      const nextPinned = !currentPinned;
      const seq = (pinRequestSeq.get(ref.key) ?? 0) + 1;
      pinRequestSeq.set(ref.key, seq);

      const ts = now();
      pinOverrides.set(ref.key, {
        pinned: nextPinned,
        pinnedAt: nextPinned ? new Date(ts).toISOString() : null,
        createdAtMs: ts,
      });
      triggerHitstop(ref.key);
      emit();

      void withTimeout(options.commitPin(ref, nextPinned), pinTimeoutMs, nextPinned ? "置顶" : "取消置顶")
        .catch((error: unknown) => {
          if (pinRequestSeq.get(ref.key) !== seq) {
            return;
          }
          pinOverrides.delete(ref.key);
          emit();
          const message = error instanceof Error ? error.message : "操作失败";
          options.onNotice?.(`${nextPinned ? "置顶" : "取消置顶"}失败：${message}`, "error");
        });
    },

    queueArchive(ref: RefT, title: string) {
      if (pendingArchives.has(ref.key)) {
        return;
      }
      const queuedAtMs = now();
      const entry: PendingArchiveEntry<RefT> = {
        ref,
        title,
        queuedAtMs,
        commitAtMs: queuedAtMs + coyoteTimeMs,
        phase: "grace",
      };
      pendingArchives.set(ref.key, entry);
      emit();

      if (coyoteTimeMs <= 0) {
        executeArchive(ref.key);
        return;
      }

      const timer = setTimeout(() => {
        archiveTimers.delete(ref.key);
        executeArchive(ref.key);
      }, coyoteTimeMs);
      archiveTimers.set(ref.key, timer);
    },

    undoArchive(key: string): boolean {
      const entry = pendingArchives.get(key);
      if (!entry || entry.phase !== "grace") {
        return false;
      }
      const timer = archiveTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        archiveTimers.delete(key);
      }
      pendingArchives.delete(key);
      triggerHitstop(key);
      emit();
      return true;
    },

    commitArchiveNow(key: string) {
      executeArchive(key);
    },

    reconcile(liveWorkspaces: ReadonlyMap<string, { readonly pinnedAt: string | null }>) {
      let changed = false;

      for (const [key, override] of pinOverrides) {
        const live = liveWorkspaces.get(key);
        if (!live) {
          pinOverrides.delete(key);
          changed = true;
          continue;
        }
        const livePinned = Boolean(live.pinnedAt);
        if (livePinned === override.pinned) {
          pinOverrides.delete(key);
          changed = true;
        }
      }

      for (const [key, pending] of pendingArchives) {
        if (pending.phase === "committing" && !liveWorkspaces.has(key)) {
          pendingArchives.delete(key);
          changed = true;
        }
      }

      if (changed) {
        emit();
      }
    },

    getState(): OptimisticWorkspaceState<RefT> {
      return {
        pinOverrides: new Map(pinOverrides),
        pendingArchives: new Map(pendingArchives),
        hitstopKeys: new Set(hitstopKeys),
      };
    },

    revive() {
      disposed = false;
    },

    dispose() {
      disposed = true;
      for (const timer of hitstopTimers.values()) {
        clearTimeout(timer);
      }
      hitstopTimers.clear();
      const graceKeys = Array.from(pendingArchives.entries())
        .filter(([, entry]) => entry.phase === "grace")
        .map(([key]) => key);
      for (const timer of archiveTimers.values()) {
        clearTimeout(timer);
      }
      archiveTimers.clear();
      for (const key of graceKeys) {
        const entry = pendingArchives.get(key);
        if (entry) {
          void options.commitArchive(entry.ref).catch(() => {});
        }
      }
    },
  };
}
