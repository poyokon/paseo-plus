import { useAgent, usePaseo } from "@getpaseo/plugin/client";
import { Button, row } from "../ui/primitives";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Image, Text, View } from "react-native";
import { upstreamImage } from "../../shared/upstream-bots";
import { useBotHosts } from "../bots/store";
import { renderActivityRow } from "./rows";
import type { SidebarRowSharedProps } from "./sections";
import type { UpstreamRow } from "./upstream";

const accents = ["#64748B", "#0D9488", "#6366F1", "#D97706", "#DB2777"];

export function UpstreamAvatar({ agent }: { agent: UpstreamRow }) {
  const { botId, avatar, ref: { hostId } } = agent;
  const read = useBotHosts().get(hostId)?.readUpstreamAvatar;
  const imageId = avatar?.imageId;
  const [failed, setFailed] = useState<string>();
  const { data } = useQuery({
    queryKey: ["upstream-avatar", hostId, botId, imageId],
    enabled: Boolean(imageId && read),
    queryFn: async () => {
      if (!read || !imageId) return null;
      return upstreamImage.safeParse(await read(botId, imageId)).data ?? null;
    },
    staleTime: Infinity, gcTime: 60_000, retry: 1,
  });
  const accent = accents[(avatar?.palette ?? 0) % accents.length];
  return <View style={{ width: 30, height: 30, flexShrink: 0, alignItems: "center", justifyContent: "center",
    backgroundColor: accent + "22", overflow: "hidden", borderRadius: avatar?.shape === "circle" ? 15 : 8 }}>
    {data && failed !== imageId
      ? <Image source={{ uri: data }} style={{ width: 30, height: 30 }} onError={() => setFailed(imageId)} />
      : <Icon name="Bot" size={16} color={accent} />}
  </View>;
}

export function UpstreamItemRow({ agent, active, shared }: {
  agent: UpstreamRow; active: boolean; shared: SidebarRowSharedProps;
}) {
  const [rowHovered, setRowHovered] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const paseo = usePaseo();
  const cached = useAgent(agent.ref, () => true);
  const toast = useToast();
  async function open() {
    if (cached) {
      try {
        await shared.navigation.openAgent(agent.ref);
        return;
      } catch {}
    }
    try {
      await shared.openUpstream(agent.ref);
    } catch {
      toast.error("无法打开会话，请检查主机连接后重试");
    }
  }
  async function archive() {
    if (lock.current || !confirming) return;
    lock.current = true;
    setBusy(true);
    try {
      await paseo.agents.ref(agent.ref).archive();
      setConfirming(false);
      toast.show("已归档会话", { variant: "success" });
    } catch {
      toast.error("会话归档失败，请重试");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const decision = agent.decision;
  return <>{renderActivityRow({
    colors: shared.theme.colors, compact: shared.compact, active, title: agent.title, target: "会话",
    rowHovered, setRowHovered, effectiveIndicator: agent.indicator, botName: agent.name,
    avatar: <UpstreamAvatar agent={agent} />, inputLabel: agent.inputLabel, metaText: agent.indicator === "needs_input" ? "" : agent.statusLabel, pendingStatus: agent.pending,
    onOpen: open,
    isArchiving: busy, onArchive: () => setConfirming(true),
    onCapture: () => shared.onCaptureAgent({ agentId: agent.ref.id, hostId: agent.ref.hostId,
      workspaceId: agent.workspaceId, title: agent.title }),
    onIgnorePending: decision && (() => shared.onIgnorePendingDecision(decision)),
  })}
    {confirming && <Modal open title="归档会话" onOpenChange={open => { if (!lock.current) setConfirming(open); }}>
      <Modal.Content>
        <Text style={{ color: shared.theme.colors.foreground }}>
          仅归档「{agent.title}」？同一工作区的其他会话将保留。
        </Text>
        <View style={row}>
          <Button theme={shared.theme} label="取消" disabled={busy} onPress={() => setConfirming(false)} />
          <Button theme={shared.theme} label="确认归档" busy={busy} disabled={busy} onPress={archive} />
        </View>
      </Modal.Content>
    </Modal>}
  </>;
}
