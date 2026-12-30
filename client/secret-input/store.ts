import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  createSecretRpc,
  decideSecretUseRpc,
  type SecretApproval,
  listSecretsRpc,
  revokeAllSecretsRpc,
  revokeSecretRpc,
  type SecretCreateInput,
  type SecretListSnapshot,
  type SecretMetadata,
  watchSecretsSub,
} from "../../shared/secret-input";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AgentSecretsStore {
  status: "loading" | "error" | "ready";
  error: string | null;
  secrets: SecretMetadata[];
  toolsReady: boolean;
  creating: boolean;
  request?: SecretListSnapshot["request"];
  pending: SecretApproval | null;
  deciding: boolean;
  decide(id: string, approve: boolean): Promise<boolean>;
  revoking: boolean;
  reload(): Promise<void>;
  create(input: SecretCreateInput): Promise<{ secret: SecretMetadata; promptSnippet: string }>;
  revoke(secretId: string): Promise<boolean>;
  revokeAll(): Promise<number>;
}

export function secretInputQueryKey(hostId: string, agentId: string) {
  return ["paseo-plus", "secret-input", hostId, agentId] as const;
}

export function useAgentSecrets(agentId: string, hostId = ""): AgentSecretsStore {
  const queryClient = useQueryClient();
  const listRpc = useRpc(listSecretsRpc);
  const createRpc = useRpc(createSecretRpc);
  const decideRpc = useRpc(decideSecretUseRpc);
  const [creating, setCreating] = useState(false);
  const revokeRpc = useRpc(revokeSecretRpc);
  const revokeAllRpc = useRpc(revokeAllSecretsRpc);

  const queryKey = useMemo(() => secretInputQueryKey(hostId, agentId), [hostId, agentId]);
  const watchInput = useMemo(() => ({ agentId }), [agentId]);

  const query = useQuery<SecretListSnapshot>({
    queryKey,
    queryFn: () => listRpc({ agentId }),
    staleTime: 0,
    gcTime: 0,
  });

  useSubscription(watchSecretsSub, watchInput, (snapshot) => {
    if (snapshot.agentId !== agentId) return;
    void queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData(queryKey, snapshot);
  });

  const decision = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => decideRpc({ agentId, id, approve }),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  const revokeMutation = useMutation({
    mutationFn: (secretId: string) => revokeRpc({ agentId, secretId }),
    onSuccess: (_result, secretId) => {
      queryClient.setQueryData<SecretListSnapshot>(queryKey, (previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          secrets: previous.secrets.filter((item) => item.id !== secretId),
        };
      });
    },
  });

  const revokeAllMutation = useMutation({
    mutationFn: () => revokeAllRpc({ agentId }),
    onSuccess: () => {
      queryClient.setQueryData<SecretListSnapshot>(queryKey, (previous) => ({
        agentId,
        secrets: [],
        toolsReady: previous?.toolsReady,
      }));
    },
  });

  return {
    status: query.isPending ? "loading" : query.isError ? "error" : "ready",
    error: query.isError ? errorMessage(query.error) : null,
    secrets: query.data?.secrets ?? [],
    toolsReady: query.data?.toolsReady ?? false,
    creating,
    request: query.data?.request,
    pending: query.data?.pending ?? null,
    deciding: decision.isPending,
    async decide(id, approve) {
      return (await decision.mutateAsync({ id, approve })).accepted;
    },
    revoking: revokeMutation.isPending || revokeAllMutation.isPending,
    async reload() {
      await query.refetch();
    },
    async create(input) {
      if (input.agentId !== agentId) throw new Error("会话已切换。");
      setCreating(true);
      try {
        const created = await createRpc(input);
        void queryClient.invalidateQueries({ queryKey });
        return created;
      } finally {
        setCreating(false);
      }
    },
    async revoke(secretId) {
      const result = await revokeMutation.mutateAsync(secretId);
      return result.revoked;
    },
    async revokeAll() {
      const result = await revokeAllMutation.mutateAsync();
      return result.count;
    },
  };
}
