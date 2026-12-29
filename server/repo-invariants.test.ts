import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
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

const ALLOWED_CLIENT_COLOR_LITERALS: Record<string, { max: number; reason: string }> = {
  "client/bots/Options.tsx": { max: 4, reason: "overlay sheet backdrop scrim and shadow color" },
  "client/bots/bot-editor-modal.tsx": { max: 13, reason: "avatar color picker presets, format hint, and mobile sheet scrim" },
  "client/bots/chat-transcript.tsx": { max: 2, reason: "scroll-to-bottom floating button shadow scrim" },
  "client/bots/identity.tsx": { max: 3, reason: "custom avatar badge contrast fallback (#000000/#ffffff)" },
  "client/bots/model.ts": { max: 1, reason: "default custom bot avatar accent seed" },
  "client/bots/native.ts": { max: 13, reason: "host chrome surface mix endpoints and status dot palette" },
  "client/factory/conversation-card.tsx": { max: 3, reason: "legacy PR merge status badge palette" },
  "client/fingerprint/overview-tab.tsx": { max: 19, reason: "legacy fingerprint visual summary card palette" },
  "client/insights/views.tsx": { max: 14, reason: "legacy insights hero card and metric accent palette" },
  "client/live-speed/palette.ts": { max: 78, reason: "categorical chart series color palette" },
  "client/live-speed/quota-card.tsx": { max: 1, reason: "legacy quota bar foreground contrast literal" },
  "client/live-speed/screen.tsx": { max: 2, reason: "legacy live-speed hero foreground contrast literals" },
  "client/live-speed/token-sections.tsx": { max: 9, reason: "legacy token breakdown chart accent literals" },
  "client/observatory/charts.tsx": { max: 9, reason: "chart contrast labels and neutral axis fallback" },
  "client/observatory/kit.tsx": { max: 60, reason: "observatory categorical chart series palette" },
  "client/observatory/preview.ts": { max: 22, reason: "preview harness mock light/dark PluginTheme fixtures" },
  "client/observatory/stats-board.tsx": { max: 18, reason: "legacy stats board hero banner palette" },
  "client/observatory/stats-breakdown.tsx": { max: 6, reason: "legacy stats breakdown card contrast literals" },
  "client/observatory/stats-common.tsx": { max: 8, reason: "legacy stats shared banner contrast literals" },
  "client/observatory/stats-compare.tsx": { max: 9, reason: "legacy stats compare card contrast literals" },
  "client/sidebar-view/upstream-row.tsx": { max: 5, reason: "upstream host badge categorical palette" },
  "client/sidebar-view/use-sidebar-data.ts": { max: 1, reason: "default upstream badge color fallback" },
};

const ALLOWED_RAW_RN_MODAL_FILES = new Set([
  "client/bots/Options.tsx",
  "client/bots/bot-editor-modal.tsx",
]);

const MAX_UNROLED_PRESSABLES: Record<string, number> = {
  "client/bots/bot-editor-modal.tsx": 1,
};

const MAX_ADJACENT_PRIMARY_DANGER_BUTTONS: Record<string, number> = {};

const FORBIDDEN_RAW_RN_CONTROL_IMPORTS = new Set([
  "Button",
  "TouchableOpacity",
  "TouchableHighlight",
  "TouchableWithoutFeedback",
  "Alert",
]);

const COLOR_LITERAL_PATTERN = /(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\brgba?\s*\(|\bhsla?\s*\()/;

const REQUIRED_HOST_COLOR_TOKENS = [
  "surface0",
  "surface1",
  "surface2",
  "border",
  "foreground",
  "foregroundMuted",
  "accent",
  "accentForeground",
  "statusSuccess",
  "statusWarning",
  "statusDanger",
] as const;

const REQUIRED_CONTROLLED_PRIMITIVES = [
  "Card",
  "Button",
  "Badge",
  "StatusDot",
  "SegmentedControl",
  "SearchField",
  "SectionHeader",
  "Notice",
  "ConfirmBar",
] as const;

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

function extractExportedNumericObject(sf: ts.SourceFile, varName: string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== varName || !decl.initializer) continue;
      const expr = ts.isAsExpression(decl.initializer) ? decl.initializer.expression : decl.initializer;
      if (!ts.isObjectLiteralExpression(expr)) continue;
      for (const prop of expr.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
        if (key && ts.isNumericLiteral(prop.initializer)) {
          result[key] = Number(prop.initializer.text);
        }
      }
    }
  }
  return result;
}

