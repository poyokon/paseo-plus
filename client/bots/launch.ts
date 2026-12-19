import type { PluginClientContext } from "@getpaseo/plugin/client";

export function createBotLauncher(openScreen: PluginClientContext["openScreen"]) {
  let sequence = 0;
  let pending: { token: string; agentId: string; serverId: string } | undefined;
  return {
    open(agentId: string, serverId: string) {
      const token = String(++sequence);
      pending = { token, agentId, serverId };
      openScreen({ screenId: "bots", params: { launch: token } });
    },
    take(token: string, hostId: string) {
      if (!pending || pending.token !== token || pending.serverId !== hostId) return;
      const { agentId, serverId } = pending;
      pending = undefined;
      return { agentId, serverId };
    },
  };
}
export type BotLauncher = ReturnType<typeof createBotLauncher>;

export async function launchBot(input: {
  id: string;
  hostId: string;
  botHostId: string | null;
  ensure(input: { id: string }): Promise<{ agentId: string }>;
  current(): boolean;
  message?: {
    text: string;
    send(agentId: string, text: string): Promise<void>;
    draft(): string;
    clear(): void;
  };
  open: BotLauncher["open"];
}) {
  const { message, hostId } = input;
  if (!hostId || hostId !== input.botHostId || !input.current()) return;
  if (message && !message.text.trim()) return;
  const { agentId } = await input.ensure({ id: input.id });
  if (!input.current()) return;
  if (message) {
    if (message.draft() !== message.text) throw new Error("草稿已修改，请重新确认发送。");
    await message.send(agentId, message.text);
    if (!input.current() || message.draft() !== message.text) return;
    message.clear();
  }
  input.open(agentId, hostId);
}
