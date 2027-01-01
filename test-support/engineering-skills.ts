import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { EngineeringSkill } from "../server/engineering-skills";

export async function skillHome(t: TestContext, skills: EngineeringSkill[], source: "legacy" | "codex" = "legacy") {
  const home = await mkdtemp(join(tmpdir(), "skill-home-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const root = source === "codex" ? join(home, ".codex", "plugins", "poyokon", "skills") : join(home, ".agents", "skills");
  for (const name of skills) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "SKILL.md"), `---\nname: ${name}\n---\nfixture-body-${name}`);
  }
  return root;
}

export function deliveredSkills(prompt: string) {
  return Array.from(prompt.matchAll(/^\[skill:([\w-]+):loaded\]\nfixture-body-\1$/gm), match => match[1]);
}
