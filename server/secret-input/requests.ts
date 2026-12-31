import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import type { z } from "zod";
import { credentialIntent, formatSecretPlaceholder, type CredentialRequest } from "../../shared/secret-input";
import type { answerCredential } from "../../shared/vaultwarden";
import type { SecretVault } from "./vault";
import { createLogin, reveal, type vaultSessions } from "./vaultwarden";

type Answer = z.infer<typeof answerCredential.input>;
type Status = z.infer<typeof answerCredential.output>;
type Pending = { request: CredentialRequest; finish: (status: Status, value?: string) => void };

export function credentialRequests(secrets: SecretVault, sessions: Pick<ReturnType<typeof vaultSessions>, "use">,
  notify: (agentId: string) => void, lifetime = 120000) {
  const pending = new Map<string, Pending>();
  const tool = defineAgentTool({
    name: "paseo_credential_request",
    title: "请求保存或使用凭据",
    description: "Only when explicitly asked, request a user-confirmed vault save or single use. Supply public metadata only. Never pass a secret, PIN, token or password. Save returns a receipt only. Use returns a five-minute one-time placeholder subject to separate action approval.",
    input: credentialIntent,
    async execute(input, context): Promise<AgentToolResult> {
      const agentId = context.agent.id;
      const intent = credentialIntent.safeParse(input);
      if (!intent.success || context.signal.aborted || context.agent.background || context.agent.parentAgentId ||
          pending.has(agentId) || secrets.list(agentId).pending) {
        return { text: "Credential request unavailable.", isError: true };
      }
      const request = { ...intent.data, agentId, id: randomUUID(), expiresAt: Date.now() + lifetime, busy: false };
      return new Promise(resolve => {
        const abort = () => finish(request.busy && request.action === "save" ? "uncertain" : "expired");
        const timer = setTimeout(abort, lifetime);
        function finish(status: Status, value?: string) {
          if (pending.get(agentId)?.request !== request) return;
          clearTimeout(timer);
          context.signal.removeEventListener("abort", abort);
          pending.delete(agentId);
          notify(agentId);
          const result = status === "saved" ? { status, itemId: value } :
            status === "authorized" ? { status, reference: value, oneTime: true, ttlSeconds: 300 } : { status };
          resolve({ text: JSON.stringify(result), structuredContent: result,
            isError: status !== "saved" && status !== "authorized" });
        }
        pending.set(agentId, { request, finish });
        context.signal.addEventListener("abort", abort, { once: true });
        notify(agentId);
      });
    },
  });
  async function answer(input: Answer): Promise<Status> {
    const { agentId, requestId } = input;
    const entry = pending.get(agentId);
    if (!entry || entry.request.id !== requestId || entry.request.busy) return "expired";
    const { request, finish } = entry;
    const valid = () => pending.get(agentId) === entry && Date.now() < request.expiresAt;
    if (!valid()) { finish("expired"); return "expired"; }
    if (input.action === "reject") { finish("rejected"); return "rejected"; }
    if (input.action !== request.action) return "expired";
    request.busy = true;
    notify(agentId);
    let submitted = false;
    try {
      if (input.action === "save") {
        let savedId: string | undefined;
        const status = await sessions.use(input.login.session, run => createLogin((args, encoded) => {
          if (!valid()) throw new Error("Request expired");
          if (args[0] === "create") submitted = true;
          return run(args, encoded);
        }, input.login, id => { savedId = id; }));
        if (!valid()) return "uncertain";
        if (status !== "unavailable") finish(status, savedId);
        return status;
      }
      const value = await sessions.use(input.session, run => reveal(run, input.itemId));
      if (!valid()) return "expired";
      const { secret } = secrets.create({ agentId, kind: "token", label: request.name,
        fields: [{ name: "value", value }], ttlSeconds: 300, oneTime: true, allowPlaintextRead: false });
      finish("authorized", formatSecretPlaceholder(secret.id));
      return "authorized";
    } catch {
      if (submitted) { finish("uncertain"); return "uncertain"; }
      return "unavailable";
    } finally {
      if (pending.get(agentId) === entry) {
        request.busy = false;
        notify(agentId);
      }
    }
  }
  function cancel(agentId: string) {
    const item = pending.get(agentId);
    item?.finish(item.request.action === "save" && item.request.busy ? "uncertain" : "expired");
  }
  return { tool, answer, cancel, get: (agentId: string) => pending.get(agentId)?.request,
    dispose: () => { for (const id of pending.keys()) cancel(id); } };
}
