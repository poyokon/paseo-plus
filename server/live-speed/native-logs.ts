import { basename, resolve, sep } from "node:path";
import { MIN_VALID_CALL_MS, validStart } from "./buckets";
import {
  AntigravityParentIndex,
  createTokenParserState,
  defaultNativeLogRoots,
  LogScanner,
  parseAntigravityNativeLine,
  parseCodexLine,
  parsePiLine,
  resetLogPosition,
  scanLogRoot,
  statLogFile,
  type LogFile,
  type NativeLogCall,
  type NativeLogPosition,
  type NativeLogRoot,
  type ParserState,
} from "../token-stats/parsers";

export {
  defaultNativeLogRoots,
  parseAntigravityNativeLine,
  parseCodexLine,
  parsePiLine,
} from "../token-stats/parsers";
export type { NativeLogCall, NativeLogRoot, NativeLogSource, ParserState } from "../token-stats/parsers";

export interface NativeParentLink {
  provider: string;
  sessionId: string;
  parentSessionId: string;
}

export interface NativeActiveSession {
  provider: string;
  sessionId: string;
}

interface TrackedFile extends NativeLogPosition {
  state: ParserState;
}

const MAX_SCAN_DEPTH = 10;
const MAX_FILES_TRACKED = 300;
const FILE_LOOKBACK_MS = 24 * 60 * 60_000;
const HOT_FILE_MS = 15 * 60_000;

function moveKey(file: LogFile): string {
  return `${file.source}:${file.fileId}:${basename(file.path)}`;
}

function track(file: LogFile): TrackedFile {
  return { ...file, offset: 0, pending: [], pendingBytes: 0, state: createTokenParserState(file.source, file.path) };
}

export function isArchivedCodexPath(filePath: string): boolean {
  return resolve(filePath).split(sep).includes("archived_sessions");
}

export function filterLiveNativeLogRoots(roots: readonly NativeLogRoot[]): NativeLogRoot[] {
  return roots.filter((root) => !(root.source === "codex" && isArchivedCodexPath(root.path)));
}

export function liveNativeLogRoots(
  home?: string,
  env?: Readonly<Record<string, string | undefined>>,
): NativeLogRoot[] {
  return filterLiveNativeLogRoots(defaultNativeLogRoots(home, env));
}

export class NativeLogTailer {
  private readonly roots: NativeLogRoot[];
  private readonly files = new Map<string, TrackedFile>();
  private readonly reader = new LogScanner();
  private readonly agyParents = new AntigravityParentIndex();
  private readonly onCall: (call: NativeLogCall, previous: NativeLogCall | null) => void;
  private readonly onParentLinks?: (links: readonly NativeParentLink[]) => void;
  private readonly onActiveSessions?: (sessions: readonly NativeActiveSession[]) => void;
  private readonly now: () => number;
  private polling: Promise<boolean> | null = null;
  private targeted: Promise<boolean> | null = null;
  private latestAgyParents = new Map<string, string>();
  private latestAgyActive = new Set<string>();

  constructor(options: {
    roots?: NativeLogRoot[];
    now?: () => number;
    onCall: (call: NativeLogCall, previous: NativeLogCall | null) => void;
    onParentLinks?: (links: readonly NativeParentLink[]) => void;
    onActiveSessions?: (sessions: readonly NativeActiveSession[]) => void;
  }) {
    this.roots = filterLiveNativeLogRoots(options.roots ?? defaultNativeLogRoots());
    this.now = options.now ?? Date.now;
    this.onCall = options.onCall;
    this.onParentLinks = options.onParentLinks;
    this.onActiveSessions = options.onActiveSessions;
  }

  async poll(rescan: boolean): Promise<boolean> {
    while (this.targeted) await this.targeted.catch(() => false);
    if (this.polling) return this.polling;
    const run = this.pollInner(rescan).finally(() => {
      if (this.polling === run) this.polling = null;
    });
    this.polling = run;
    return run;
  }

  async pollCodex(sessions: ReadonlySet<string>): Promise<boolean> {
    while (this.polling || this.targeted) await (this.polling ?? this.targeted)!.catch(() => false);
    const files = [...this.files.values()].filter(file =>
      file.source === "codex" && (!sessions.size || sessions.has(file.state.sessionId)));
    const found = new Set(files.map(file => file.state.sessionId));
    if (found.size < sessions.size) return this.poll(true);
    const run = this.tailCodex(files);
    this.targeted = run;
    try {
      return await run;
    } finally {
      this.targeted = null;
    }
  }

  private async tailCodex(files: TrackedFile[]): Promise<boolean> {
    let changed = false;
    for (const file of files) {
      if (await this.tail(file)) changed = true;
    }
    return changed;
  }

  private async refreshAgyMetadata(now: number): Promise<void> {
    const agyRoots = this.roots.filter((r) => r.source === "antigravity").map((r) => r.path);
    if (agyRoots.length === 0) return;
    const snap = await this.agyParents.resolveSnapshot(agyRoots, now);
    this.latestAgyParents = snap.parents;
    this.latestAgyActive = snap.activeSessions;
    for (const file of this.files.values()) {
      if (file.source === "antigravity" && !file.state.parentSessionId) {
        const dbParent = this.latestAgyParents.get(file.state.sessionId) ?? null;
        if (dbParent && dbParent !== file.state.sessionId) {
          file.state.parentSessionId = dbParent;
          file.state.agyLeadingSystem = false;
        }
      }
    }
    this.emitParentLinks();
    if (this.onActiveSessions) {
      const sessions: NativeActiveSession[] = [];
      for (const sessionId of this.latestAgyActive) {
        sessions.push({ provider: "antigravity", sessionId });
      }
      this.onActiveSessions(sessions);
    }
  }

