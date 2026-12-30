import type { FactoryBotsBridge } from "../bots/autonomy";
import type {
  FactoryRun,
  FactoryRemoteDeliveryIntent,
  FactorySettings,
  FactorySlot,
  FactorySnapshot,
  FactoryWatchInput,
} from "../../shared/factory";
import type { ConversationNotificationStorage } from "./conversation-notifications";
import type {
  checkPrCiStatus,
  deliverRun,
  DeliveryCommandRunner,
  discardDelivery,
  mergePrAndCleanup,
  openOrUpdatePr,
  preflightPrMerge,
  reconcileInterruptedGitRun,
  RemotePrInspection,
} from "./delivery";
import type { HostChecksManager } from "./host-checks";
import type { PaseoApi } from "./profiles";
import type { FactoryStore } from "./store";
import type { FactoryToolName } from "./tools";
import type {
  archiveOwnedInvestigationWorkspace,
  detectVerificationCommands,
  prepareInvestigationWorkspace,
  prepareProjectWorktree,
  probeFactoryTarget,
  verifyFactoryWorkspace,
} from "./workspace-prep";

export type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type AgentSnapshot = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];
export type TurnOutcome = { timedOut?: boolean; status: "idle" | "error"; error: string | null };

export type RaceResult<T> = { aborted: true } | { aborted: false; value: T };

export type RepoWorktreeMeta = {
  projectId: string;
  projectCwd: string;
  isGitRepo: boolean;
  baseBranch?: string;
  ownershipToken: string | null;
  detectedCommands: string[];
};

export type WorktreeMeta = {
  projectCwd: string;
  isGitRepo: boolean;
  baseBranch?: string;
  ownershipToken: string | null;
  detectedCommands: string[];
  repos?: Map<string, RepoWorktreeMeta>;
};

export type Subscriber = {
  filter: FactoryWatchInput;
  push: (snapshot: FactorySnapshot) => Promise<void>;
  stop: () => void;
};

export type SubmissionTracker = {
  executionId?: string;
  slot: FactorySlot;
  agentId: string | null;
  turnToken: number;
  expectedTool: FactoryToolName;
  rescueReceipt?: boolean;
  received: boolean;
};

export type ShardSubmissionTracker = {
  shardId: string;
  executionId: string;
  agentId: string | null;
  turnToken: number;
  received: boolean;
};

export type AgentBinding = {
  runId: string;
  slot: FactorySlot;
  turnToken: number;
  shardId?: string;
  executionId?: string;
};

export type CriticalRemoteStep = "pr_opening" | "pr_merging" | "push_pr";

export type VerifiedExternalPr = {
  projectId: string;
  platform: FactoryRemoteDeliveryIntent["platform"];
  projectCwd: string;
  branch: string | null;
  targetBranch: string | null;
  expectedHeadSha: string | null;
  remote: Pick<RemotePrInspection, "prUrl" | "prNumber" | "headSha" | "mergeCommitSha">;
};

export type FactoryRunnerOptions = {
  designRules?: () => import("../../shared/design-visual").ProjectRule[];
  onDesignFeedback?: (run: FactoryRun, feedback: string[], paths: string[]) => Promise<unknown> | void;
  serverPaseo?: PaseoApi;
  bots?: FactoryBotsBridge;
  settings: () => Promise<FactorySettings>;
  store?: FactoryStore;
  conversationNotificationStorage?: ConversationNotificationStorage;
  notificationTimeoutMs?: number;
  shutdownDrainTimeoutMs?: number;
  hostChecks?: HostChecksManager;
  verifyWorkspace?: typeof verifyFactoryWorkspace;
  prepareInvestigation?: typeof prepareInvestigationWorkspace;
  archiveInvestigation?: typeof archiveOwnedInvestigationWorkspace;
  probeTarget?: typeof probeFactoryTarget;
  prepareWorktree?: typeof prepareProjectWorktree;
  deliver?: typeof deliverRun;
  discard?: typeof discardDelivery;
  openOrUpdatePr?: typeof openOrUpdatePr;
  checkPrCiStatus?: typeof checkPrCiStatus;
  mergePrAndCleanup?: typeof mergePrAndCleanup;
  preflightPrMerge?: typeof preflightPrMerge;
  reconcileInterruptedRun?: typeof reconcileInterruptedGitRun;
  reconcileTimeoutMs?: number;
  ciPollIntervalMs?: number;
  ciPollMaxAttempts?: number;
  detectCommands?: typeof detectVerificationCommands;
  now?: () => string;
  exec?: DeliveryCommandRunner;
  turnTimeoutMs?: number;
};
