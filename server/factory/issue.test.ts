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
  createRemoteIssue, detectIssueTarget, ensureClosesClause, formatIssueDraft, parseGitRemote, resolveExistingIssue,
  sanitizePublicIssueText,
} = await import("./issue");
const { createFactoryRun } = await import("./state-machine");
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

test("Gitea issue lookup binds only the requested top-level identity on the workspace instance", async () => {
  for (const host of ["https://forge.example.org", "https://forge.example.org:8443", "http://forge.example.org:3000"]) {
    const target = { ...parseGitRemote(host + "/example/demo.git")!, visibility: "private" as const };
    const url = host + "/example/demo/issues/12";
    const api = host + "/api/v1/repos/example/demo/issues/12";
    const lookup = async (stdout: string) => {
      const calls: string[][] = [];
      const issue = await resolveExistingIssue("repo", target, 12, async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { stdout, stderr: "" };
      });
      assert.deepEqual(calls, [["gt", "api", "repos/example/demo/issues/12", "--host", host, "--no-input"]]);
      assert.equal(issue.number, 12);
      return issue.url;
    };
    for (const first of [{ url: api }, { body: "See " + host + "/example/demo/issues/13" }]) {
      assert.equal(await lookup(JSON.stringify({ ...first, number: 12, html_url: url })), url);
    }
    for (const invalid of [
      { number: 13, html_url: url.replace("/12", "/13") }, { number: 13, html_url: url },
      { number: "12", html_url: url }, { number: 12, url }, { number: 12, html_url: api },
      { number: 12, html_url: url.replace("/12", "/13") }, { number: 12, html_url: url.replace("demo", "other") },
      { number: 12, html_url: url.replace("forge", "other") }, { number: 12, html_url: url + "?next=13" },
      { number: 12, body: url }, { nested: { number: 12, html_url: url } },
    ]) assert.equal(await lookup(JSON.stringify(invalid)), null);
    assert.equal(await lookup("Created #12 " + url), null);
  }
});