function extractExportedNumericConst(sf: ts.SourceFile, varName: string): number | undefined {
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer && ts.isNumericLiteral(decl.initializer)) {
        return Number(decl.initializer.text);
      }
    }
  }
  return undefined;
}

function extractExportedStringUnion(sf: ts.SourceFile, typeName: string): string[] {
  for (const stmt of sf.statements) {
    if (!ts.isTypeAliasDeclaration(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported || stmt.name.text !== typeName || !ts.isUnionTypeNode(stmt.type)) continue;
    return stmt.type.types
      .map((member) => (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal) ? member.literal.text : null))
      .filter((value): value is string => value !== null);
  }
  return [];
}

function extractExportedDeclarations(sf: ts.SourceFile): Set<string> {
  const exported = new Set<string>();
  for (const stmt of sf.statements) {
    const isExported = ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      exported.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          exported.add(decl.name.text);
        }
      }
    }
  }
  return exported;
}

function extractFunctionStringLiterals(sf: ts.SourceFile, fnName: string): string[] {
  const found: string[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isFunctionDeclaration(stmt) || stmt.name?.text !== fnName || !stmt.body) continue;
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteral(node)) {
        found.push(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(stmt.body);
  }
  return found;
}

function unwrapJsxChildElement(child: ts.JsxChild): ts.JsxOpeningLikeElement | null {
  if (ts.isJsxElement(child)) return child.openingElement;
  if (ts.isJsxSelfClosingElement(child)) return child;
  if (ts.isJsxExpression(child) && child.expression) {
    if (
      ts.isBinaryExpression(child.expression) &&
      child.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      const right = child.expression.right;
      if (ts.isJsxSelfClosingElement(right)) return right;
      if (ts.isJsxElement(right)) return right.openingElement;
    }
  }
  return null;
}

function getJsxStringAttr(element: ts.JsxOpeningLikeElement, attrName: string, sf: ts.SourceFile): string | undefined {
  for (const prop of element.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== attrName || !prop.initializer) continue;
    if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
    if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression && ts.isStringLiteral(prop.initializer.expression)) {
      return prop.initializer.expression.text;
    }
  }
  return undefined;
}

