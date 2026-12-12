import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatSecretPromptReference,
  SECRET_PLACEHOLDER_SOURCE,
  secretCreateInputSchema,
  type SecretApproval,
  type SecretCreateInput,
  type SecretKind,
  type SecretListSnapshot,
  type SecretMetadata,
} from "../../shared/secret-input";

const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
const APPROVAL_TIMEOUT_MS = 120_000;
const DEFAULT_MATERIALIZE_TTL_SECONDS = 120;
const MAX_MATERIALIZE_TTL_SECONDS = 300;
const MIN_MATERIALIZE_TTL_SECONDS = 10;

interface SealedField {
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
  length: number;
}

function seal(key: Buffer, name: string, value: string): SealedField {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(name));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { nonce, ciphertext, tag: cipher.getAuthTag(), length: value.length };
}

function unseal(key: Buffer, name: string, field: SealedField): string {
  const decipher = createDecipheriv("aes-256-gcm", key, field.nonce);
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(field.tag);
  const plain = decipher.update(field.ciphertext);
  try {
    decipher.final();
    return plain.toString("utf8");
  } finally {
    plain.fill(0);
  }
}

interface StoredSecret {
  id: string;
  agentId: string;
  label: string;
  kind: SecretKind;
  key: Buffer;
  fields: Map<string, SealedField>;
  reserved: boolean;
  createdAtMs: number;
  expiresAtMs: number | null;
  oneTime: boolean;
  allowPlaintextRead: boolean;
  useCount: number;
  plaintextReadUsed: boolean;
}

interface MaterializedEntry {
  path: string;
  agentId: string;
  secretId: string;
  expiresAtMs: number;
  directory: string;
}

export interface SecretVaultOptions {
  now?: () => number;
  tempRootDir?: string;
  sweepIntervalMs?: number;
}

export interface ResolvedBatch {
  values: string[];
  secretValues: string[];
  touchedSecretIds: string[];
}

export interface MaterializeResult {
  path: string;
  expiresAt: string;
}

export interface PlaintextReadResult {
  secretId: string;
  label: string;
  fields: Record<string, string>;
}

export interface RedactionResult {
  text: string;
  redactedCount: number;
}

function buildRedactionNeedles(secretValues: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const raw of secretValues) {
    if (!raw) continue;
    candidates.add(raw);
    const trimmed = raw.trim();
    if (trimmed) candidates.add(trimmed);
    candidates.add(encodeURIComponent(Buffer.from(raw, "utf8").toString("utf8")));
    const base64 = Buffer.from(raw, "utf8").toString("base64");
    if (base64.length >= 4 && base64 !== raw) {
      candidates.add(base64);
    }
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped && jsonEscaped !== raw) {
      candidates.add(jsonEscaped);
    }
  }
  return [...candidates].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secretValues: readonly string[]): RedactionResult {
  if (!text || secretValues.length === 0) {
    return { text, redactedCount: 0 };
  }
  const needles = buildRedactionNeedles(secretValues);
  if (needles.length === 0) {
    return { text, redactedCount: 0 };
  }
  const mask = new Uint8Array(text.length);
  let redactedCount = 0;
  for (const needle of needles) {
    let start = text.indexOf(needle);
    while (start !== -1) {
      mask.fill(1, start, start + needle.length);
      redactedCount += 1;
      start = text.indexOf(needle, start + needle.length);
    }
  }
  let output = "";
  for (let i = 0; i < text.length; i++) {
    if (!mask[i]) output += text[i];
    else if (!mask[i - 1]) output += "[REDACTED]";
  }
  return { text: output, redactedCount };
}

async function removePrivateFile(entry: MaterializedEntry): Promise<void> {
  await unlink(entry.path).catch(() => undefined);
  await rmdir(entry.directory).catch(() => undefined);
}

