export function extractSessionId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("plugin:")) {
    try {
      const env = JSON.parse(trimmed.slice(7)) as {
        data?: { sessionId?: string; conversationId?: string };
      };
      const inner = env?.data?.sessionId ?? env?.data?.conversationId;
      if (typeof inner === "string" && inner.trim()) return inner.trim();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}
