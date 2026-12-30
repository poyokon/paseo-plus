import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const SECRET_INPUT_SETTINGS_ID = "secret-input";

export const secretInputSettingsSchema = z.object({
  enabled: z.boolean().default(false),
});

export type SecretInputSettingsValues = z.infer<typeof secretInputSettingsSchema>;

export const DEFAULT_SECRET_INPUT_SETTINGS: SecretInputSettingsValues = {
  enabled: false,
};

export const secretInputSettings = defineSettings({
  id: SECRET_INPUT_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: secretInputSettingsSchema,
});

export const SECRET_INPUT_PANEL_ID = "secret-input";
export const DEFAULT_SECRET_TTL_SECONDS = 900;
export const MAX_SECRET_FIELDS = 20;
export const MAX_SECRET_VALUE_LENGTH = 65_536;
export const SECRET_PLACEHOLDER_SOURCE = "\\{\\{secret:([a-zA-Z0-9_-]+)(?:\\.([a-zA-Z0-9_.-]+))?\\}\\}";

export const SECRET_TTL_OPTIONS = [
  { label: "5 分钟", seconds: 300 },
  { label: "15 分钟", seconds: 900 },
  { label: "30 分钟", seconds: 1800 },
  { label: "1 小时", seconds: 3600 },
  { label: "仅本会话", seconds: null },
] as const;

export const secretKindSchema = z.enum(["credentials", "token", "fields"]);
export type SecretKind = z.infer<typeof secretKindSchema>;

export const secretFieldNameSchema = z
  .string()
  .trim()
  .min(1, "请输入字段名。")
  .max(64, "字段名最多 64 个字符。")
  .regex(/^[a-zA-Z0-9_.-]+$/, "字段名仅支持字母、数字、点、下划线和连字符。")
  .refine((name) => !["__proto__", "constructor", "prototype"].includes(name), "请更换字段名。");

export const secretFieldInputSchema = z.object({
  name: secretFieldNameSchema,
  value: z
    .string()
    .min(1, "密文内容不能为空。")
    .max(MAX_SECRET_VALUE_LENGTH, "单个字段最多 65,536 个字符。"),
});

export type SecretFieldInput = z.infer<typeof secretFieldInputSchema>;

export const secretCreateInputSchema = z.object({
  agentId: z.string().trim().min(1, "缺少当前会话标识。"),
  label: z
    .string()
    .trim()
    .min(1, "请输入凭据名称。")
    .max(80, "凭据名称最多 80 个字符。")
    .regex(/^[^\r\n{}\u0000-\u001f\u007f]+$/, "名称不能含控制字符或花括号。"),
  kind: secretKindSchema,
  fields: z
    .array(secretFieldInputSchema)
    .min(1, "至少需要填写一个加密字段。")
    .max(MAX_SECRET_FIELDS, "最多支持 20 个字段。")
    .refine(
      (fields) => new Set(fields.map((field) => field.name)).size === fields.length,
      "字段名不能重复。",
    ),
  ttlSeconds: z.number().int().min(60).max(86_400).nullable().default(DEFAULT_SECRET_TTL_SECONDS),
  oneTime: z.boolean().default(false),
  allowPlaintextRead: z.boolean().default(false),
});

export type SecretCreateInput = z.infer<typeof secretCreateInputSchema>;

export const secretMetadataSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  label: z.string().min(1),
  kind: secretKindSchema,
  fieldNames: z.array(z.string().min(1)),
  fieldLengths: z.record(z.string(), z.number().int().nonnegative()),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1).nullable(),
  oneTime: z.boolean(),
  allowPlaintextRead: z.boolean(),
  useCount: z.number().int().nonnegative(),
  plaintextReadUsed: z.boolean(),
});

export type SecretMetadata = z.infer<typeof secretMetadataSchema>;

const secretApprovalSchema = z.object({
  id: z.string(),
  action: z.enum(["exec", "write", "materialize"]),
  preview: z.string(),
  expiresAt: z.string(),
});

export type SecretApproval = z.infer<typeof secretApprovalSchema>;

