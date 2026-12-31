import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const text = z.string().trim().min(1);
export const ruleSchema = z.strictObject({
  id: text.regex(/^ap-[a-z0-9-]+$/),
  title: text.max(240),
  category: z.enum(["layout", "state", "color", "hierarchy", "platform", "a11y", "interaction"]),
  severity: z.enum(["P0", "P1", "P2"]),
  platforms: z.array(z.enum(["all", "web", "mobile", "desktop", "plugin", "ios", "android"])).min(1),
  components: z.array(text).min(1),
  dont: text.max(4000),
  do: text.max(4000),
  enforcement: z.enum(["gate1_spec", "gate2_static", "gate3_visual"]),
  graduation_hint: text.max(1000),
});
export type Rule = z.infer<typeof ruleSchema>;
export const sourceUrl = text.max(2048).refine(value => {
  if (!/^https:\/\/[^/\\\s]/.test(value) || /[\\\s#]/.test(value)) return false;
  try {
    const { hostname, username, password } = new URL(value);
    return !username && !password && !value.split("/")[2].includes("@") &&
      /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(hostname) &&
      !/\.(?:localhost|local|internal|home|lan|localdomain|corp|intranet|arpa|onion)$/.test(hostname);
  } catch { return false; }
});
export const designSource = z.strictObject({
  id: text.regex(/^[a-z0-9][a-z0-9_-]{0,79}$/i).refine(id => !(id in Object.prototype)),
  name: text.max(80), url: sourceUrl, enabled: z.boolean(), platforms: ruleSchema.shape.platforms.optional(),
});
export type DesignSource = z.infer<typeof designSource>;
export const defaultSources: DesignSource[] = [
  { id: "apple", name: "Apple HIG", url: "https://developer.apple.com/design/human-interface-guidelines/accessibility.md", enabled: true },
  { id: "fluent", name: "Microsoft Fluent 2", url: "https://fluent2.microsoft.design/accessibility", enabled: true },
  { id: "material", name: "Material 3 Expressive", url: "https://design.google/library/expressive-material-design-google-research", enabled: true },
  { id: "linear", name: "Linear Design", url: "https://linear.app/now/how-we-redesigned-the-linear-ui", enabled: true },
  { id: "geist", name: "Vercel Geist", url: "https://vercel.com/geist/colors", enabled: true },
  { id: "wai", name: "WCAG / WAI", url: "https://www.w3.org/WAI/WCAG22/quickref/", enabled: true },
];
function normalizedUrl(value: string) {
  try { return new URL(value).href; }
  catch { return value; }
}
const sources = z.array(designSource).max(64).refine(list =>
  new Set(list.map(source => source.id)).size === list.length &&
  new Set(list.map(source => normalizedUrl(source.url))).size === list.length);
const sourceState = z.strictObject({
  contentHash: z.string().optional(), lastCheckedAt: z.iso.datetime(),
  status: z.enum(["ok", "unchanged", "error"]), error: text.optional(), addedCount: z.int().nonnegative(),
});
export type SourceState = z.infer<typeof sourceState>;
export const designSettings = z.strictObject({
  sources: sources.default(() => defaultSources.map(source => ({ ...source }))),
  sourceStates: z.record(designSource.shape.id, sourceState).default({}),
  enabled: z.boolean(),
  intervalHours: z.int().min(1).max(720),
  target: text.max(1024).regex(/^(?:~)?\/(?:[^/\0\r\n]+\/)*anti-patterns\.jsonl$/)
    .refine(path => !path.split("/").some(part => [".", "..", ".git"].includes(part))),
});
export const proposal = z.strictObject({
  id: text, fingerprint: text, createdAt: z.iso.datetime(), revision: z.int().nonnegative(),
  status: z.enum(["pending", "applied", "discarded"]),
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("factory-rework"), runId: text }),
    z.strictObject({ kind: z.literal("external-radar"), sourceUrl: z.url({ protocol: /^https$/ }), name: text }),
  ]),
  diffSummary: text.max(2000), draft: ruleSchema, previousDraft: ruleSchema.optional(),
  refined: z.boolean().optional(), previousRefined: z.boolean().optional(),
  appliedAt: z.iso.datetime().optional(), appliedPath: text.optional(),
});
export type Proposal = z.infer<typeof proposal>;
const storedInbox = z.strictObject({
  settings: designSettings,
  items: z.array(proposal),
  radar: z.strictObject({ lastScan: z.iso.datetime().optional(), nextScanAt: z.iso.datetime().optional(), error: text.optional() }),
});
export const inboxSnapshot = storedInbox.extend({
  radar: storedInbox.shape.radar.extend({
    progress: z.strictObject({
      startedAt: z.iso.datetime(), completed: z.int().nonnegative(), total: z.int().nonnegative(),
      activeSources: z.array(designSource.shape.name),
    }).optional(),
    result: z.strictObject({ added: z.int().nonnegative(), failed: z.int().nonnegative(), total: z.int().nonnegative() }).optional(),
  }),
});
export type InboxSnapshot = z.infer<typeof inboxSnapshot>;
const empty = z.strictObject({});
const inboxEvent = z.union([inboxSnapshot, z.strictObject({ error: text })]);
export type InboxEvent = z.infer<typeof inboxEvent>;
export const watchInbox = defineSubscription({ name: "design-inbox.watch", input: z.strictObject({ attempt: z.int().optional() }), event: inboxEvent });
export const scanInbox = defineRpc({ name: "design-inbox.scan-now", input: empty.extend({ force: z.boolean().optional() }), output: z.strictObject({ started: z.boolean() }) });
export const updateInbox = defineRpc({ name: "design-inbox.update-settings", input: designSettings.extend({ sources: sources.optional(), sourceStates: designSettings.shape.sourceStates.optional() }), output: designSettings });
export const listInbox = defineRpc({ name: "design-inbox.list", input: empty, output: inboxSnapshot });
const selection = z.strictObject({ id: text, revision: z.int().nonnegative() });
export const applyProposal = defineRpc({
  name: "design-inbox.apply", input: selection.extend({ target: designSettings.shape.target }), output: proposal,
});
export const recoverProposal = defineRpc({ name: "design-inbox.recover", input: selection, output: proposal });
export const discardProposal = defineRpc({ name: "design-inbox.discard", input: selection, output: proposal });
export const refineProposal = defineRpc({
  name: "design-inbox.refine",
  input: z.union([selection.extend({ feedback: text.max(500).regex(/^[^\r\n]+$/) }), selection.extend({ restore: z.literal(true) })]),
  output: proposal,
});
export const inboxFile = storedInbox.extend({
  version: z.literal(1), suppressed: z.array(text),
}).refine(({ items, suppressed }) =>
  new Set(items.map(item => item.id)).size === items.length &&
  new Set(items.map(item => item.fingerprint)).size === items.length &&
  items.every(item => item.id === item.draft.id && (!item.previousDraft || item.previousDraft.id === item.id) &&
    (item.status !== "applied" || (item.appliedAt && item.appliedPath)) &&
    (item.status !== "discarded" || suppressed.includes(item.fingerprint))));
export type InboxFile = z.infer<typeof inboxFile>;

export const DESIGN_INBOX_SCREEN_ID = "design-inbox";

export const designInbox = {
  list: listInbox, watch: watchInbox, apply: applyProposal, refine: refineProposal, discard: discardProposal, recover: recoverProposal,
  scanNow: scanInbox, updateSettings: updateInbox,
};
