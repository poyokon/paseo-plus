import { OperationApproval } from "./approval";
import type { ComponentType } from "react";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { Card } from "../ui/primitives";
import { readableSurfaceTheme, space } from "../ui/tokens";
import { PasswordLibrary } from "./password-library";
import { useAgentSecrets } from "./store";
import { SECRET_INPUT_PANEL_ID } from "../../shared/secret-input";

type Props = PluginHostProps & { agentId: string; workspaceId?: string };
type Client = PluginClientContext & {
  addChatFooterItem?(item: { id: string; Component: ComponentType<Props> }): () => void;
};

export function registerCredentialFooter(client: Client) {
  return client.addChatFooterItem?.({ id: "credential-request", Component: Footer }) ?? (() => {});
}

function Footer(props: Props) {
  return props.workspaceId ? <Visible {...props} workspaceId={props.workspaceId}
    key={JSON.stringify([props.host.id, props.workspaceId, props.agentId])} /> : null;
}

function Visible(props: Props & { workspaceId: string }) {
  const visible = useWorkspaceLayout(props.workspaceId, state => {
    const active = state.tabs.filter(tab => state.focusedTabId === tab.id ||
      state.panes.some(pane => pane.activeTabId === tab.id));
    return active.some(tab => tab.panelId === "paseo/agent" && tab.params.agentId === props.agentId) &&
      !active.some(tab => tab.panelId === SECRET_INPUT_PANEL_ID && tab.params.agentId === props.agentId);
  });
  return visible ? <RequestCard {...props} /> : null;
}

function RequestCard({ agentId, host, theme }: Props) {
  const store = useAgentSecrets(agentId, host.id);
  const { request, pending } = store;
  if (!pending && (!request || request.agentId !== agentId)) return null;
  const surface = readableSurfaceTheme(theme);
  return <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, maxWidth: 560, width: "100%" }}>
    <Card theme={surface} compact>
      {pending ? <OperationApproval theme={surface} store={store} key={pending.id} inline /> :
        request && <PasswordLibrary theme={surface} request={request} key={request.id} inline />}
    </Card>
  </View>;
}