test("design contract artifacts exist, stay compact, and align with client/ui/tokens.ts and primitives.tsx", async () => {
  const lockPath = join(ROOT, ".design", "design.lock.json");
  const tokensJsonPath = join(ROOT, ".design", "tokens.json");
  const contractPath = join(ROOT, ".design", "DESIGN_CONTRACT.md");
  const tokensSourcePath = join(ROOT, "client", "ui", "tokens.ts");
  const primitivesSourcePath = join(ROOT, "client", "ui", "primitives.tsx");
  const columnsSourcePath = join(ROOT, "client", "bots", "columns.ts");

  const [lockRaw, tokensJsonRaw, contractRaw, tokensSource, primitivesSource, columnsSource] = await Promise.all([
    readFile(lockPath, "utf8"),
    readFile(tokensJsonPath, "utf8"),
    readFile(contractPath, "utf8"),
    readFile(tokensSourcePath, "utf8"),
    readFile(primitivesSourcePath, "utf8"),
    readFile(columnsSourcePath, "utf8"),
  ]);

  const lock = JSON.parse(lockRaw) as {
    schema_version?: string;
    project?: string;
    platform_pack?: string;
    stack_adapter?: string;
    style_pack?: string;
    version?: string;
    last_verified?: string;
    source_tokens_module?: string;
    tokens_file?: string;
    contract_file?: string;
    primitives_modules?: string[];
    shell_modules?: string[];
    icon_system?: { library?: string; component?: string; source?: string; forbidden_imports?: string[] };
    typography?: { max_font_sizes_per_view?: number; max_font_weights_per_view?: number; defined_scale_tokens?: string[] };
    tiers?: Record<string, { scope?: string; gates?: string[] }>;
    thresholds?: {
      contract_max_lines?: number;
      max_primary_cta_per_view?: number;
      min_contrast_text_aa?: number;
      adjacent_header_height_px?: number;
      viewports?: string[];
      themes?: string[];
    };
  };

  assert.ok(lock.schema_version && lock.schema_version.length > 0, "design.lock.json requires schema_version");
  assert.equal(lock.project, "paseo-plus", "design.lock.json project must be paseo-plus");
  assert.equal(lock.platform_pack, "plugin-host", "design.lock.json platform_pack must be plugin-host");
  assert.ok(lock.stack_adapter && lock.style_pack && lock.version, "design.lock.json requires stack_adapter, style_pack, and version");
  assert.match(lock.last_verified ?? "", /^\d{4}-\d{2}-\d{2}$/, "design.lock.json last_verified must be ISO YYYY-MM-DD");
  assert.equal(lock.source_tokens_module, "client/ui/tokens.ts");
  assert.equal(lock.tokens_file, ".design/tokens.json");
  assert.equal(lock.contract_file, ".design/DESIGN_CONTRACT.md");
  assert.ok(Array.isArray(lock.primitives_modules) && lock.primitives_modules.includes("client/ui/primitives.tsx"));
  assert.ok(Array.isArray(lock.shell_modules) && lock.shell_modules.length > 0);
  assert.equal(lock.icon_system?.component, "Icon");
  assert.equal(lock.icon_system?.source, "@getpaseo/plugin/client/ui");
  assert.ok(lock.icon_system?.forbidden_imports?.includes("lucide-react-native"));
  assert.ok(lock.icon_system?.forbidden_imports?.includes("react-native-svg"));
  assert.ok((lock.typography?.max_font_sizes_per_view ?? 99) <= 4, "max_font_sizes_per_view must be <= 4");
  for (const tier of ["S", "M", "L"]) {
    assert.ok(lock.tiers?.[tier]?.scope && (lock.tiers?.[tier]?.gates?.length ?? 0) > 0, `design.lock.json missing tier ${tier}`);
  }
  const contractMaxLines = lock.thresholds?.contract_max_lines ?? 120;
  assert.ok(contractMaxLines <= 120, "design.lock.json thresholds.contract_max_lines must be <= 120");
  assert.ok((lock.thresholds?.min_contrast_text_aa ?? 0) >= 4.5, "design.lock.json min_contrast_text_aa must be >= 4.5");
  assert.ok((lock.thresholds?.viewports?.length ?? 0) >= 2, "design.lock.json requires wide and narrow viewports");
  assert.ok(lock.thresholds?.themes?.includes("light") && lock.thresholds?.themes?.includes("dark"));

  const localRefs = [
    lock.source_tokens_module,
    ...(lock.primitives_modules ?? []),
    ...(lock.shell_modules ?? []),
  ].filter((ref): ref is string => typeof ref === "string" && (ref.startsWith("client/") || ref.startsWith("shared/") || ref.startsWith("server/")));
  for (const ref of localRefs) {
    await access(join(ROOT, ref));
  }

  const contractLines = contractRaw.trimEnd().split("\n");
  assert.ok(contractLines.length > 0, "DESIGN_CONTRACT.md must not be empty");
  assert.ok(
    contractLines.length <= Math.min(120, contractMaxLines),
    `DESIGN_CONTRACT.md has ${contractLines.length} lines (max ${Math.min(120, contractMaxLines)})`,
  );
  for (const needle of [".design/design.lock.json", ".design/tokens.json", "client/ui/tokens.ts", "client/ui/primitives.tsx"]) {
    assert.ok(contractRaw.includes(needle), `DESIGN_CONTRACT.md must reference ${needle}`);
  }

  const tokensJson = JSON.parse(tokensJsonRaw) as {
    $metadata?: { sourceTokensModule?: string; wcagContrastFallback?: { minContrastRatio?: number } };
    color?: {
      host?: Record<string, { $type?: string; $value?: string }>;
      derived?: {
        statusInfoLight?: { $value?: string };
        statusInfoDark?: { $value?: string };
        toneMap?: Record<string, { $value?: string }>;
      };
    };
    font?: Record<string, { $type?: string; $value?: string }>;
    space?: Record<string, { $type?: string; $value?: string }>;
    radius?: Record<string, { $type?: string; $value?: string }>;
    stroke?: Record<string, { $type?: string; $value?: string }>;
    layout?: { panelHeaderHeight?: { $value?: string } };
  };

  assert.equal(tokensJson.$metadata?.sourceTokensModule, "client/ui/tokens.ts");
  assert.ok((tokensJson.$metadata?.wcagContrastFallback?.minContrastRatio ?? 0) >= 4.5);

  const tokensSf = parseSourceFile(tokensSourcePath, tokensSource);
  const primitivesSf = parseSourceFile(primitivesSourcePath, primitivesSource);
  const columnsSf = parseSourceFile(columnsSourcePath, columnsSource);

  for (const key of REQUIRED_HOST_COLOR_TOKENS) {
    assert.ok(tokensJson.color?.host?.[key]?.$value, `.design/tokens.json missing color.host.${key}`);
  }

  const sourceTones = extractExportedStringUnion(tokensSf, "Tone").sort();
  const jsonTones = Object.keys(tokensJson.color?.derived?.toneMap ?? {}).sort();
  assert.deepEqual(jsonTones, sourceTones, ".design/tokens.json color.derived.toneMap must match Tone union in client/ui/tokens.ts");

  const statusInfoHexes = extractFunctionStringLiterals(tokensSf, "statusInfoColor");
  assert.ok(
    tokensJson.color?.derived?.statusInfoLight?.$value && statusInfoHexes.includes(tokensJson.color.derived.statusInfoLight.$value),
    ".design/tokens.json statusInfoLight must match statusInfoColor() in client/ui/tokens.ts",
  );
  assert.ok(
    tokensJson.color?.derived?.statusInfoDark?.$value && statusInfoHexes.includes(tokensJson.color.derived.statusInfoDark.$value),
    ".design/tokens.json statusInfoDark must match statusInfoColor() in client/ui/tokens.ts",
  );

  for (const group of ["font", "space", "radius", "stroke"] as const) {
    const sourceValues = extractExportedNumericObject(tokensSf, group);
    const jsonGroup = tokensJson[group] ?? {};
    const expected = Object.fromEntries(Object.entries(sourceValues).map(([k, v]) => [k, `${v}px`]));
    const actual = Object.fromEntries(Object.entries(jsonGroup).map(([k, entry]) => [k, entry.$value]));
    assert.deepEqual(actual, expected, `.design/tokens.json ${group} scale must align 1:1 with client/ui/tokens.ts`);
  }

  assert.deepEqual(
    lock.typography?.defined_scale_tokens,
    Object.keys(extractExportedNumericObject(tokensSf, "font")),
    "design.lock.json typography.defined_scale_tokens must match font scale in client/ui/tokens.ts",
  );

  const panelHeaderHeight = extractExportedNumericConst(columnsSf, "PANEL_HEADER_HEIGHT");
  assert.equal(lock.thresholds?.adjacent_header_height_px, panelHeaderHeight, "design.lock.json adjacent_header_height_px must match PANEL_HEADER_HEIGHT");
  assert.equal(tokensJson.layout?.panelHeaderHeight?.$value, `${panelHeaderHeight}px`, ".design/tokens.json panelHeaderHeight must match PANEL_HEADER_HEIGHT");

  const exportedPrimitives = extractExportedDeclarations(primitivesSf);
  for (const primitive of REQUIRED_CONTROLLED_PRIMITIVES) {
    assert.ok(exportedPrimitives.has(primitive), `client/ui/primitives.tsx must export controlled primitive ${primitive}`);
  }
});

