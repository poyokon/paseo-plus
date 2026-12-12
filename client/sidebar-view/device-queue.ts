export interface DeviceQueueCallbacks<T> {
  readonly save: (values: T, revision: string) => Promise<boolean>;
  readonly reload: () => Promise<void>;
  readonly isEqual: (left: T, right: T) => boolean;
  readonly saveTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly onSaveError?: (message: string | null) => void;
}

export interface DeviceQueueSnapshot<T> {
  readonly values: T;
  readonly inFlight: boolean;
  readonly hasPending: boolean;
  readonly retries: number;
  readonly lastError: string | null;
}

const DEFAULT_SAVE_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_RETRIES = 2;

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error(`${label}超时`));
    }, timeoutMs);

    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createDeviceWriteQueue<T>(
  initialValues: T,
  callbacks: DeviceQueueCallbacks<T>,
) {
  const saveTimeoutMs = callbacks.saveTimeoutMs ?? DEFAULT_SAVE_TIMEOUT_MS;
  const maxRetries = callbacks.maxRetries ?? DEFAULT_MAX_RETRIES;

  let currentValues: T = initialValues;
  let confirmedValues: T | null = null;
  let currentRevision: string | null = null;
  let pendingValues: T | null = null;
  let inFlight = false;
  let retries = 0;
  let lastError: string | null = null;
  let disposed = false;

  const setError = (message: string | null) => {
    if (lastError !== message) {
      lastError = message;
      callbacks.onSaveError?.(message);
    }
  };

  const flush = () => {
    if (disposed || inFlight) {
      return;
    }
    if (!pendingValues || !currentRevision) {
      return;
    }
    if (confirmedValues !== null && callbacks.isEqual(pendingValues, confirmedValues)) {
      pendingValues = null;
      retries = 0;
      setError(null);
      return;
    }

    const toSave = pendingValues;
    const revision = currentRevision;
    pendingValues = null;
    inFlight = true;

    void withTimeout(callbacks.save(toSave, revision), saveTimeoutMs, "保存侧边栏偏好")
      .then((ok) => {
        inFlight = false;
        if (disposed) {
          return;
        }
        if (ok) {
          confirmedValues = toSave;
          retries = 0;
          setError(null);
          if (pendingValues !== null) {
            if (callbacks.isEqual(pendingValues, confirmedValues)) {
              pendingValues = null;
            } else {
              flush();
            }
          }
          return;
        }

        if (pendingValues === null) {
          pendingValues = toSave;
        }
        if (retries < maxRetries) {
          retries += 1;
          void withTimeout(callbacks.reload(), saveTimeoutMs, "刷新侧边栏偏好")
            .catch(() => {
            })
            .finally(() => {
              if (!disposed && pendingValues !== null && !inFlight && currentRevision !== null) {
                flush();
              }
            });
          return;
        }

        pendingValues = null;
        setError("本机偏好同步冲突，已保留当前会话状态");
      })
      .catch((error: unknown) => {
        inFlight = false;
        if (disposed) {
          return;
        }
        pendingValues = null;
        retries = 0;
        const message = error instanceof Error ? error.message : "保存失败";
        setError(message);
      });
  };

  return {
    syncRemote(revision: string, values: T): T {
      const revisionChanged = currentRevision !== revision;
      currentRevision = revision;
      confirmedValues = values;

      if (!inFlight && pendingValues === null && revisionChanged) {
        currentValues = values;
      }
      if (pendingValues !== null && !inFlight) {
        if (callbacks.isEqual(pendingValues, confirmedValues)) {
          pendingValues = null;
          retries = 0;
          setError(null);
        } else if (revisionChanged) {
          flush();
        }
      }
      return currentValues;
    },

    enqueue(nextValues: T): T {
      currentValues = nextValues;
      pendingValues = nextValues;
      retries = 0;
      setError(null);
      flush();
      return currentValues;
    },

    clearPending(resetValues: T): T {
      currentValues = resetValues;
      pendingValues = null;
      retries = 0;
      setError(null);
      return currentValues;
    },

    getSnapshot(): DeviceQueueSnapshot<T> {
      return {
        values: currentValues,
        inFlight,
        hasPending: pendingValues !== null,
        retries,
        lastError,
      };
    },

    dispose() {
      disposed = true;
    },
  };
}
