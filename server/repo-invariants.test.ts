import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const HTML_JSX_TAGS = new Set([
  "a",
  "article",
  "aside",
  "audio",
  "br",
  "button",
  "canvas",
  "code",
  "div",
  "em",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "img",
  "input",
  "label",
  "li",
  "main",
  "nav",
  "ol",
  "option",
  "p",
  "path",
  "pre",
  "section",
  "select",
  "span",
  "strong",
  "svg",
  "table",
  "tbody",
  "td",
  "textarea",
  "th",
  "thead",
  "tr",
  "ul",
  "video",
]);
const DOM_GLOBALS = new Set(["document", "window", "localStorage", "navigator"]);
const WEB_JSX_ATTRIBUTES = new Set(["className", "onClick"]);

const MAX_USE_EFFECT_COUNTS: Record<string, number> = {
  "client/fingerprint/overview-tab.tsx": 3,
  "client/fingerprint/panel.tsx": 1,
  "client/fingerprint/pills.tsx": 1,
  "client/live-speed/live-rate.tsx": 1,
  "client/live-speed/quota-card.tsx": 1,
  "client/live-speed/screen.tsx": 5,
  "client/next-prompt/settings-screen.tsx": 1,
  "client/sidebar-view/use-device-state.ts": 3,
  "client/sidebar-view/view.tsx": 3,
};

const ALLOWED_SOURCE_COMMENTS: Record<string, number> = {
  "server/live-speed/turn-speed-meter.ts": 1,
  "server/location.ts": 1,
  "server/next-prompt/predictor.ts": 2,
  "server/token-stats/parsers.ts": 1,
};

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function toPosixRel(filePath: string): string {
  return relative(ROOT, filePath).split(sep).join("/");
}

function isTestFile(filePath: string): boolean {
  return filePath.endsWith(".test.ts") || filePath.endsWith(".test.tsx");
}

function parseSourceFile(filePath: string, content: string): ts.SourceFile {
  const kind = filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
}

