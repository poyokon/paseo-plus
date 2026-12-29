import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { deepSeek, modelsSchema } from "../../shared/providers";

const catalog = z.object({
  entries: z.array(z.object({ provider: z.object({ id: z.string().max(48), models: modelsSchema }) })).max(32),
});

export function modelKey(id: string): string {
  if (!id.startsWith("[")) return id;
  try {
    const parts: unknown = JSON.parse(id);
    if (Array.isArray(parts) && parts.every(part => typeof part === "string")) {
      return parts.findLast(part => part.trim())?.trim() || "unknown";
    }
  } catch {}
  return id;
}

function labelsFor(entries: z.infer<typeof catalog>["entries"]) {
  const labels = new Map<string, string>();
  for (const { provider } of [{ provider: deepSeek }, ...entries]) {
    for (const { id, label } of provider.models) {
      const key = modelKey(id);
      labels.set(JSON.stringify([provider.id, key]), label);
      labels.set(key, label);
    }
  }
  return {
    digest: createHash("sha256").update(JSON.stringify([...labels])).digest("hex"),
    get: (provider: string, key: string) => labels.get(JSON.stringify([provider, key])) ?? labels.get(key),
  };
}

export const builtinLabels = labelsFor([]);

export function loadModelLabels(directory: string) {
  try {
    const data = readFileSync(join(directory, "acp-providers.json"), "utf8");
    return labelsFor(catalog.parse(JSON.parse(data)).entries);
  } catch {
    return builtinLabels;
  }
}
