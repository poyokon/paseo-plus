export function createDetailRequests() {
  let sequence = 0;
  return {
    async load<T extends { agentId: string }>(
      agentId: string,
      read: (input: { agentId: string }) => Promise<T | null>,
      handlers: { success(value: T | null): void; failure(message: string): void; finish(): void },
    ) {
      const id = ++sequence;
      try {
        const value = await read({ agentId });
        if (id !== sequence) return;
        if (value && value.agentId !== agentId) throw new Error("会话记录与请求不匹配");
        handlers.success(value);
      } catch (error) {
        if (id === sequence) handlers.failure(error instanceof Error ? error.message : String(error));
      } finally {
        if (id === sequence) handlers.finish();
      }
    },
    cancel() {
      sequence++;
    },
  };
}
