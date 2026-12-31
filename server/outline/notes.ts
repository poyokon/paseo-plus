import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { noteText } from "../../shared/outline";

export class Notes {
  private directory: string;
  private writes = Promise.resolve();

  constructor(directory = pluginDataFile("outline-notes")) {
    this.directory = directory;
  }

  private path(agentId: string) {
    return join(this.directory, createHash("sha256").update(agentId).digest("hex") + ".json");
  }

  private async current(agentId: string) {
    try {
      return noteText.parse(JSON.parse(await readFile(this.path(agentId), "utf8")));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
      throw error;
    }
  }

  read(agentId: string) {
    return this.writes.then(() => this.current(agentId));
  }

  save(agentId: string, expected: string, value: string) {
    const result = this.writes.then(async () => {
      const current = await this.current(agentId);
      if (current !== expected) return current;
      await writeJsonAtomic(this.path(agentId), noteText.parse(value));
      return value;
    });
    this.writes = result.then(() => {}, () => {});
    return result;
  }
}