function collectModuleSpecifiers(sf: ts.SourceFile): { specifier: string; line: number }[] {
  const found: { specifier: string; line: number }[] = [];
  const record = (node: ts.Node, text: string) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    found.push({ specifier: text, line });
  };

  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier, node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      record(node.arguments[0], node.arguments[0].text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      record(node.argument.literal, node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function resolveRelativeTargetDir(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const target = resolve(dirname(fromFile), specifier);
  const rel = toPosixRel(target);
  const top = rel.split("/")[0] ?? "";
  return top;
}

async function collectNonTestSourceFiles(): Promise<string[]> {
  const dirs = await Promise.all([
    walkFiles(join(ROOT, "client")),
    walkFiles(join(ROOT, "server")),
    walkFiles(join(ROOT, "shared")),
  ]);
  return [
    join(ROOT, "index.client.tsx"),
    join(ROOT, "index.server.ts"),
    ...dirs.flat().filter((file) => CODE_EXTENSIONS.has(extname(file)) && !isTestFile(file)),
  ];
}

function collectComments(sf: ts.SourceFile, content: string): { line: number; text: string }[] {
  const seen = new Map<number, { line: number; text: string }>();
  const record = (ranges: readonly ts.CommentRange[] | undefined) => {
    if (!ranges) return;
    for (const range of ranges) {
      if (!seen.has(range.pos)) {
        const line = sf.getLineAndCharacterOfPosition(range.pos).line + 1;
        seen.set(range.pos, { line, text: content.slice(range.pos, range.end) });
      }
    }
  };
  const visit = (node: ts.Node) => {
    record(ts.getLeadingCommentRanges(content, node.pos));
    record(ts.getTrailingCommentRanges(content, node.end));
    if (ts.isJsxExpression(node) && !node.expression) {
      record(ts.getLeadingCommentRanges(content, node.getStart(sf) + 1));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...seen.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => entry);
}

test("root directory contains no stray code modules outside index.client.tsx and index.server.ts", async () => {
  const entries = await readdir(ROOT, { withFileTypes: true });
  const allowed = new Set(["index.client.tsx", "index.server.ts"]);
  const violations = entries
    .filter((entry) => entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name)) && !allowed.has(entry.name))
    .map((entry) => entry.name);
  assert.deepEqual(violations, [], `Unexpected root code modules: ${violations.join(", ")}`);
});

test("client runtime obeys strict boundary and cross-platform React Native rules", async () => {
  const clientFiles = [
    join(ROOT, "index.client.tsx"),
    ...(await walkFiles(join(ROOT, "client"))).filter(
      (file) => CODE_EXTENSIONS.has(extname(file)) && !isTestFile(file),
    ),
  ];

  const violations: string[] = [];
  for (const file of clientFiles) {
    const rel = toPosixRel(file);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);

    for (const { specifier, line } of collectModuleSpecifiers(sf)) {
      if (
        specifier.startsWith("node:") ||
        specifier === "@getpaseo/plugin/server" ||
        specifier.startsWith("@getpaseo/plugin/server/") ||
        specifier === "@getpaseo/client" ||
        specifier.startsWith("@getpaseo/client/") ||
        specifier === "lucide-react-native" ||
        specifier === "react-native-svg"
      ) {
        violations.push(`${rel}:${line} forbidden client import "${specifier}"`);
      }
      const targetDir = resolveRelativeTargetDir(file, specifier);
      if (targetDir === "server" || specifier.endsWith("/index.server") || specifier.endsWith("/index.server.ts")) {
        violations.push(`${rel}:${line} client must not import server module "${specifier}"`);
      }
    }

    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        if (HTML_JSX_TAGS.has(tag)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(`${rel}:${line} forbidden HTML JSX element <${tag}>`);
        }
      } else if (ts.isJsxAttribute(node)) {
        const attrName = node.name.getText(sf);
        if (WEB_JSX_ATTRIBUTES.has(attrName)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(`${rel}:${line} forbidden web JSX attribute ${attrName}`);
        }
      } else if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text)) {
        const parent = node.parent;
        const isPropertyName =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isPropertySignature(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isParameter(parent) && parent.name === node) ||
          (ts.isVariableDeclaration(parent) && parent.name === node) ||
          (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) ||
          (ts.isImportSpecifier(parent)) ||
          (ts.isTypeReferenceNode(parent));
        if (!isPropertyName) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(`${rel}:${line} forbidden DOM global "${node.text}"`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("server runtime obeys strict boundary rules and avoids deprecated hooks", async () => {
  const serverFiles = [
    join(ROOT, "index.server.ts"),
    ...(await walkFiles(join(ROOT, "server"))).filter(
      (file) => CODE_EXTENSIONS.has(extname(file)) && !isTestFile(file),
    ),
  ];

  const violations: string[] = [];
  for (const file of serverFiles) {
    const rel = toPosixRel(file);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);

    for (const { specifier, line } of collectModuleSpecifiers(sf)) {
      if (
        specifier === "react" ||
        specifier.startsWith("react/") ||
        specifier === "react-native" ||
        specifier.startsWith("react-native/") ||
        specifier === "@getpaseo/plugin/client" ||
        specifier.startsWith("@getpaseo/plugin/client/") ||
        specifier === "@getpaseo/client" ||
        specifier.startsWith("@getpaseo/client/")
      ) {
        violations.push(`${rel}:${line} forbidden server import "${specifier}"`);
      }
      const targetDir = resolveRelativeTargetDir(file, specifier);
      if (targetDir === "client" || specifier.endsWith("/index.client") || specifier.endsWith("/index.client.tsx")) {
        violations.push(`${rel}:${line} server must not import client module "${specifier}"`);
      }
    }

    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "server" &&
        (node.expression.name.text === "on" || node.expression.name.text === "before")
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push(`${rel}:${line} use server.addHook instead of deprecated server.${node.expression.name.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("shared modules only import @getpaseo/plugin, zod, or sibling shared modules", async () => {
  const sharedFiles = (await walkFiles(join(ROOT, "shared"))).filter(
    (file) => CODE_EXTENSIONS.has(extname(file)) && !isTestFile(file),
  );

  const violations: string[] = [];
  for (const file of sharedFiles) {
    const rel = toPosixRel(file);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);

    for (const { specifier, line } of collectModuleSpecifiers(sf)) {
      const allowedExternal = specifier === "@getpaseo/plugin" || specifier === "zod";
      const targetDir = resolveRelativeTargetDir(file, specifier);
      if (!allowedExternal && targetDir !== "shared") {
        violations.push(`${rel}:${line} forbidden shared import "${specifier}"`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("test files stay isolated to their own runtime layer", async () => {
  const [clientTests, serverTests, sharedTests] = await Promise.all([
    walkFiles(join(ROOT, "client")).then((files) => files.filter(isTestFile)),
    walkFiles(join(ROOT, "server")).then((files) => files.filter(isTestFile)),
    walkFiles(join(ROOT, "shared")).then((files) => files.filter(isTestFile)),
  ]);

  const violations: string[] = [];

  for (const file of serverTests) {
    const rel = toPosixRel(file);
    const sf = parseSourceFile(file, await readFile(file, "utf8"));
    for (const { specifier, line } of collectModuleSpecifiers(sf)) {
      const targetDir = resolveRelativeTargetDir(file, specifier);
      if (
        targetDir === "client" ||
        specifier.endsWith("/index.client") ||
        specifier.endsWith("/index.client.tsx") ||
        specifier === "react" ||
        specifier.startsWith("react/") ||
        specifier === "react-native" ||
        specifier.startsWith("react-native/") ||
        specifier === "@getpaseo/plugin/client" ||
        specifier.startsWith("@getpaseo/plugin/client/") ||
        specifier === "@getpaseo/client" ||
        specifier.startsWith("@getpaseo/client/")
      ) {
        violations.push(`${rel}:${line} server test must not import client module "${specifier}"`);
      }
    }
  }

  for (const file of clientTests) {
    const rel = toPosixRel(file);
    const sf = parseSourceFile(file, await readFile(file, "utf8"));
    for (const { specifier, line } of collectModuleSpecifiers(sf)) {
      const targetDir = resolveRelativeTargetDir(file, specifier);
      if (
        targetDir === "server" ||
        specifier.endsWith("/index.server") ||
        specifier.endsWith("/index.server.ts") ||
        specifier === "@getpaseo/plugin/server" ||
        specifier.startsWith("@getpaseo/plugin/server/")
      ) {
        violations.push(`${rel}:${line} client test must not import server module "${specifier}"`);
      }
    }
  }

  for (const file of sharedTests) {
    const rel = toPosixRel(file);
    const sf = parseSourceFile(file, await readFile(file, "utf8"));
    for (const { specifier, line } of collectModuleSpecifiers(sf)) {
      const targetDir = resolveRelativeTargetDir(file, specifier);
      if (
        targetDir === "client" ||
        targetDir === "server" ||
        specifier.endsWith("/index.client") ||
        specifier.endsWith("/index.client.tsx") ||
        specifier.endsWith("/index.server") ||
        specifier.endsWith("/index.server.ts") ||
        specifier === "react" ||
        specifier.startsWith("react/") ||
        specifier === "react-native" ||
        specifier.startsWith("react-native/") ||
        specifier === "@getpaseo/plugin/client" ||
        specifier.startsWith("@getpaseo/plugin/client/") ||
        specifier === "@getpaseo/plugin/server" ||
        specifier.startsWith("@getpaseo/plugin/server/")
      ) {
        violations.push(`${rel}:${line} shared test must not import client/server module "${specifier}"`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("non-test source files forbid type and lint escape hatches", async () => {
  const files = await collectNonTestSourceFiles();
  const suppressionPattern = /@ts-(?:ignore|expect-error|nocheck)|eslint-disable|biome-ignore/;
  const violations: string[] = [];

  for (const file of files) {
    const rel = toPosixRel(file);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);

    const visit = (node: ts.Node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push(`${rel}:${line} forbidden "any" type`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    for (const comment of collectComments(sf, content)) {
      if (suppressionPattern.test(comment.text)) {
        violations.push(`${rel}:${comment.line} forbidden suppression comment`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("client modules forbid adding new raw useEffect calls", async () => {
  const clientFiles = [
    join(ROOT, "index.client.tsx"),
    ...(await walkFiles(join(ROOT, "client"))).filter(
      (file) => CODE_EXTENSIONS.has(extname(file)) && !isTestFile(file),
    ),
  ];

  const violations: string[] = [];
  const seen = new Set<string>();

  for (const file of clientFiles) {
    const rel = toPosixRel(file);
    seen.add(rel);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);

    let count = 0;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const isUseEffect =
          (ts.isIdentifier(expr) && expr.text === "useEffect") ||
          (ts.isPropertyAccessExpression(expr) && expr.name.text === "useEffect");
        if (isUseEffect) {
          count += 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const allowed = MAX_USE_EFFECT_COUNTS[rel] ?? 0;
    if (count > allowed) {
      violations.push(
        `${rel} has ${count} raw useEffect call(s) (max allowed ${allowed}); derive state during render, handle events directly, or use an existing subscription/query hook`,
      );
    } else if (count < allowed) {
      violations.push(
        `${rel} reduced raw useEffect calls to ${count} (baseline ${allowed}); lower MAX_USE_EFFECT_COUNTS to ratchet the ceiling down`,
      );
    }
  }

  for (const rel of Object.keys(MAX_USE_EFFECT_COUNTS)) {
    if (!seen.has(rel)) {
      violations.push(`${rel} no longer exists; remove it from MAX_USE_EFFECT_COUNTS`);
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("non-test source files obey strict comment budget and forbid excuse markers", async () => {
  const files = await collectNonTestSourceFiles();
  const excusePattern = /\b(?:TODO|FIXME|HACK|XXX|WORKAROUND|KLUDGE)\b/i;
  const violations: string[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const rel = toPosixRel(file);
    seen.add(rel);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);
    const comments = collectComments(sf, content);

    for (const comment of comments) {
      if (excusePattern.test(comment.text)) {
        violations.push(`${rel}:${comment.line} forbidden excuse/deferred-work comment`);
      }
    }

    const allowed = ALLOWED_SOURCE_COMMENTS[rel] ?? 0;
    if (comments.length > allowed) {
      const lines = comments.map((c) => c.line).join(", ");
      violations.push(
        `${rel} has ${comments.length} comment(s) (max allowed ${allowed}) at line(s) ${lines}; prefer self-documenting code, types, or tests`,
      );
    } else if (comments.length < allowed) {
      violations.push(
        `${rel} reduced comments to ${comments.length} (baseline ${allowed}); lower ALLOWED_SOURCE_COMMENTS to ratchet the ceiling down`,
      );
    }
  }

  for (const rel of Object.keys(ALLOWED_SOURCE_COMMENTS)) {
    if (!seen.has(rel)) {
      violations.push(`${rel} no longer exists; remove it from ALLOWED_SOURCE_COMMENTS`);
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("every unit test file is registered in package.json scripts.test", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
    scripts?: { check?: string; test?: string };
  };
  const testCommand = pkg.scripts?.test ?? "";
  const checkCommand = pkg.scripts?.check ?? "";
  assert.ok(
    checkCommand.includes("typecheck") && checkCommand.includes("test"),
    "package.json scripts.check must run both typecheck and test",
  );
  const allFiles = await walkFiles(ROOT);
  const testFiles = allFiles.filter((file) => isTestFile(file)).map(toPosixRel);
  const missing = testFiles.filter((rel) => !testCommand.includes(rel));
  assert.deepEqual(missing, [], `Unregistered test files in package.json scripts.test: ${missing.join(", ")}`);
});

test("manifest and release version metadata stay aligned", async () => {
  const [pkgRaw, lockRaw, manifestRaw, rpRaw] = await Promise.all([
    readFile(join(ROOT, "package.json"), "utf8"),
    readFile(join(ROOT, "package-lock.json"), "utf8"),
    readFile(join(ROOT, "paseo-plugin.json"), "utf8"),
    readFile(join(ROOT, ".release-please-manifest.json"), "utf8"),
  ]);
  const pkg = JSON.parse(pkgRaw) as { version?: string };
  const lock = JSON.parse(lockRaw) as { version?: string; packages?: Record<string, { version?: string }> };
  const manifest = JSON.parse(manifestRaw) as { id?: string; name?: string; requirements?: { paseo?: string } };
  const rp = JSON.parse(rpRaw) as Record<string, string>;

  assert.ok(manifest.id && manifest.id.trim().length > 0, "paseo-plugin.json requires non-empty id");
  assert.ok(manifest.name && manifest.name.trim().length > 0, "paseo-plugin.json requires non-empty name");
  assert.ok(manifest.requirements?.paseo, "paseo-plugin.json requires requirements.paseo");
  assert.equal(pkg.version, rp["."], "package.json version must match .release-please-manifest.json");
  assert.equal(lock.version, pkg.version, "package-lock.json version must match package.json");
  assert.equal(lock.packages?.[""]?.version, pkg.version, "package-lock.json root package version must match package.json");
});

test("repository contains no personal local paths or private key material", async () => {
  const allFiles = await walkFiles(ROOT);
  const secretTestAllowlist = new Set(["server/next-prompt/predictor.test.ts"]);
  const violations: string[] = [];

  for (const file of allFiles) {
    const rel = toPosixRel(file);
    if (rel === "package-lock.json" || rel === "server/repo-invariants.test.ts") {
      continue;
    }
    const content = await readFile(file, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/\/Volumes\/|\/Users\/[A-Za-z0-9._-]+\//.test(line)) {
        violations.push(`${rel}:${i + 1} contains personal local filesystem path`);
      }
      if (!secretTestAllowlist.has(rel) && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(line)) {
        violations.push(`${rel}:${i + 1} contains private key header`);
      }
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("english docs and manifests contain no CJK characters outside language switcher links", async () => {
  const englishFiles = [
    "README.md",
    "OVERVIEW.md",
    "AGENTS.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CHANGELOG.md",
    "LICENSE",
    "package.json",
    "paseo-plugin.json",
  ];
  const violations: string[] = [];
  for (const rel of englishFiles) {
    const content = await readFile(join(ROOT, rel), "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const sanitized = rel === "README.md"
        ? lines[i]!.replace("[简体中文](README.zh-CN.md)", "")
        : lines[i]!;
      if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(sanitized)) {
        violations.push(`${rel}:${i + 1} contains unexpected CJK text`);
      }
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});
