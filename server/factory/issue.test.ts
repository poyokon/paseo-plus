import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { IssueCommandRunner } from "./issue";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const {
  createRemoteIssue, detectIssueTarget, ensureClosesClause, parseGitRemote, resolveExistingIssue,
} = await import("./issue");
loader.deregister();

test("parseGitRemote classifies GitHub and self-hosted Gitea remotes across SSH and HTTPS", () => {
  assert.deepEqual(parseGitRemote("git@github.com:acme/widget.git"), {
    host: "github.com", owner: "acme", repo: "widget", slug: "acme/widget", platform: "github",
  });
  assert.deepEqual(parseGitRemote("https://github.com/acme/widget"), {
    host: "github.com", owner: "acme", repo: "widget", slug: "acme/widget", platform: "github",
  });
  assert.deepEqual(parseGitRemote("ssh://git@git.example.com:2222/team/service.git"), {
    host: "git.example.com", owner: "team", repo: "service", slug: "team/service", platform: "gitea",
  });
  assert.deepEqual(parseGitRemote("https://git.example.com/org/sub/app.git"), {
    host: "git.example.com", owner: "org/sub", repo: "app", slug: "org/sub/app", platform: "gitea",
  });
  assert.equal(parseGitRemote("not-a-remote"), null);
});

test("ensureClosesClause appends Closes #N idempotently", () => {
  assert.equal(ensureClosesClause("Summary", 42), "Summary\n\nCloses #42");
  assert.equal(ensureClosesClause(null, 42), "Closes #42");
  assert.equal(ensureClosesClause("Fixes #42 in body", 42), "Fixes #42 in body");
  assert.equal(ensureClosesClause("Summary\n\ncloses #42", 42), "Summary\n\ncloses #42");
  assert.equal(ensureClosesClause("Summary", null), "Summary");
});

test("detectIssueTarget reads git remote visibility and respects tracker mode", async () => {
  const githubPrivate: IssueCommandRunner = async (cmd, args) => {
    if (cmd === "git") return { stdout: "git@github.com:acme/private-app.git\n", stderr: "" };
    if (cmd === "gh" && args[0] === "repo") return { stdout: JSON.stringify({ isPrivate: true }), stderr: "" };
    throw new Error("unexpected command");
  };
  const ghTarget = await detectIssueTarget("repo", "auto", githubPrivate);
  assert.deepEqual(ghTarget, {
    host: "github.com", owner: "acme", repo: "private-app", slug: "acme/private-app",
    platform: "github", visibility: "private",
  });
  assert.equal(await detectIssueTarget("repo", "gitea", githubPrivate), null);
  assert.equal(await detectIssueTarget("repo", "none", githubPrivate), null);

  const giteaPublic: IssueCommandRunner = async (cmd) => {
    if (cmd === "git") return { stdout: "https://git.example.com/acme/public-app.git\n", stderr: "" };
    if (cmd === "gt") return { stdout: JSON.stringify({ private: false }), stderr: "" };
    throw new Error("unexpected command");
  };
  const gtTarget = await detectIssueTarget("repo", "auto", giteaPublic);
  assert.equal(gtTarget?.platform, "gitea");
  assert.equal(gtTarget?.visibility, "public");
});

test("createRemoteIssue and resolveExistingIssue handle gh and gt outputs cleanly", async () => {
  const ghTarget = {
    host: "github.com", owner: "acme", repo: "app", slug: "acme/app",
    platform: "github" as const, visibility: "public" as const,
  };
  const ghRunner: IssueCommandRunner = async (cmd, args) => {
    if (cmd === "gh" && args[1] === "create") {
      return { stdout: "https://github.com/acme/app/issues/17\n", stderr: "" };
    }
    if (cmd === "gh" && args[1] === "view") {
      return { stdout: JSON.stringify({ number: 17, url: "https://github.com/acme/app/issues/17" }), stderr: "" };
    }
    throw new Error("unexpected");
  };
  assert.deepEqual(await createRemoteIssue("repo", ghTarget, "Title", "Body", ghRunner), {
    platform: "github", number: 17, url: "https://github.com/acme/app/issues/17", visibility: "public",
  });
  assert.deepEqual(await resolveExistingIssue("repo", ghTarget, 17, ghRunner), {
    platform: "github", number: 17, url: "https://github.com/acme/app/issues/17", visibility: "public",
  });

  const gtTarget = {
    host: "git.example.com", owner: "acme", repo: "app", slug: "acme/app",
    platform: "gitea" as const, visibility: "private" as const,
  };
  const gtRunner: IssueCommandRunner = async () => ({
    stdout: "Created issue #9: https://git.example.com/acme/app/issues/9\n", stderr: "",
  });
  assert.deepEqual(await createRemoteIssue("repo", gtTarget, "Title", "Body", gtRunner), {
    platform: "gitea", number: 9, url: "https://git.example.com/acme/app/issues/9", visibility: "private",
  });
});
