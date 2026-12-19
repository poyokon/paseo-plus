import { z } from "zod";

export const GITHUB_REVIEW_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner deleteBranchOnMerge
    pullRequest(number: $number) {
      number state isDraft headRefOid headRefName baseRefName reviewDecision
      headRepository { nameWithOwner }
      author { __typename ... on Node { id } }
      reviews(first: 100) {
        totalCount pageInfo { hasNextPage }
        nodes {
          id state submittedAt authorCanPushToRepository
          author { __typename ... on Node { id } }
          commit { oid }
        }
      }
      reviewThreads(first: 100) {
        totalCount pageInfo { hasNextPage }
        nodes { id isResolved }
      }
    }
  }
}`;

const identity = z.object({ id: z.string().min(1), __typename: z.string().min(1) });
const review = z.object({
  id: z.string().min(1),
  state: z.enum(["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED", "PENDING"]),
  author: identity.nullable(),
  authorCanPushToRepository: z.unknown().optional(),
  submittedAt: z.string().nullable(),
  commit: z.object({ oid: z.string().regex(/^[a-f0-9]{40}$/i) }).nullable(),
});
const thread = z.object({ id: z.string().min(1), isResolved: z.boolean() });
const connection = z.object({
  totalCount: z.number().int().nonnegative(),
  pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z.array(z.unknown()),
});

const repositoryIdentity = z.object({ nameWithOwner: z.string() });
const snapshot = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    repository: repositoryIdentity.extend({
      deleteBranchOnMerge: z.boolean(),
      pullRequest: z.object({
        number: z.number(),
        state: z.string(),
        isDraft: z.unknown().optional(),
        headRefOid: z.string(),
        headRefName: z.string(),
        baseRefName: z.string(),
        headRepository: repositoryIdentity,
        author: identity,
        reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]).nullable(),
        reviews: connection,
        reviewThreads: connection,
      }),
    }),
  }),
});

function parseCompleteNodes<T extends { id: string }>(
  page: z.infer<typeof connection>,
  nodeSchema: z.ZodType<T>,
): T[] | null {
  if (page.pageInfo.hasNextPage || page.totalCount !== page.nodes.length) return null;
  const parsed = z.array(nodeSchema).safeParse(page.nodes);
  if (!parsed.success || new Set(parsed.data.map(({ id }) => id)).size !== page.totalCount) return null;
  return parsed.data;
}

export function evaluateGitHubReview(
  payload: unknown,
  expected: { slug: string; number: number; head: string; branch: string; base: string },
): string | null | { candidateBotIds: string[] } {
  const parsed = snapshot.safeParse(payload);
  if (!parsed.success) return "评审或讨论查询返回错误、缺权限或证据不完整";
  const repository = parsed.data.data.repository;
  if (repository.deleteBranchOnMerge) return "仓库启用了合并后自动删分支，无法绑定删除提交";
  const pr = repository.pullRequest;
  if (
    repository.nameWithOwner.toLowerCase() !== expected.slug.toLowerCase() ||
    pr.headRepository.nameWithOwner.toLowerCase() !== expected.slug.toLowerCase() ||
    pr.number !== expected.number ||
    pr.state !== "OPEN" ||
    pr.headRefOid.toLowerCase() !== expected.head.toLowerCase() ||
    pr.headRefName !== expected.branch ||
    pr.baseRefName !== expected.base
  ) {
    return "评审证据与当前开放 PR 的仓库、编号、分支或 HEAD 不一致";
  }
  if (pr.isDraft !== false) return "PR 处于草稿状态或草稿状态未知，请确认 PR 已可供评审";

  const threads = parseCompleteNodes(pr.reviewThreads, thread);
  if (!threads) return "讨论记录未知或分页不完整";
  if (threads.some(({ isResolved }) => !isResolved)) return "仍有未解决的评审讨论";
  if (pr.reviewDecision === "CHANGES_REQUESTED" || pr.reviewDecision === "REVIEW_REQUIRED") {
    return `GitHub 评审状态为 ${pr.reviewDecision}`;
  }
  const reviews = parseCompleteNodes(pr.reviews, review);
  if (!reviews) return "评审记录未知或分页不完整";

  const latestByReviewer = new Map<string, {
    state: string;
    authorType: string;
    pushPermission: boolean | null;
    head: string | null;
    submittedAt: number;
    ambiguous: boolean;
  }>();
  for (const { author, state, submittedAt, commit, authorCanPushToRepository } of reviews) {
    if (state === "COMMENTED" || state === "PENDING") continue;
    const time = submittedAt === null ? NaN : Date.parse(submittedAt);
    if (!author || !Number.isFinite(time)) return "正式评审缺少可核对的身份或提交时间";
    if (author.id === pr.author.id) continue;
    const head = commit?.oid.toLowerCase() ?? null;
    const pushPermission =
      author.__typename === "User" && typeof authorCanPushToRepository === "boolean"
        ? authorCanPushToRepository
        : null;
    const previous = latestByReviewer.get(author.id);
    if (previous && previous.submittedAt > time) continue;
    if (previous && previous.submittedAt === time) {
      previous.ambiguous ||= previous.state !== state || previous.head !== head ||
        previous.authorType !== author.__typename || previous.pushPermission !== pushPermission;
      continue;
    }
    latestByReviewer.set(author.id, {
      state, authorType: author.__typename, pushPermission, head, submittedAt: time, ambiguous: false,
    });
  }

  const latest = [...latestByReviewer.entries()].map(([id, opinion]) => ({ id, ...opinion }));
  if (latest.some(({ ambiguous }) => ambiguous)) return "无法确定同一评审人的最新正式意见";
  if (latest.some(({ state }) => state === "CHANGES_REQUESTED")) return "仍有独立评审要求修改";
  if (latest.some(({ state }) => state === "DISMISSED")) return "最新正式评审已被撤销";
  const approvals = latest.filter(({ state, head }) =>
    state === "APPROVED" && head === expected.head.toLowerCase());
  if (approvals.some(({ authorType, pushPermission }) => authorType === "User" && pushPermission === true)) return null;
  const candidateBotIds = approvals.filter(({ authorType }) => authorType === "Bot").map(({ id }) => id);
  return candidateBotIds.length > 0 ? { candidateBotIds } : "当前 HEAD 缺少独立评审人的正式批准";
}
