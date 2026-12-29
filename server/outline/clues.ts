import { redactSecrets } from "../next-prompt/predictor";

const links = /https?:\/\/[\w.:-]+\/(?:[\w.~-]+\/)+(?:pulls?|merge_requests)\/\d+\b/gi;
const runs = /(?:\brun[ _-]?id|(?:工厂\s*run|\bfactory[-_ ]run)(?:[ _-]?id)?)\b["']?(?:\s*([:：=#])\s*|\s+)["']?([a-z0-9][\w-]{0,127})\b/gi;
const paths = /(?:^|[\s("'`\[=：:])((?:(?:[A-Za-z]:|~|\.{1,2})?[\\/])?(?:[\w.@+-]+[\\/])*[\w@+-]+(?:\.[\w-]+)*\.[a-z][a-z0-9]{0,11})(?=$|[\s)`"'\],:;。；、，!?])/gi;

export function extractClues(text: string) {
  const values = new Set<string>();
  const clean = redactSecrets(text);
  for (const [url] of clean.matchAll(links)) values.add(url);
  for (const [, separator, id] of clean.matchAll(runs)) {
    if (separator || /[\d_-]/.test(id)) values.add("Run " + id);
  }
  for (const [, path] of clean.replace(/https?:\/\/\S+/gi, " ").matchAll(paths)) {
    if (/[\\/]/.test(path) || /\.(?:[mc]?[jt]sx?|py|rs|go|java|swift|sh|css|md|json|toml|ya?ml|sql|html|vue|c|cpp|h)$/i.test(path)) {
      values.add(path);
    }
  }
  return [...values];
}
