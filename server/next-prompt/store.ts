import type { AgentSuggestionState, NextPromptEvent } from "../../shared/next-prompt";

const MAX_AGENTS = 50;
type Change = Exclude<NextPromptEvent, { kind: "snapshot" }>;
type Listener = (event: Change) => void;

export class SuggestionStore {
  private readonly items = new Map<string, AgentSuggestionState>();
  private readonly listeners = new Set<Listener>();
  private readonly onRemove?: (agentId: string) => void;
  private disposed = false;

  constructor(onRemove?: (agentId: string) => void) {
    this.onRemove = onRemove;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  snapshot(): AgentSuggestionState[] {
    return [...this.items.values()];
  }

  upsert(item: AgentSuggestionState): void {
    if (this.disposed) return;
    this.items.delete(item.agentId);
    this.items.set(item.agentId, item);

    const oldest = this.items.keys().next().value;
    if (this.items.size > MAX_AGENTS && oldest !== undefined) this.remove(oldest);
    this.emit({ kind: "upsert", item });
  }

  remove(agentId: string): void {
    if (this.disposed) return;
    this.items.delete(agentId);
    this.onRemove?.(agentId);
    this.emit({ kind: "remove", agentId });
  }

  notify(event: Extract<NextPromptEvent, { kind: "eligible" }>): void {
    this.emit(event);
  }

  subscribe(listener: Listener): () => void {
    if (!this.disposed) this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.items.clear();
  }

  private emit(event: Change): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }
}
