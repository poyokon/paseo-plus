import {
  DEFAULT_SECRET_TTL_SECONDS,
  secretCreateInputSchema,
  type SecretCreateInput,
  type SecretFieldInput,
  type SecretKind,
} from "../../shared/secret-input";

export interface CustomFieldDraft {
  key: string;
  name: string;
  value: string;
  revealed: boolean;
}

export interface SecretDraftState {
  kind: SecretKind;
  label: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  tokenValue: string;
  customFields: CustomFieldDraft[];
  ttlSeconds: number | null;
  oneTime: boolean;
  allowPlaintextRead: boolean;
}

export function createInitialDraft(kind: SecretKind = "credentials"): SecretDraftState {
  return {
    kind,
    label: "",
    username: "",
    password: "",
    url: "",
    notes: "",
    tokenValue: "",
    customFields: [
      { key: "field-1", name: "KEY_1", value: "", revealed: false },
    ],
    ttlSeconds: DEFAULT_SECRET_TTL_SECONDS,
    oneTime: false,
    allowPlaintextRead: false,
  };
}

function inferFieldsLabel(draft: SecretDraftState, fields: readonly SecretFieldInput[]): string {
  const explicit = draft.label.trim();
  if (explicit.length > 0) return explicit;
  const first = fields[0]?.name;
  return first ? first.slice(0, 80) : "加密字段";
}

export function buildSecretCreatePayload(
  agentId: string,
  draft: SecretDraftState,
): { ok: true; input: SecretCreateInput } | { ok: false; error: string } {
  const fields: SecretFieldInput[] = [];
  let label = draft.label.trim();

  if (draft.kind === "credentials") {
    if (draft.username.length > 0) {
      fields.push({ name: "username", value: draft.username });
    }
    if (draft.password.length > 0) {
      fields.push({ name: "password", value: draft.password });
    }
    if (draft.url.trim().length > 0) {
      fields.push({ name: "url", value: draft.url.trim() });
    }
    if (draft.notes.trim().length > 0) {
      fields.push({ name: "notes", value: draft.notes.trim() });
    }
    if (!draft.username && !draft.password) {
      return { ok: false, error: "请至少填写账号或密码。" };
    }
    label = label || "账号密码";
  } else if (draft.kind === "token") {
    if (draft.tokenValue.length === 0) {
      return { ok: false, error: "请输入密钥或 Token 内容。" };
    }
    fields.push({ name: "value", value: draft.tokenValue });
    label = label || "临时密钥";
  } else {
    const activeRows = draft.customFields.filter(
      (row) => row.name.trim().length > 0 || row.value.length > 0,
    );
    if (activeRows.length === 0) {
      return { ok: false, error: "请至少填写一个自定义加密字段。" };
    }
    for (const row of activeRows) {
      if (row.name.trim().length === 0) {
        return { ok: false, error: "存在未填写字段名的行，请补全字段名。" };
      }
      if (row.value.length === 0) {
        return { ok: false, error: `字段「${row.name.trim()}」的密文内容不能为空。` };
      }
      fields.push({ name: row.name.trim(), value: row.value });
    }
    label = inferFieldsLabel(draft, fields);
  }

  const parsed = secretCreateInputSchema.safeParse({
    agentId,
    label,
    kind: draft.kind,
    fields,
    ttlSeconds: draft.ttlSeconds,
    oneTime: draft.allowPlaintextRead ? true : draft.oneTime,
    allowPlaintextRead: draft.allowPlaintextRead,
  });

  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "加密输入参数无效。",
    };
  }

  return { ok: true, input: parsed.data };
}

export function formatInsertSnippet(currentPrompt: string, snippet: string): string {
  if (currentPrompt.length === 0 || /\s$/.test(currentPrompt)) {
    return snippet;
  }
  return ` ${snippet}`;
}