test("formatIssueDraft uses distilled intake issue fields and never dumps raw prompts or factory attribution", () => {
  const localPath = ["", "Users", "demo", "worktrees", "feature"].join("/");
  const volumePath = ["", "Volumes", "Disk", "projects", "demo"].join("/");
  const privateHost = [192, 168, 41, 50].join(".");
  const otherHost = [10, 0, 0, 8].join(".");
  const rawPrompt = `帮我排查下 ${localPath} 里的问题，参考上次 ${privateHost} 跑过的工厂任务，列出修复计划`;
  const run = createFactoryRun({
    id: "run-12345678",
    workspaceId: "w1",
    workspaceName: "demo",
    projectName: "acme/app",
    cwd: "repo",
    requirement: rawPrompt,
  }, "2026-12-14T14:00:00.000Z");
  run.acceptanceCriteria = [
    "Fix runtime pluginId resolution without hardcoding.",
    `Verify tests cleanly outside ${volumePath} on ${otherHost}.`,
  ];

  const drafted = formatIssueDraft(run, {
    title: "Fix runtime pluginId resolution in factory provider",
    body: "## Background\n\nResolve pluginId dynamically when appending timeline cards.",
    summary: "Scoped to provider pluginId resolution and regression tests.",
  });
  assert.equal(drafted.title, "Fix runtime pluginId resolution in factory provider");
  assert.match(drafted.body, /## Background/);
  assert.match(drafted.body, /## Acceptance Criteria/);
  assert.doesNotMatch(drafted.body, /帮我排查下/);
  assert.doesNotMatch(drafted.body, /Created by Paseo Software Factory/);
  assert.doesNotMatch(drafted.body, /192\.168\.41\.50|10\.0\.0\.8/);
  assert.ok(!drafted.body.includes(localPath));
  assert.ok(!drafted.body.includes(volumePath));

  const fallback = formatIssueDraft(run, {
    title: rawPrompt,
    body: rawPrompt,
    summary: "Distilled scope: fix provider timeline append and add regression tests.",
  });
  assert.equal(fallback.title, "Distilled scope: fix provider timeline append and add regression tests.");
  assert.match(fallback.body, /## Summary/);
  assert.match(fallback.body, /Distilled scope/);
  assert.doesNotMatch(fallback.body, /帮我排查下/);
  assert.doesNotMatch(fallback.body, /Created by Paseo Software Factory/);

  const multiline = "原始需求第一行\n后续说明";
  const safe = formatIssueDraft({ ...run, requirement: multiline, title: "原始需求第一行" },
    { title: multiline, body: multiline, summary: "Fix timeline startup" });
  assert.equal(safe.title, "Fix timeline startup");
  assert.doesNotMatch(safe.body, /原始需求/);

  const sanitized = sanitizePublicIssueText(
    `See ${localPath} at ${privateHost}\nCreated by Paseo Software Factory (standard-delivery, run 12345678).\nCo-Authored-By: Bot <bot@example.com>`,
  );
  assert.equal(sanitized, "See [local-path] at [private-ip]");
});

test("public issue fields redact complete authentication headers including multi-value cookies", () => {
  const run = createFactoryRun({
    id: "headers", workspaceId: "w", projectName: "app", workspaceName: "demo", cwd: "repo", requirement: "检查记录",
  }, "2026-12-15T00:00:00Z");
  run.acceptanceCriteria = ["Set-Cookie: session=DEMO_ONLY; Secure; SameSite=Lax"];
  for (const header of [
    "Cookie: sid=DEMO_ONLY; second=MORE_DATA", "Authorization: Basic DEMO_ONLY",
    "Authorization: Bearer DEMO_ONLY", "authorization : Token DEMO_ONLY",
    "Proxy-Authorization: Digest username=DEMO_ONLY, nonce=MORE_DATA",
    "curl -H 'X-Api-Key: DEMO_ONLY'", "X-Auth-Token: DEMO_ONLY", '"Cookie": "DEMO_ONLY"',
  ]) {
    const draft = formatIssueDraft(run, { title: "Trace Cookie: sid=DEMO_ONLY", body: "## 记录\n" + header + "\n下一行" });
    assert.doesNotMatch(JSON.stringify(draft), /DEMO_ONLY|MORE_DATA|SameSite/, header);
    assert.match(draft.body, /## 记录[\s\S]*下一行/);
  }
  assert.equal(sanitizePublicIssueText("Check Cookie parsing and Authorization handling"), "Check Cookie parsing and Authorization handling");
});

test("credential headers span Markdown, quoted text, split JSON values and folded cookies", () => {
  const run = createFactoryRun({
    id: "split", workspaceId: "w", projectName: "app", workspaceName: "demo", cwd: "repo", requirement: "检查记录",
  }, "now");
  for (const text of [
    '"Authorization"\n :\n  "Basic DEMO_ONLY",', "__Authorization__: Basic DEMO_ONLY",
    '"Authorization":\n  "Basic DEMO_ONLY",', "**Authorization**: Basic DEMO_ONLY",
    "> **Authorization:** Bearer DEMO_ONLY", "`Authorization`: Token DEMO_ONLY",
    "Cookie: sid=DEMO_ONLY;\n  user=MORE_DATA;\nother=MORE_DATA", "> Cookie:\n> sid=DEMO_ONLY;\n>  second=MORE_DATA",
    'Set-Cookie: sid=DEMO_ONLY;\n  Secure; Extra=MORE_DATA',
  ]) {
    const draft = formatIssueDraft(run, { body: "## Trace\n" + text + "\n\nKeep this paragraph." });
    assert.doesNotMatch(draft.body, /DEMO_ONLY|MORE_DATA/);
    assert.match(draft.body, /Keep this paragraph/);
    assert.equal(sanitizePublicIssueText(draft.body), draft.body);
  }
});

test("ambiguous header values halt draft generation", () => {
  for (const value of ['"Authorization":\n [\n "Basic TEST"\n ]', 'Cookie: "unfinished', "Authorization:\n\nopaque"]) {
    assert.throws(() => sanitizePublicIssueText(value), /停止建单/);
  }
});

test("final issue command refuses ambiguous or unsanitized data without calling the runner", async () => {
  const target = { host: "github.com", owner: "example", repo: "demo", slug: "example/demo",
    platform: "github" as const, visibility: "public" as const };
  let sends = 0;
  for (const [title, body] of [["Cookie: value", "Details"], ["Trace", "Authorization:\n[\n\"Basic DEMO\"\n]"]]) {
    await assert.rejects(createRemoteIssue("repo", target, title, body, async () => {
      sends++;
      return { stdout: "", stderr: "" };
    }), /脱敏|停止建单/);
  }
  assert.equal(sends, 0);
});

test("Markdown header delimiters and fenced values never reach issue command arguments", async () => {
  const run = createFactoryRun({
    id: "markdown", workspaceId: "w", projectName: "app", workspaceName: "demo", cwd: "repo", requirement: "记录故障",
  }, "now");
  const target = { ...parseGitRemote("https://github.com/example/demo")!, visibility: "public" as const };
  const calls: string[][] = [];
  const send = async (text: string) => {
    const draft = formatIssueDraft(run, { body: "## Trace\n" + text + "\n\nKeep this paragraph." });
    await createRemoteIssue("repo", target, draft.title, draft.body, async (_, args) => {
      calls.push(args);
      return { stdout: "https://github.com/example/demo/issues/3", stderr: "" };
    });
  };
  for (const header of [
    "`Authorization:`\nBasic DEMO_ONLY", "Authorization:\n~~~\nBasic DEMO_ONLY\n~~~",
    "**Authorization:**\n```text\nBasic DEMO_ONLY\n```",
  ]) {
    await send(header);
    const args = calls.pop()!;
    assert.doesNotMatch(args.join("\n"), /DEMO_ONLY|MORE_DATA/);
    assert.match(args[args.indexOf("--body") + 1], /REDACTED HEADER[\s\S]*Keep this paragraph/);
  }
  for (const header of ["Authorization:\n~~~\nBasic DEMO_ONLY", "`Authorization:`\n```\nBasic DEMO_ONLY\n~~~",
    "Authorization: Basic\nDEMO_ONLY", "*Authorization:*\nBearer\nDEMO_ONLY",
    "> __Authorization:__\n> `Basic`\n> DEMO_ONLY", "Authorization: Basic\n~~~\nDEMO_ONLY\n~~~",
    "`Cookie:`\nCookie\nsid=DEMO_ONLY;\n  second=MORE_DATA",
    "Authorization: Bearer\n", "Cookie:\nCookie\n", "[REDACTED HEADER]\nBasic DEMO_ONLY",
    '"Authorization":"unfinished', "Authorization:\n~~~\nBasic\n~~~\nDEMO_ONLY"]) {
    await assert.rejects(send(header), /停止建单/);
  }
  assert.equal(calls.length, 0);
});

test("ambiguous credential fences and decorated schemes stop before issue submission", async () => {
  const run = createFactoryRun({
    id: "fenced", workspaceId: "w", projectName: "app", workspaceName: "demo", cwd: "repo", requirement: "记录故障",
  }, "now");
  const target = { ...parseGitRemote("https://github.com/example/demo")!, visibility: "public" as const };
  const sent: string[][] = [];
  const send = async (lines: string[]) => {
    const draft = formatIssueDraft(run, { body: ["## Trace", ...lines, "", "Keep this paragraph."].join("\n") });
    await createRemoteIssue("repo", target, draft.title, draft.body, async (_, args) => {
      sent.push(args);
      return { stdout: "https://github.com/example/demo/issues/3", stderr: "" };
    });
  };
  for (const marker of ["```", "~~~"]) {
    for (const fake of ["> " + marker, "    " + marker, "\t" + marker, marker + " extra", marker.slice(1)]) {
      await assert.rejects(send(["Authorization:", marker, "Basic DEMO_ONLY", fake, "MORE_DATA"]), /停止建单/);
    }
    await send(["Authorization:", marker, "Basic DEMO_ONLY", "> " + marker, "MORE_DATA", marker]);
    assert.doesNotMatch(sent.pop()!.join("\n"), /DEMO_ONLY|MORE_DATA/);
    await assert.rejects(send(["> Authorization:", "> " + marker, "> Basic DEMO_ONLY", marker, "MORE_DATA"]), /停止建单/);
    for (const scheme of ["`Basic`", "**Bearer**", "_Token_", "~~Cookie~~", "` **Basic** `"]) {
      await assert.rejects(send(["Authorization:", marker, scheme, marker, "MORE_DATA"]), /停止建单/);
    }
    assert.equal(sent.length, 0);
    for (const [open, prefix] of [["", ""], ["> ", "> "], ["- ", "  "], ["> 1. ", ">    "]]) {
      await send(["Authorization:", open + marker + "text", prefix + "Basic DEMO_ONLY", prefix + "MORE_DATA",
        prefix + "   " + marker + marker[0] + "\t"]);
      const args = sent.pop()!;
      assert.doesNotMatch(args.join("\n"), /DEMO_ONLY|MORE_DATA/);
      assert.match(args.join("\n"), /Keep this paragraph/);
    }
  }
});

test("cross-line credential markup fails before any issue command can receive the continuation", async () => {
  const run = createFactoryRun({
    id: "inline", workspaceId: "w", projectName: "app", workspaceName: "demo", cwd: "repo", requirement: "记录故障",
  }, "now");
  const target = { ...parseGitRemote("https://github.com/example/demo")!, visibility: "public" as const };
  const sent: string[][] = [];
  async function submit(header: string) {
    const draft = formatIssueDraft(run, { body: "## Trace\n" + header + "\n\nKeep this paragraph." });
    await createRemoteIssue("repo", target, draft.title, draft.body, async (_, args) => {
      sent.push(args);
      return { stdout: "#3", stderr: "" };
    });
  }
  for (const header of [
    "Authorization: **Basic**\\\nDEMO_ONLY", "Authorization: Basic  \nDEMO_ONLY",
    "Authorization: Basic DEMO_ONLY  \nMORE_DATA", "Authorization:  \nBasic DEMO_ONLY",
    "Authorization:\nBearer DEMO_ONLY\\\nMORE_DATA", "Authorization: <em>Basic\nDEMO_ONLY</em>",
    "Authorization: <span\nDEMO_ONLY", "Authorization: <b>Basic</b>\nDEMO_ONLY",
    "Authorization: - **Basic**\nDEMO_ONLY", "Authorization: ~Basic~&nbsp;\nDEMO_ONLY",
    "Authorization: **Basic**\nDEMO_ONLY", '\"Authorization\": \"Bearer\",\nDEMO_ONLY',
    "Cookie: sid=ok;\n  part=DEMO_ONLY  \nMORE_DATA",
  ]) await assert.rejects(submit(header), /停止建单/);
  assert.equal(sent.length, 0);
  for (const marker of ["```", "~~~"]) {
    for (const value of ["Bearer DEMO-_XYZ", "Bearer DEMO-*XYZ", "Bearer DEMO-~XYZ"]) {
      await submit(["Authorization:", marker, value, marker].join("\n"));
      const args = sent.pop()!;
      assert.doesNotMatch(args.join("\n"), /DEMO-|XYZ/);
      assert.match(args[args.indexOf("--body") + 1], /REDACTED HEADER[\s\S]*Keep this paragraph/);
    }
  }
  for (const marker of ["**", "__", "*", "_", "`", "``", "~", "~~", "**`"]) {
    const end = [...marker].reverse().join("");
    for (const header of [
      "Authorization: " + marker + "Basic\nDEMO_ONLY" + end,
      "Authorization: " + marker + "Bearer\nDEMO_ONLY",
      "> **Authorization**: " + marker + "Token\n> DEMO_ONLY" + end,
      "Cookie: sid=" + marker + "part\nDEMO_ONLY" + end,
      "Authorization:\n" + marker + "Basic\nDEMO_ONLY" + end,
      "Authorization: Basic " + marker + "part\nDEMO_ONLY" + end,
    ]) await assert.rejects(submit(header), /停止建单/);
    assert.equal(sent.length, 0);
    await submit("**Authorization**: " + marker + "Basic DEMO_ONLY" + end);
    const args = sent.pop()!;
    assert.doesNotMatch(args.join("\n"), /DEMO_ONLY/);
    assert.match(args[args.indexOf("--body") + 1], /Keep this paragraph/);
  }
});