test("client UI modules forbid introducing new hardcoded hex/rgb/hsl color literals outside token modules", async () => {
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
    if (rel === "client/ui/tokens.ts") continue;
    seen.add(rel);
    const content = await readFile(file, "utf8");
    const sf = parseSourceFile(file, content);

    const hits: { line: number; text: string }[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteralLike(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        if (COLOR_LITERAL_PATTERN.test(node.text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({ line, text: node.text });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const baseline = ALLOWED_CLIENT_COLOR_LITERALS[rel]?.max ?? 0;
    if (hits.length > baseline) {
      const sample = hits.slice(0, 5).map((h) => `L${h.line}:${JSON.stringify(h.text)}`).join(", ");
      violations.push(
        `${rel} has ${hits.length} hardcoded color literal(s) (max allowed ${baseline}: ${sample}); consume createUiTokens(theme) from client/ui/tokens.ts`,
      );
    } else if (hits.length < baseline) {
      violations.push(
        `${rel} reduced hardcoded color literals to ${hits.length} (baseline ${baseline}); lower ALLOWED_CLIENT_COLOR_LITERALS to ratchet the ceiling down`,
      );
    }
  }

  for (const rel of Object.keys(ALLOWED_CLIENT_COLOR_LITERALS)) {
    if (!seen.has(rel)) {
      violations.push(`${rel} no longer exists; remove it from ALLOWED_CLIENT_COLOR_LITERALS`);
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("client UI enforces controlled primitives and anti-footgun interaction guardrails", async () => {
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

    let unroledPressables = 0;
    const unroledLines: number[] = [];
    let adjacentPrimaryDanger = 0;
    const adjacentLines: number[] = [];

    const visit = (node: ts.Node) => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === "react-native" &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        for (const el of node.importClause.namedBindings.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          if (FORBIDDEN_RAW_RN_CONTROL_IMPORTS.has(importedName)) {
            violations.push(
              `${rel}:${line} forbidden react-native control import "${importedName}"; use controlled primitives from client/ui/primitives.tsx`,
            );
          }
          if (importedName === "Modal" && !ALLOWED_RAW_RN_MODAL_FILES.has(rel)) {
            violations.push(
              `${rel}:${line} forbidden raw react-native Modal import; use host Modal from @getpaseo/plugin/client/ui`,
            );
          }
        }
      }

      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        if (node.tagName.getText(sf) === "Pressable") {
          const hasRole = node.attributes.properties.some(
            (prop) => ts.isJsxAttribute(prop) && prop.name.getText(sf) === "accessibilityRole",
          );
          if (!hasRole) {
            unroledPressables += 1;
            unroledLines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
          }
        }
      }

      if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
        const childElements = node.children
          .map(unwrapJsxChildElement)
          .filter((el): el is ts.JsxOpeningLikeElement => el !== null);
        for (let i = 0; i < childElements.length - 1; i += 1) {
          const first = childElements[i]!;
          const second = childElements[i + 1]!;
          if (first.tagName.getText(sf) === "Button" && second.tagName.getText(sf) === "Button") {
            const v1 = getJsxStringAttr(first, "variant", sf) ?? "secondary";
            const v2 = getJsxStringAttr(second, "variant", sf) ?? "secondary";
            if ((v1 === "primary" && v2 === "danger") || (v1 === "danger" && v2 === "primary")) {
              adjacentPrimaryDanger += 1;
              adjacentLines.push(sf.getLineAndCharacterOfPosition(first.getStart(sf)).line + 1);
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);

    const maxUnroled = MAX_UNROLED_PRESSABLES[rel] ?? 0;
    if (unroledPressables > maxUnroled) {
      violations.push(
        `${rel} has ${unroledPressables} <Pressable> without accessibilityRole at line(s) ${unroledLines.join(", ")} (max ${maxUnroled}); use Button primitive or declare accessibilityRole`,
      );
    } else if (unroledPressables < maxUnroled) {
      violations.push(
        `${rel} reduced unroled <Pressable> count to ${unroledPressables} (baseline ${maxUnroled}); lower MAX_UNROLED_PRESSABLES`,
      );
    }

    const maxAdjacent = MAX_ADJACENT_PRIMARY_DANGER_BUTTONS[rel] ?? 0;
    if (adjacentPrimaryDanger > maxAdjacent) {
      violations.push(
        `${rel} places variant="danger" adjacent to variant="primary" at line(s) ${adjacentLines.join(", ")} (max ${maxAdjacent}); isolate destructive actions with ConfirmBar or opposite action-bar edges`,
      );
    } else if (adjacentPrimaryDanger < maxAdjacent) {
      violations.push(
        `${rel} reduced adjacent primary+danger buttons to ${adjacentPrimaryDanger} (baseline ${maxAdjacent}); lower MAX_ADJACENT_PRIMARY_DANGER_BUTTONS`,
      );
    }
  }

  for (const rel of ALLOWED_RAW_RN_MODAL_FILES) {
    if (!seen.has(rel)) {
      violations.push(`${rel} no longer exists; remove it from ALLOWED_RAW_RN_MODAL_FILES`);
    }
  }
  for (const rel of Object.keys(MAX_UNROLED_PRESSABLES)) {
    if (!seen.has(rel)) {
      violations.push(`${rel} no longer exists; remove it from MAX_UNROLED_PRESSABLES`);
    }
  }
  for (const rel of Object.keys(MAX_ADJACENT_PRIMARY_DANGER_BUTTONS)) {
    if (!seen.has(rel)) {
      violations.push(`${rel} no longer exists; remove it from MAX_ADJACENT_PRIMARY_DANGER_BUTTONS`);
    }
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});
