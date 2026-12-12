import { basename } from "node:path";
import {
  createTokenParserState, defaultNativeLogRoots, LogScanner, parseCodexLine, parsePiLine,
  resetLogPosition, scanLogRoot, statLogFile,
  type LogFile, type NativeLogCall, type NativeLogPosition, type NativeLogRoot, type ParserState,
} from "../token-stats/parsers";

export { defaultNativeLogRoots, parseCodexLine, parsePiLine } from "../token-stats/parsers";
export type { NativeLogCall, NativeLogRoot, NativeLogSource, ParserState } from "../token-stats/parsers";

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

export class NativeLogTailer {
  private readonly roots: NativeLogRoot[];
  private readonly files = new Map<string, TrackedFile>();
  private readonly reader = new LogScanner();
  private readonly onCall: (call: NativeLogCall, previous: NativeLogCall | null) => void;
  private readonly now: () => number;
  private polling: Promise<boolean> | null = null;

  constructor(options: {
    roots?: NativeLogRoot[];
    now?: () => number;
    onCall: (call: NativeLogCall, previous: NativeLogCall | null) => void;
  }) {
    this.roots = options.roots ?? defaultNativeLogRoots();
    this.now = options.now ?? Date.now;
    this.onCall = options.onCall;
  }

  async poll(rescan: boolean): Promise<boolean> {
    if (this.polling) return this.polling;
    const run = this.pollInner(rescan).finally(() => {
      if (this.polling === run) this.polling = null;
    });
    this.polling = run;
    return run;
  }

  private async pollInner(rescan: boolean): Promise<boolean> {
    const now = this.now();
    if (rescan) await this.scan(now);
    let changed = false;
    for (const file of this.files.values()) {
      if (rescan || file.mtimeMs >= now - HOT_FILE_MS) {
        if (await this.tail(file)) changed = true;
      }
    }
    return changed;
  }

  private async scan(now: number): Promise<void> {
    const found = new Map<string, LogFile>();
    for (const root of this.roots) {
      const { files } = await scanLogRoot({ ...root, archived: false }, {
        maxDepth: MAX_SCAN_DEPTH, cutoff: now - FILE_LOOKBACK_MS,
      });
      for (const file of files) if (!found.has(file.path)) found.set(file.path, file);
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
  }

  private async tail(file: TrackedFile): Promise<boolean> {
    const current = await statLogFile(file.path, file.source).catch(() => null);
    if (!current) return false;
    Object.assign(file, resetLogPosition(file, current) ? track(current) : current);
    if (file.size <= file.offset) return false;

    let emitted = false;
    const sink = (call: NativeLogCall, previous: NativeLogCall | null) => {
      emitted = true;
      this.onCall(call, previous);
    };
    await this.reader.readNative(file, (line) => {
      if (file.source === "codex") parseCodexLine(line, file.state, sink);
      else if (file.source === "pi" || file.source === "omp") parsePiLine(line, file.source, file.state, sink);
    });
    return emitted;
  }
}
