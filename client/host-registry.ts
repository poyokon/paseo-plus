export function createHostRegistry<T>() {
  const sources = new Map<symbol, { hostId: string; value: T } | null>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, T> = new Map();

  function publish() {
    const next = new Map<string, T>();
    for (const source of sources.values()) if (source) next.set(source.hostId, source.value);
    if (next.size === snapshot.size && [...next].every(([id, value]) => snapshot.get(id) === value)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  return {
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    register() {
      const token = Symbol();
      sources.set(token, null);
      return {
        update(source: { hostId: string; value: T } | null) {
          if (!sources.has(token)) return;
          sources.set(token, source);
          publish();
        },
        dispose() { if (sources.delete(token)) publish(); },
      };
    },
  };
}