function toMetadata(secret: StoredSecret): SecretMetadata {
  const fieldNames: string[] = [];
  const fieldLengths: Record<string, number> = {};
  for (const [name, value] of secret.fields.entries()) {
    fieldNames.push(name);
    fieldLengths[name] = value.length;
  }
  return {
    id: secret.id,
    agentId: secret.agentId,
    label: secret.label,
    kind: secret.kind,
    fieldNames,
    fieldLengths,
    createdAt: new Date(secret.createdAtMs).toISOString(),
    expiresAt: secret.expiresAtMs === null ? null : new Date(secret.expiresAtMs).toISOString(),
    oneTime: secret.oneTime,
    allowPlaintextRead: secret.allowPlaintextRead,
    useCount: secret.useCount,
    plaintextReadUsed: secret.plaintextReadUsed,
  };
}

export class SecretVault {
  private readonly secrets = new Map<string, StoredSecret>();
  private readonly materialized = new Map<string, MaterializedEntry>();
  private readonly listeners = new Map<string, Set<(snapshot: SecretListSnapshot) => void>>();
  private readonly now: () => number;
  private readonly tempRootDir: string;
  private disposed = false;
  private readonly writing = new Map<Promise<MaterializeResult>, StoredSecret>();
  private readonly approvals = new Map<string, {
    request: SecretApproval;
    ids: Set<string>;
    finish: (allowed: boolean) => void;
  }>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: SecretVaultOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.tempRootDir = options.tempRootDir ?? tmpdir();
    const intervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (intervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpired();
      }, intervalMs);
      (this.sweepTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  private isExpired(secret: StoredSecret, currentMs: number): boolean {
    return secret.expiresAtMs !== null && currentMs >= secret.expiresAtMs;
  }

  private clearSecretFields(secret: StoredSecret): void {
    secret.key.fill(0);
    for (const field of secret.fields.values()) field.ciphertext.fill(0);
    secret.fields.clear();
  }

  private emit(agentId: string): void {
    const pending = this.approvals.get(agentId);
    if (pending && [...pending.ids].some((id) => !this.secrets.has(id))) {
      pending.finish(false);
      return;
    }
    const callbacks = this.listeners.get(agentId);
    if (!callbacks || callbacks.size === 0) return;
    const snapshot = this.list(agentId);
    for (const callback of callbacks) {
      try {
        callback(snapshot);
      } catch {
        undefined;
      }
    }
  }

  private async removeMaterializedMatching(
    predicate: (entry: MaterializedEntry) => boolean,
  ): Promise<void> {
    const targets: MaterializedEntry[] = [];
    for (const [filePath, entry] of this.materialized.entries()) {
      if (predicate(entry)) {
        this.materialized.delete(filePath);
        targets.push(entry);
      }
    }
    await Promise.all(targets.map(removePrivateFile));
  }

  private resolveOwned(agentId: string, secretId: string, currentMs: number): StoredSecret {
    const record = this.secrets.get(secretId);
    if (!record || record.agentId !== agentId) {
      throw new Error(`Secret "${secretId}" not found or expired.`);
    }
    if (this.isExpired(record, currentMs)) {
      this.clearSecretFields(record);
      this.secrets.delete(secretId);
      void this.removeMaterializedMatching((entry) => entry.secretId === secretId);
      this.emit(agentId);
      throw new Error(`Secret "${secretId}" not found or expired.`);
    }
    if (record.reserved) throw new Error("One-time secret is already in use.");
    return record;
  }

  private fieldName(secret: StoredSecret, name?: string): string {
    if (name !== undefined && secret.fields.has(name)) return name;
    if (name !== undefined) throw new Error(`Field "${name}" does not exist on secret "${secret.id}".`);
    const only = secret.fields.keys().next().value;
    if (secret.fields.size === 1 && only) return only;
    throw new Error(`Secret "${secret.id}" has multiple fields. Reference a specific field.`);
  }

  private pickField(secret: StoredSecret, fieldName?: string): string {
    const name = this.fieldName(secret, fieldName);
    return unseal(secret.key, name, secret.fields.get(name)!);
  }

  create(rawInput: SecretCreateInput): { secret: SecretMetadata; promptSnippet: string } {
    if (this.disposed) throw new Error("Secret input is closed.");
    const parsed = secretCreateInputSchema.parse(rawInput);
    const createdAtMs = this.now();
    const id = `sec_${randomBytes(12).toString("hex")}`;
    const key = randomBytes(32);
    const fields = new Map<string, SealedField>();
    for (const field of parsed.fields) {
      fields.set(field.name, seal(key, field.name, field.value));
    }
    const oneTime = parsed.allowPlaintextRead ? true : parsed.oneTime;
    const record: StoredSecret = {
      id,
      agentId: parsed.agentId,
      label: parsed.label,
      kind: parsed.kind,
      key,
      fields,
      reserved: false,
      createdAtMs,
      expiresAtMs: parsed.ttlSeconds === null ? null : createdAtMs + parsed.ttlSeconds * 1000,
      oneTime,
      allowPlaintextRead: parsed.allowPlaintextRead,
      useCount: 0,
      plaintextReadUsed: false,
    };
    this.secrets.set(id, record);
    const metadata = toMetadata(record);
    this.emit(parsed.agentId);
    return {
      secret: metadata,
      promptSnippet: formatSecretPromptReference(metadata),
    };
  }

  list(agentId: string): SecretListSnapshot {
    const currentMs = this.now();
    const items: StoredSecret[] = [];
    const expiredIds: string[] = [];
    for (const [id, secret] of this.secrets.entries()) {
      if (secret.agentId !== agentId) continue;
      if (this.isExpired(secret, currentMs)) {
        this.clearSecretFields(secret);
        this.secrets.delete(id);
        expiredIds.push(id);
        continue;
      }
      items.push(secret);
    }
    if (expiredIds.length > 0) {
      const expiredSet = new Set(expiredIds);
      void this.removeMaterializedMatching((entry) => expiredSet.has(entry.secretId));
    }
    items.sort((a, b) => b.createdAtMs - a.createdAtMs);
    return {
      agentId,
      secrets: items.map(toMetadata),
      pending: this.approvals.get(agentId)?.request ?? null,
    };
  }

  async requestUse(
    agentId: string, action: SecretApproval["action"], details: object,
    templates: readonly string[], signal: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal.aborted) throw new Error("Secret operation canceled.");
    if (this.approvals.has(agentId)) throw new Error("An operation is already awaiting confirmation.");
    const ids = new Set<string>();
    for (const template of templates) {
      for (const [, id, name] of template.matchAll(new RegExp(SECRET_PLACEHOLDER_SOURCE, "g"))) {
        const secret = this.resolveOwned(agentId, id, this.now());
        this.fieldName(secret, name);
        ids.add(id);
      }
    }
    if (!ids.size) throw new Error("An active secret reference from this session is required.");
    const preview = JSON.stringify(details, null, 2).replace(/[\u202a-\u202e\u2066-\u2069]/g, (c) =>
      `\\u${c.charCodeAt(0).toString(16)}`);
    if (preview.length > 16_384) throw new Error("The operation is too large to review.");
    const request: SecretApproval = {
      id: randomBytes(16).toString("hex"), action, preview,
      expiresAt: new Date(this.now() + APPROVAL_TIMEOUT_MS).toISOString(),
    };
    const approved = await new Promise<boolean>((resolve) => {
      const finish = (allowed: boolean) => {
        if (this.approvals.get(agentId)?.request !== request) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.approvals.delete(agentId);
        resolve(allowed);
        this.emit(agentId);
      };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, APPROVAL_TIMEOUT_MS);
      signal.addEventListener("abort", cancel, { once: true });
      this.approvals.set(agentId, { request, ids, finish });
      this.emit(agentId);
    });
    if (!approved || this.disposed || signal.aborted) throw new Error("Secret operation was not approved.");
  }

  decide(agentId: string, id: string, approve: boolean): boolean {
    const pending = this.approvals.get(agentId);
    if (!pending || pending.request.id !== id) return false;
    const now = this.now();
    const valid = now < Date.parse(pending.request.expiresAt) && [...pending.ids].every((secretId) => {
      const record = this.secrets.get(secretId);
      return record?.agentId === agentId && !record.reserved && !this.isExpired(record, now);
    });
    pending.finish(approve && valid);
    return valid;
  }

  resolveBatch(agentId: string, templates: readonly string[]): ResolvedBatch {
    const currentMs = this.now();
    const touchedIds = new Set<string>();
    const secretValues = new Set<string>();
    const resolvedValues: string[] = [];

    for (const template of templates) {
      const regex = new RegExp(SECRET_PLACEHOLDER_SOURCE, "g");
      const replaced = template.replace(regex, (_match, rawId: string, rawField?: string) => {
        const record = this.resolveOwned(agentId, rawId, currentMs);
        const value = this.pickField(record, rawField);
        touchedIds.add(record.id);
        secretValues.add(value);
        return value;
      });
      resolvedValues.push(replaced);
    }

    if (touchedIds.size > 0) {
      const burnedIds = new Set<string>();
      for (const secretId of touchedIds) {
        const record = this.secrets.get(secretId);
        if (!record) continue;
        record.useCount += 1;
        if (record.oneTime) {
          this.clearSecretFields(record);
          this.secrets.delete(secretId);
          burnedIds.add(secretId);
        }
      }
      if (burnedIds.size > 0) {
        void this.removeMaterializedMatching((entry) => burnedIds.has(entry.secretId));
      }
      this.emit(agentId);
    }

    return {
      values: resolvedValues,
      secretValues: [...secretValues],
      touchedSecretIds: [...touchedIds],
    };
  }

  async materializeField(
    agentId: string, secretId: string, fieldName?: string,
    requestedTtlSeconds = DEFAULT_MATERIALIZE_TTL_SECONDS, signal?: AbortSignal,
  ): Promise<MaterializeResult> {
    const record = this.resolveOwned(agentId, secretId, this.now());
    const name = this.fieldName(record, fieldName);
    signal?.throwIfAborted();
    if (record.oneTime) record.reserved = true;
    const operation = this.writeTemporaryFile(record, name, requestedTtlSeconds, signal);
    this.writing.set(operation, record);
    try {
      return await operation;
    } finally {
      this.writing.delete(operation);
      record.reserved = false;
    }
  }

  private async writeTemporaryFile(
    record: StoredSecret, name: string, ttlSeconds: number, signal?: AbortSignal,
  ): Promise<MaterializeResult> {
    const ttl = Math.max(MIN_MATERIALIZE_TTL_SECONDS, Math.min(MAX_MATERIALIZE_TTL_SECONDS, ttlSeconds));
    const expiresAtMs = Math.min(this.now() + ttl * 1000, record.expiresAtMs ?? Infinity);
    const ensureActive = () => {
      if (signal?.aborted || this.disposed || this.secrets.get(record.id) !== record || this.now() >= expiresAtMs) {
        throw new Error("Secret has expired or was revoked.");
      }
    };
    await mkdir(this.tempRootDir, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(this.tempRootDir, "paseo-plus-"));
    const entry = {
      directory, path: join(directory, "value.secret"),
      agentId: record.agentId, secretId: record.id, expiresAtMs,
    };
    try {
      ensureActive();
      const handle = await open(entry.path, "wx", 0o600);
      try {
        ensureActive();
        const data = Buffer.from(this.pickField(record, name), "utf8");
        try {
          await handle.writeFile(data);
        } finally {
          data.fill(0);
        }
      } finally {
        await handle.close();
      }
      ensureActive();
      this.materialized.set(entry.path, entry);
      record.useCount += 1;
      if (record.oneTime) {
        this.clearSecretFields(record);
        this.secrets.delete(record.id);
      }
      this.emit(record.agentId);
      return { path: entry.path, expiresAt: new Date(expiresAtMs).toISOString() };
    } catch (error) {
      await removePrivateFile(entry);
      throw error;
    }
  }

  private async waitForWrites(matches: (secret: StoredSecret) => boolean): Promise<void> {
    await Promise.allSettled([...this.writing].filter(([, secret]) => matches(secret)).map(([operation]) => operation));
  }

  readPlaintextOnce(
    agentId: string,
    secretId: string,
    fieldName?: string,
  ): PlaintextReadResult {
    const currentMs = this.now();
    const record = this.resolveOwned(agentId, secretId, currentMs);
    if (!record.allowPlaintextRead) {
      throw new Error(
        `Plaintext read is disabled for secret "${record.id}". Use paseo_secret_exec, paseo_secret_write_file, or paseo_secret_materialize so the secret stays out of LLM context. If an external MCP tool or browser form strictly requires plaintext, ask the user to re-enter the secret with one-time plaintext read enabled.`,
      );
    }

    const resultFields: Record<string, string> = {};
    if (fieldName !== undefined) {
      resultFields[fieldName] = this.pickField(record, fieldName);
    } else {
      for (const name of record.fields.keys()) {
        resultFields[name] = this.pickField(record, name);
      }
    }

    const label = record.label;
    record.useCount += 1;
    record.plaintextReadUsed = true;
    this.clearSecretFields(record);
    this.secrets.delete(record.id);
    void this.removeMaterializedMatching((entry) => entry.secretId === record.id);
    this.emit(agentId);

    return {
      secretId: record.id,
      label,
      fields: resultFields,
    };
  }

  async revoke(agentId: string, secretId: string): Promise<boolean> {
    const record = this.secrets.get(secretId);
    if (record && record.agentId !== agentId) return false;
    const matches = (entry: MaterializedEntry) => entry.agentId === agentId && entry.secretId === secretId;
    if (!record && ![...this.materialized.values()].some(matches)) return false;
    if (record) {
      this.clearSecretFields(record);
      this.secrets.delete(secretId);
    }
    await Promise.all([
      this.removeMaterializedMatching(matches),
      this.waitForWrites((secret) => secret.id === secretId),
    ]);
    this.emit(agentId);
    return true;
  }

  async revokeAll(agentId: string): Promise<number> {
    let count = 0;
    for (const [id, record] of this.secrets.entries()) {
      if (record.agentId !== agentId) continue;
      this.clearSecretFields(record);
      this.secrets.delete(id);
      count += 1;
    }
    this.approvals.get(agentId)?.finish(false);
    await Promise.all([
      this.removeMaterializedMatching((entry) => entry.agentId === agentId),
      this.waitForWrites((secret) => secret.agentId === agentId),
    ]);
    if (count > 0) {
      this.emit(agentId);
    }
    return count;
  }

  subscribe(agentId: string, listener: (snapshot: SecretListSnapshot) => void): () => void {
    let set = this.listeners.get(agentId);
    if (!set) {
      set = new Set();
      this.listeners.set(agentId, set);
    }
    set.add(listener);
    listener(this.list(agentId));
    return () => {
      const current = this.listeners.get(agentId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(agentId);
      }
    };
  }

  async sweepExpired(): Promise<void> {
    const currentMs = this.now();
    const touchedAgents = new Set<string>();
    const expiredSecretIds = new Set<string>();

    for (const [id, record] of this.secrets.entries()) {
      if (!this.isExpired(record, currentMs)) continue;
      this.clearSecretFields(record);
      this.secrets.delete(id);
      touchedAgents.add(record.agentId);
      expiredSecretIds.add(id);
    }

    await this.removeMaterializedMatching(
      (entry) => currentMs >= entry.expiresAtMs || expiredSecretIds.has(entry.secretId),
    );

    for (const agentId of touchedAgents) {
      this.emit(agentId);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.listeners.clear();
    for (const approval of this.approvals.values()) approval.finish(false);
    for (const record of this.secrets.values()) this.clearSecretFields(record);
    this.secrets.clear();
    await Promise.all([this.removeMaterializedMatching(() => true), this.waitForWrites(() => true)]);
  }
}
