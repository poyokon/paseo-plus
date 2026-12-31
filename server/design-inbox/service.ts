import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  applyProposal, recoverProposal, discardProposal, listInbox, refineProposal, scanInbox, updateInbox, watchInbox, type Proposal,
} from "../../shared/design-inbox";
import type { InboxStore } from "./store";

export function registerDesignInbox(server: PluginServerContext, store: InboxStore, actions: {
  apply(input: RpcInput<typeof applyProposal>): Promise<Proposal>;
  discard(input: RpcInput<typeof discardProposal>): Promise<Proposal>;
  refine(input: RpcInput<typeof refineProposal>): Promise<Proposal>;
  startScan(force?: boolean): RpcOutput<typeof scanInbox>;
  reschedule(): void;
}) {
  server.handle(listInbox, () => store.list());
  server.handle(watchInbox, (_, { push, signal }) => store.subscribe(push, signal));
  server.handle(updateInbox, async input => {
    const settings = await store.update(input);
    actions.reschedule();
    return settings;
  });
  server.handle(scanInbox, async input => actions.startScan(input.force));
  server.handle(applyProposal, input => actions.apply(input));
  server.handle(recoverProposal, input => store.recover(input));
  server.handle(discardProposal, input => actions.discard(input));
  server.handle(refineProposal, input => actions.refine(input));
}
