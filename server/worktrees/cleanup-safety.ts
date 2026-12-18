export const FACTORY_WORKSPACE_OWNER_KEY = "paseo-plus.factory.owner";
export const FACTORY_WORKSPACE_PROJECT_KEY = "paseo-plus.factory.projectId";
export const FACTORY_WORKSPACE_BRANCH_KEY = "paseo-plus.factory.branch";
export const FACTORY_WORKSPACE_RUN_KEY = "paseo-plus.factory.runId";

export async function boundedProbe<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const timeout = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