  private async pollInner(rescan: boolean): Promise<boolean> {
    const now = this.now();
    if (rescan) await this.scan(now);
    else await this.refreshAgyMetadata(now);
    let changed = false;
    for (const file of this.files.values()) {
      if (rescan || file.mtimeMs >= now - HOT_FILE_MS) {
        if (await this.tail(file)) changed = true;
      }
    }
    return changed;
  }

  private emitParentLinks(): void {
    if (!this.onParentLinks) return;
    const links = new Map<string, NativeParentLink>();
    for (const [sessionId, parentSessionId] of this.latestAgyParents) {
      if (sessionId && parentSessionId && sessionId !== parentSessionId) {
        links.set(`antigravity:${sessionId}`, { provider: "antigravity", sessionId, parentSessionId });
      }
    }
    for (const file of this.files.values()) {
      const { sessionId, parentSessionId } = file.state;
      if (sessionId && parentSessionId && sessionId !== parentSessionId) {
        const key = `${file.source}:${sessionId}`;
        if (!links.has(key)) {
          links.set(key, { provider: file.source, sessionId, parentSessionId });
        }
      }
    }
    this.onParentLinks([...links.values()]);
  }

  private async scan(now: number): Promise<void> {
    await this.refreshAgyMetadata(now);

    const found = new Map<string, LogFile>();
    for (const root of this.roots) {
      if (root.source === "codex" && isArchivedCodexPath(root.path)) continue;
      const { files } = await scanLogRoot({ ...root, archived: false }, {
        maxDepth: MAX_SCAN_DEPTH, cutoff: now - FILE_LOOKBACK_MS,
      });
      for (const file of files) {
        if (file.source === "codex" && isArchivedCodexPath(file.path)) continue;
        if (!found.has(file.path)) found.set(file.path, file);
      }
    }

    const gone = new Map<string, TrackedFile>();
    for (const [path, file] of this.files) {
      if (found.delete(path)) continue;
      gone.set(moveKey(file), file);
      this.files.delete(path);
    }
    const candidates: LogFile[] = [];
    for (const file of found.values()) {
      const key = moveKey(file);
      const moved = gone.get(key);
      if (moved) {
        gone.delete(key);
        moved.path = file.path;
        moved.mtimeMs = file.mtimeMs;
        this.files.set(file.path, moved);
      } else candidates.push(file);
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const file of candidates) {
      if (this.files.size >= MAX_FILES_TRACKED) {
        let oldestPath: string | null = null;
        let oldestMtime = file.mtimeMs;
        for (const [trackedPath, tracked] of this.files) {
          if (tracked.mtimeMs < oldestMtime) {
            oldestMtime = tracked.mtimeMs;
            oldestPath = trackedPath;
          }
        }
        if (!oldestPath) break;
        this.files.delete(oldestPath);
      }
      this.files.set(file.path, track(file));
    }

    for (const file of this.files.values()) {
      if (file.source === "antigravity" && !file.state.parentSessionId) {
        const dbParent = this.latestAgyParents.get(file.state.sessionId) ?? null;
        if (dbParent && dbParent !== file.state.sessionId) {
          file.state.parentSessionId = dbParent;
          file.state.agyLeadingSystem = false;
        }
      }
    }
    this.emitParentLinks();
  }

  private async tail(file: TrackedFile): Promise<boolean> {
    const current = await statLogFile(file.path, file.source).catch(() => null);
    if (!current) return false;
    if (resetLogPosition(file, current)) {
      Object.assign(file, track(current));
      if (file.source === "antigravity" && !file.state.parentSessionId) {
        const dbParent = this.latestAgyParents.get(file.state.sessionId) ?? null;
        if (dbParent && dbParent !== file.state.sessionId) {
          file.state.parentSessionId = dbParent;
          file.state.agyLeadingSystem = false;
        }
      }
    } else {
      Object.assign(file, current);
    }
    if (file.size <= file.offset) return false;

    let emitted = false;
    const prevParent = file.state.parentSessionId;
    const sink = (call: NativeLogCall, previous: NativeLogCall | null) => {
      const inputAt = file.state.openInputAt;
      if (file.source === "codex" && call.start === null && inputAt !== null && inputAt < call.at &&
          call.at - inputAt < MIN_VALID_CALL_MS) {
        call = { ...call, start: inputAt };
      }
      emitted = true;
      this.onCall(call, previous);
    };
    await this.reader.readNative(file, (line) => {
      if (file.source === "codex") parseCodexLine(line, file.state, sink);
      else if (file.source === "pi" || file.source === "omp") parsePiLine(line, file.source, file.state, sink);
      else if (file.source === "antigravity") parseAntigravityNativeLine(line, file.state, sink);
    });
    if (
      file.source === "antigravity" &&
      file.state.open &&
      file.state.open.start === null &&
      file.state.openInputAt !== null
    ) {
      const observedEnd = Math.min(this.now(), Math.trunc(file.mtimeMs));
      if (validStart(file.state.openInputAt, observedEnd) !== null) {
        const previous = file.state.open;
        const next: NativeLogCall = {
          ...previous,
          start: file.state.openInputAt,
          at: observedEnd,
        };
        file.state.open = next;
        sink(next, previous);
      }
    }
    if (file.state.parentSessionId && file.state.parentSessionId !== prevParent) {
      this.emitParentLinks();
    }
    return emitted;
  }
}