export const decideSecretUseRpc = defineRpc({
  name: "secret-input.decide",
  input: z.object({ agentId: z.string().min(1), id: z.string().min(1), approve: z.boolean() }),
  output: z.object({ accepted: z.boolean() }),
});

const publicField = z.string().trim().max(160).regex(/^[^{}\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]*$/);
export const credentialIntent = z.strictObject({
  action: z.enum(["save", "use"]),
  kind: z.enum(["password", "apiKey"]),
  name: publicField.min(1).max(80),
  purpose: publicField.min(1),
  username: publicField.optional(),
  site: z.url({ protocol: /^https?$/ }).max(512).refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash;
  }).optional(),
});
export const credentialRequest = credentialIntent.extend({
  id: z.uuid(), agentId: z.string().min(1), expiresAt: z.number(), busy: z.boolean(),
});
export type CredentialRequest = z.infer<typeof credentialRequest>;

export const secretListSnapshotSchema = z.object({
  request: credentialRequest.optional(),
  pending: secretApprovalSchema.nullable().optional(),
  agentId: z.string().min(1),
  secrets: z.array(secretMetadataSchema),
  toolsReady: z.boolean().optional(),
});

export type SecretListSnapshot = z.infer<typeof secretListSnapshotSchema>;

export const secretAgentSummarySchema = z.object({
  agentId: z.string().min(1),
  count: z.number().int().nonnegative(),
  hasPending: z.boolean(),
});

export type SecretAgentSummary = z.infer<typeof secretAgentSummarySchema>;

export const secretActiveSummarySnapshotSchema = z.object({
  agents: z.array(secretAgentSummarySchema),
});

export type SecretActiveSummarySnapshot = z.infer<typeof secretActiveSummarySnapshotSchema>;

export const createSecretRpc = defineRpc({
  name: "secret-input.create",
  input: secretCreateInputSchema,
  output: z.object({
    secret: secretMetadataSchema,
    promptSnippet: z.string().min(1),
  }),
});

export const listSecretsRpc = defineRpc({
  name: "secret-input.list",
  input: z.object({
    agentId: z.string().trim().min(1),
  }),
  output: secretListSnapshotSchema,
});

export const revokeSecretRpc = defineRpc({
  name: "secret-input.revoke",
  input: z.object({
    agentId: z.string().trim().min(1),
    secretId: z.string().trim().min(1),
  }),
  output: z.object({
    revoked: z.boolean(),
  }),
});

export const revokeAllSecretsRpc = defineRpc({
  name: "secret-input.revoke-all",
  input: z.object({
    agentId: z.string().trim().min(1),
  }),
  output: z.object({
    count: z.number().int().nonnegative(),
  }),
});

export const watchSecretsSub = defineSubscription({
  name: "secret-input.watch",
  input: z.object({
    agentId: z.string().trim().min(1),
  }),
  event: secretListSnapshotSchema,
});

export const watchActiveSecretsSub = defineSubscription({
  name: "secret-input.watch-active",
  input: z.object({}),
  event: secretActiveSummarySnapshotSchema,
});

export function formatSecretPlaceholder(secretId: string, fieldName?: string): string {
  return fieldName ? `{{secret:${secretId}.${fieldName}}}` : `{{secret:${secretId}}}`;
}

export function formatSecretPromptReference(
  secret: Pick<SecretMetadata, "id" | "label" | "fieldNames">,
): string {
  if (secret.fieldNames.length === 1 && secret.fieldNames[0] === "value") {
    return `[加密凭据: ${secret.label} | ${formatSecretPlaceholder(secret.id)}]`;
  }
  const refs = secret.fieldNames
    .map((fieldName) => `${fieldName}=${formatSecretPlaceholder(secret.id, fieldName)}`)
    .join(" ");
  return `[加密凭据: ${secret.label} | ${refs}]`;
}

export function formatSecretRemainingTtl(expiresAt: string | null, nowMs = Date.now()): string {
  if (!expiresAt) {
    return "会话内有效";
  }
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return "已过期";
  }
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 60) {
    return `剩余 ${totalMinutes} 分钟`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `剩余 ${hours} 小时 ${minutes} 分钟` : `剩余 ${hours} 小时`;
}
