import { parseDeclineList, parseVerifyRunsBlock } from "@lgtmoose/config";
import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { fifoId, type ReviewJob } from "@lgtmoose/core";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  findingEvents,
  findings,
  pendingReplies,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  verifyRuns,
  withTenant,
} from "@lgtmoose/db";
import {
  GitHubError,
  GitHubPoster,
  pullReviewComments,
  repoPath,
  type GitHubClient,
} from "@lgtmoose/poster";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./database.js";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import type {
  ConversationGitHub,
  ConversationStore,
  ReactableKind,
  StoredFinding,
} from "./conversation.js";
import {
  collaboratorPermission,
  collaboratorPermissionOrThrow,
  latestBranchActivity,
  orgRole,
} from "./github-access.js";
import { conversationGroupId, type VerifyAfterReviewJob } from "./verify-after-review-job.js";
import { declineListCache } from "./author-decline.js";
import { mergeBaseOf } from "./merge-base.js";
import { recordFirst } from "./pull-record.js";
import { decisionStaleAt } from "./decision-stale.js";
import { reviewedBaseAt } from "./reviewed-base.js";
import { skippedUnreadAt } from "./skipped-unread.js";
import { unpostedShadow } from "./shadow-findings.js";
import { repoConfigAt, repoConfigTextAt } from "./repo-config.js";
import { linkFindingComments, unlinkedFindings } from "./relink-aws.js";

type Log = (message: string, fields?: Record<string, unknown>) => void;

const userSchema = z.object({ login: z.string(), type: z.string().optional() }).nullable();
const commentReply = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
  user: userSchema,
  in_reply_to_id: z.number().int().positive().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  pull_request_review_id: z.number().int().positive().nullish(),
});
const reviewReply = z.object({
  body: z.string().nullable().optional(),
  user: userSchema,
  submitted_at: z.string().nullable().optional(),
});
const pullReply = z.object({
  state: z.string(),
  draft: z.boolean().optional(),
  head: z.object({
    sha: z.string(),
    ref: z.string().optional(),
    // Null when a fork's repository was deleted.
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
  base: z.object({
    sha: z.string(),
    ref: z.string().optional(),
    repo: z.object({ default_branch: z.string().optional() }).nullish(),
  }),
  user: userSchema,
  labels: z.array(z.object({ name: z.string() })).optional(),
  updated_at: z.string().optional(),
});
const fileReply = z.array(
  z.object({ filename: z.string(), previous_filename: z.string().optional() }),
);

function split(repo: string): { owner: string; repo: string } {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, repo: name };
}

const isBot = (user: { login: string; type?: string | undefined }) =>
  user.type === "Bot" || user.login.endsWith("[bot]");

/** Where a comment of each kind lives: issue comments, or review comments on the diff. */
const commentPath = (kind: ReactableKind, repo: string, id: number) =>
  `${repoPath(split(repo))}/${kind === "comment" ? "issues" : "pulls"}/comments/${id}`;

/** `decline.blocking_by` by repository and commit, shared by the Lambda's warm invocations (NIC-1203). */
const declineLists = declineListCache();

/**
 * How much later than `created_at` (or its review's `submitted_at`) a review comment's
 * `updated_at` may be without an edit, in milliseconds: GitHub often moves it by a second as it
 * posts one (about 1 in 8 people's replies, NIC-2278). It doesn't for a comment on the pull
 * request, where any difference is an edit.
 */
const REVIEW_COMMENT_SETTLE_MS = 2_000;

/** Whether a comment was edited after `since`. Without both times, it can't be shown unedited. */
function wasEdited(kind: ReactableKind, since?: string, updatedAt?: string): boolean {
  if (since === undefined || updatedAt === undefined) return true;
  const settle = kind === "review_comment" ? REVIEW_COMMENT_SETTLE_MS : 0;
  return !(Date.parse(updatedAt) - Date.parse(since) <= settle);
}

/** A git ref: the commit it points at. */
const refReply = z.object({ object: z.object({ sha: z.string() }) });

/** GitHub for one installation, as the conversation handler uses it. */
export function githubConversation(
  client: GitHubClient,
  slug: () => Promise<string>,
  log: Log,
  /** The App's ID, which tells its check runs from others with its name. */
  appId?: number,
): ConversationGitHub {
  const poster = new GitHubPoster(client, appId === undefined ? {} : { appId });
  const github: ConversationGitHub = {
    slug,
    async comment(kind, repo, commentId, prNumber) {
      let reply: z.infer<typeof commentReply>;
      try {
        reply = commentReply.parse(await client.request("GET", commentPath(kind, repo, commentId)));
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      }
      let edited = wasEdited(kind, reply.created_at, reply.updated_at);
      const reviewId = reply.pull_request_review_id;
      // One drafted in a pending review is created then, and updated when the review is
      // submitted: only a change after that is an edit. A failed read throws, so the job is
      // retried; a review that's gone or gives no time leaves the comment edited.
      if (edited && kind === "review_comment" && reviewId && prNumber !== undefined) {
        const review = await github.review(repo, prNumber, reviewId);
        edited = wasEdited(kind, review?.createdAt, reply.updated_at);
      }
      return {
        body: reply.body ?? "",
        author: reply.user?.login ?? "ghost",
        authorIsBot: reply.user === null ? true : isBot(reply.user),
        // Replies on GitHub are to the thread's first comment.
        ...(kind === "review_comment" ? { threadRootId: reply.in_reply_to_id ?? reply.id } : {}),
        ...(reply.created_at === undefined ? {} : { createdAt: reply.created_at }),
        edited,
      };
    },
    async review(repo, number, reviewId) {
      let reply: z.infer<typeof reviewReply>;
      try {
        reply = reviewReply.parse(
          await client.request(
            "GET",
            `${repoPath(split(repo))}/pulls/${number}/reviews/${reviewId}`,
          ),
        );
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      }
      return {
        body: reply.body ?? "",
        author: reply.user?.login ?? "ghost",
        authorIsBot: reply.user === null ? true : isBot(reply.user),
        ...(typeof reply.submitted_at === "string" ? { createdAt: reply.submitted_at } : {}),
      };
    },
    async pull(repo, number) {
      const reply = pullReply.parse(
        await client.request("GET", `${repoPath(split(repo))}/pulls/${number}`),
      );
      return {
        headSha: reply.head.sha,
        baseSha: reply.base.sha,
        ...(reply.base.ref === undefined ? {} : { baseRef: reply.base.ref }),
        ...(reply.base.repo?.default_branch === undefined
          ? {}
          : { defaultBranch: reply.base.repo.default_branch }),
        author: reply.user?.login ?? "ghost",
        open: reply.state === "open",
        ...(reply.draft === undefined ? {} : { draft: reply.draft }),
        headRepo: reply.head.repo?.full_name ?? null,
        ...(reply.head.ref === undefined ? {} : { headRef: reply.head.ref }),
        ...(reply.user?.type === undefined ? {} : { authorAccountType: reply.user.type }),
        ...(reply.labels === undefined ? {} : { labels: reply.labels.map(({ name }) => name) }),
        ...(reply.updated_at === undefined ? {} : { updatedAt: reply.updated_at }),
      };
    },
    async trustedBots(repo, baseSha) {
      return (await repoConfigAt(client, repo, baseSha)).review.trusted_bots;
    },
    async verifyPlanEnabled(repo, baseSha) {
      return (await repoConfigAt(client, repo, baseSha)).verify_plan.enabled;
    },
    async verifyRunsBlockAt(repo, sha) {
      // On its own, so a problem elsewhere in the file doesn't refuse a run (NIC-1319).
      return parseVerifyRunsBlock(await repoConfigTextAt(client, repo, sha));
    },
    async branchTip(repo, branch) {
      // As a branch, never a tag of the same name (NIC-1203).
      const encoded = branch.split("/").map(encodeURIComponent).join("/");
      const reply = refReply.parse(
        await client.request("GET", `${repoPath(split(repo))}/git/ref/heads/${encoded}`),
      );
      return reply.object.sha;
    },
    latestActivity: (repo, branch) => latestBranchActivity(client, split(repo), branch),
    mergeBase: (repo, baseSha, headSha) => mergeBaseOf(client, split(repo), baseSha, headSha),
    async namedChecksAt(repo, sha) {
      return (await repoConfigAt(client, repo, sha)).checks;
    },
    async declineBlockingBy(repo, sha) {
      // At the commit the branch was resolved to, kept a minute at most across invocations.
      return declineLists(repo, sha, async () =>
        parseDeclineList(await repoConfigTextAt(client, repo, sha)),
      );
    },
    async files(repo, number) {
      const rows = fileReply.parse(
        await client.list(`${repoPath(split(repo))}/pulls/${number}/files`),
      );
      return rows.map((row) =>
        row.previous_filename === undefined
          ? { path: row.filename }
          : { path: row.filename, previousPath: row.previous_filename },
      );
    },
    reviewComments: (repo, number) => pullReviewComments(client, { ...split(repo), pull: number }),
    permission: (repo, login) => collaboratorPermission(client, split(repo), login, log),
    permissionOrThrow: (repo, login) => collaboratorPermissionOrThrow(client, split(repo), login),
    orgRole: (org, login) => orgRole(client, org, login, log),
    async react(kind, repo, commentId, content) {
      await client.request("POST", `${commentPath(kind, repo, commentId)}/reactions`, { content });
    },
    isOurCheck: (repo, sha, asked) => poster.isOurCheck(split(repo), sha, asked),
    async restoreCheck(repo, sha, note) {
      await poster.restoreCheckRun(split(repo), sha, note);
    },
    async reply(kind, repo, number, commentId, body) {
      const base = repoPath(split(repo));
      if (kind === "review_comment") {
        await client.request("POST", `${base}/pulls/${number}/comments/${commentId}/replies`, {
          body,
        });
      } else {
        // An issue comment, and for a submitted review too: reviews take no replies or reactions.
        await client.request("POST", `${base}/issues/${number}/comments`, { body });
      }
    },
  };
  return github;
}

const lower = (repo: string) => repo.toLowerCase();

/**
 * How long a claimed handle hint may go unposted before another comment may claim it (NIC-1119):
 * longer than the conversation Lambda's timeout, so a live post is never raced.
 */
export const HANDLE_HINT_CLAIM_MS = 15 * 60_000;

/**
 * How old a claimant's own unposted claim must be before its retry may claim it again: longer
 * than a post takes, so no attempt of it is still posting. Rarely, a hint is posted twice: an
 * attempt posts it but dies before recording that, and its retry after this window posts it
 * again. Or two overlapping deliveries of one comment straddle the window. That's accepted, as
 * the hint is only a courtesy.
 */
export const HANDLE_HINT_RETRY_MS = 2 * 60_000;

const findingColumns = {
  id: findings.id,
  severity: findings.severity,
  ruleCategory: findings.ruleCategory,
  title: findings.title,
  body: findings.body,
  path: findings.path,
  line: findings.line,
  status: findings.status,
  raisedAtSha: findings.raisedAtSha,
};

function toStored(row: {
  id: string;
  severity: StoredFinding["severity"];
  ruleCategory: string;
  title: string;
  body: string;
  path: string | null;
  line: number | null;
  status: string;
  raisedAtSha: string;
}): StoredFinding {
  return { ...row, path: row.path ?? undefined, line: row.line ?? undefined };
}

/** The conversation handler's tables: pause state, our findings and their events. */
export function drizzleConversationStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): ConversationStore {
  assertTenantId(tenantId);
  const dispatch = drizzleDispatchStore(db, now, tenantId);
  // The handle-hint claims this store made, by PR and claimant, and when (NIC-1119): a release
  // clears only the claim it made, never a later one.
  const claims = new Map<string, Date>();
  const claimKey = (repo: string, number: number, claimant: string) =>
    `${lower(repo)}#${number}#${claimant}`;
  const ofPull = (repo: string, number: number) =>
    and(
      eq(pullRequests.tenantId, tenantId),
      sql`lower(${pullRequests.repo}) = ${lower(repo)}`,
      eq(pullRequests.number, number),
    );
  return {
    async setPaused(repo, number, by) {
      const values = {
        pausedAt: by === undefined ? null : now(),
        pausedBy: by ?? null,
        // resume starts the automatic-review count over. Pausing leaves it where it was.
        ...(by === undefined
          ? {
              reviewCountResetAt: now(),
              reviewRequestHead: null,
              excludedAutomaticRunId: null,
            }
          : {}),
      };
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .insert(pullRequestDispatches)
          // A PR the dispatcher hasn't seen yet: no event acted on, so any job is newer.
          .values({ tenantId, repo: lower(repo), number, lastEventAt: new Date(0), ...values })
          .onConflictDoUpdate({
            target: [
              pullRequestDispatches.tenantId,
              pullRequestDispatches.repo,
              pullRequestDispatches.number,
            ],
            set: { ...values, updatedAt: now() },
          });
      });
    },
    reviewedHead: (repo, number, headSha) => dispatch.reviewed(repo, number, headSha),
    async lastReviewedHead(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ headSha: pullRequests.lastReviewedSha })
          .from(pullRequests)
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${lower(repo)}`,
              eq(pullRequests.number, number),
            ),
          )
          .orderBy(...recordFirst)
          .limit(1);
        return row?.headSha ?? undefined;
      });
    },
    async pullsAtHead(repo, sha) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ number: pullRequestDispatches.number })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.lastEventHead, sha),
            ),
          )
          .orderBy(pullRequestDispatches.number);
        return rows.map((row) => row.number);
      });
    },
    async incompleteReview(repo, number, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [newest] = await tx
          .select({ holds: reviewRuns.decisionHolds })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              ofPull(repo, number),
              eq(reviewRuns.headSha, headSha),
              eq(reviewRuns.status, "succeeded"),
              isNotNull(reviewRuns.decisionHolds),
            ),
          )
          .orderBy(desc(reviewRuns.finishedAt))
          .limit(1);
        return newest?.holds?.includes("incomplete") === true;
      });
    },
    async skippedUnread(repo, number, headSha) {
      return withTenant(db, tenantId, (tx) =>
        skippedUnreadAt(tx, tenantId, ofPull(repo, number), headSha),
      );
    },
    async filesUnread(repo, number, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [newest] = await tx
          .select({ total: reviewRuns.filesTotal, done: reviewRuns.filesDone })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              ofPull(repo, number),
              eq(reviewRuns.headSha, headSha),
              eq(reviewRuns.status, "succeeded"),
              // Not one that only decided again.
              eq(reviewRuns.reviewsCode, true),
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(1);
        return newest !== undefined && newest.done < (newest.total ?? 0);
      });
    },
    async decisionStale(repo, number, headSha, shadow) {
      return withTenant(db, tenantId, (tx) =>
        decisionStaleAt(tx, tenantId, ofPull(repo, number), headSha, shadow),
      );
    },
    async reviewedBase(repo, number, headSha) {
      return withTenant(db, tenantId, (tx) =>
        reviewedBaseAt(tx, tenantId, ofPull(repo, number), headSha),
      );
    },
    async pendingFixClaims(repo, number, headSha, shadow) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({ id: findings.id })
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              ofPull(repo, number),
              eq(findings.source, "self"),
              inArray(findings.status, ["open", "outdated"]),
              isNotNull(findings.fixClaimedAt),
              // A claim checked at this head without settling waits for a push or a new claim
              // (NIC-1201): a recheck now would only say the same.
              or(isNull(findings.fixClaimCheckedSha), ne(findings.fixClaimCheckedSha, headSha)),
              // What the recheck can take, as prepare reads it: a placed finding raised at a full
              // commit, posted (not an unanswered shadow one), with no reply waiting for the judge,
              // which answers it instead. Prepare marks any other claim it can't take as checked.
              isNotNull(findings.path),
              isNotNull(findings.line),
              isNotNull(findings.side),
              sql`${findings.raisedAtSha} ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'`,
              // In shadow mode the recheck takes those too.
              ...(shadow ? [] : [not(unpostedShadow())]),
              notExists(
                tx
                  .select({ one: sql`1` })
                  .from(pendingReplies)
                  .where(
                    and(
                      eq(pendingReplies.tenantId, tenantId),
                      eq(pendingReplies.findingId, findings.id),
                      eq(pendingReplies.kind, "reply"),
                      eq(pendingReplies.status, "pending"),
                    ),
                  ),
              ),
            ),
          )
          .limit(1);
        return row !== undefined;
      });
    },
    async findingByComment(repo, number, commentId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select(findingColumns)
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              ofPull(repo, number),
              eq(findings.source, "self"),
              eq(findings.githubCommentId, commentId),
            ),
          )
          .limit(1);
        return row === undefined ? undefined : toStored(row);
      });
    },
    async verifyFindings(repo, number, scenario) {
      return withTenant(db, tenantId, (tx) =>
        tx
          .select({
            id: findings.id,
            fingerprint: findings.fingerprint,
            status: findings.status,
          })
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              ofPull(repo, number),
              eq(findings.source, "verify"),
              eq(findings.scenarioId, scenario),
            ),
          ),
      );
    },
    async openFindings(repo, number, shadow) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select(findingColumns)
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              ofPull(repo, number),
              eq(findings.source, "self"),
              inArray(findings.status, ["open", "outdated"]),
              // Out of shadow mode nobody can see an unposted shadow finding, to decline it.
              ...(shadow ? [] : [not(unpostedShadow())]),
            ),
          );
        return rows.map(toStored);
      });
    },
    unlinkedFindings: (repo, number) => unlinkedFindings(db, tenantId, { repo, number }),
    linkComments: (links, tried) => linkFindingComments(db, tenantId, links, tried),
    async findingsAt(repo, number, path, line) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select(findingColumns)
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              ofPull(repo, number),
              eq(findings.source, "self"),
              eq(findings.path, path),
              gte(findings.line, line),
              or(
                lte(findings.startLine, line),
                and(isNull(findings.startLine), eq(findings.line, line)),
              ),
            ),
          )
          .limit(3);
        return rows.map(toStored);
      });
    },
    async decline(findingId, login, commentId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .update(findings)
          .set({ status: "declined", updatedAt: now() })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.id, findingId),
              inArray(findings.status, ["open", "outdated"]),
            ),
          )
          .returning({ sha: findings.raisedAtSha });
        if (row === undefined) return false;
        await tx.insert(findingEvents).values({
          tenantId,
          findingId,
          type: "declined",
          actor: "human",
          actorLogin: login,
          sha: row.sha,
          githubCommentId: commentId,
        });
        return true;
      });
    },
    async claimFix(findingId, login, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [free] = await tx
          .select({ id: findings.id })
          .from(findings)
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.id, findingId),
              isNull(findings.fixClaimedAt),
              // Claimed before, and since then found still there at this head.
              notExists(
                tx
                  .select({ one: sql`1` })
                  .from(findingEvents)
                  .where(
                    and(
                      eq(findingEvents.tenantId, tenantId),
                      eq(findingEvents.findingId, findings.id),
                      eq(findingEvents.type, "fix_claimed"),
                      eq(findings.blocker, "still_present"),
                      eq(findings.blockerSha, headSha),
                      lt(findingEvents.createdAt, findings.blockerAt),
                    ),
                  ),
              ),
            ),
          )
          .for("update");
        if (free === undefined) return false;
        // The claim `findings ack` makes, its event included. Null when it can't take one.
        const { rows } = (await tx.execute(
          sql`select lgtmoose_claim_fix(${findingId}::uuid, ${login}) as at`,
        )) as unknown as { rows: { at: unknown }[] };
        return rows[0]?.at !== undefined && rows[0].at !== null;
      });
    },
    async heldDecline(findingId, blocker, headSha) {
      // NIC-1202: only while it's open or outdated; the next run keeps it unless it knows better.
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(findings)
          .set({
            blocker: blocker.reason,
            blockerDetail: blocker.detail ?? null,
            // No run's head: a person said this, between runs. On the database's clock, as a run's
            // read time and a fix claim are, so a run that read the findings earlier leaves it.
            blockerSha: null,
            blockerAt: sql`now()`,
          })
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(findings.id, findingId),
              inArray(findings.status, ["open", "outdated"]),
              // Marked fixed and waiting for a recheck: that's what it shows, not this. One a
              // recheck already checked at the PR's head now isn't waiting, and the decline is its
              // reason; checked at an older head, a recheck takes it again.
              or(isNull(findings.fixClaimedAt), eq(findings.fixClaimCheckedSha, headSha)),
            ),
          );
      });
    },
    async declineReason(findingId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            author: findingEvents.actorLogin,
            body: pendingReplies.body,
            // A decline from the CLI or the dashboard (NIC-1140): its reason, with no reply.
            reason: findingEvents.reason,
          })
          .from(findingEvents)
          .leftJoin(
            pendingReplies,
            and(
              eq(pendingReplies.tenantId, tenantId),
              eq(pendingReplies.githubCommentId, findingEvents.githubCommentId),
            ),
          )
          .where(
            and(
              eq(findingEvents.tenantId, tenantId),
              eq(findingEvents.findingId, findingId),
              inArray(findingEvents.type, ["declined", "dispute_answered"]),
              isNotNull(findingEvents.actorLogin),
              or(isNotNull(pendingReplies.body), isNotNull(findingEvents.reason)),
            ),
          )
          .orderBy(desc(findingEvents.createdAt))
          .limit(1);
        const body = row?.body ?? row?.reason ?? undefined;
        return row === undefined || row.author === null || body === undefined
          ? undefined
          : { author: row.author, body };
      });
    },
    async commentsThrough(repo, number, at) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequests)
          .set({
            commentsThrough: sql`greatest(coalesce(${pullRequests.commentsThrough}, ${at}), ${at})`,
            updatedAt: now(),
          })
          .where(ofPull(repo, number));
      });
    },
    async claimHandleHint(repo, number, claimant) {
      const at = now();
      const stale = new Date(at.getTime() - HANDLE_HINT_CLAIM_MS);
      const retry = new Date(at.getTime() - HANDLE_HINT_RETRY_MS);
      const d = pullRequestDispatches;
      return withTenant(db, tenantId, async (tx) => {
        // One statement: two comments handled at once can't both claim it. A claim whose hint was
        // never posted is taken again by the same comment's retry once no attempt can still be
        // posting (`HANDLE_HINT_RETRY_MS`), or by any comment once it's stale (the Lambda died in
        // between). A posted hint is never claimed again.
        const rows = await tx
          .insert(d)
          .values({
            tenantId,
            repo: lower(repo),
            number,
            lastEventAt: new Date(0),
            handleHintAt: at,
            handleHintClaimant: claimant,
          })
          .onConflictDoUpdate({
            target: [d.tenantId, d.repo, d.number],
            set: {
              handleHintAt: at,
              handleHintPosted: false,
              handleHintClaimant: claimant,
              updatedAt: at,
            },
            setWhere: sql`(${d.handleHintAt} is null and not ${d.handleHintPosted}) or (not ${d.handleHintPosted} and (${d.handleHintAt} < ${stale} or (${d.handleHintClaimant} = ${claimant} and ${d.handleHintAt} < ${retry})))`,
          })
          .returning({ repo: d.repo });
        if (rows.length > 0) {
          // What a failed post gives back: this claim, and no later one.
          claims.set(claimKey(repo, number, claimant), at);
          return "claimed";
        }
        // Not ours to post now: say whose it is and whether it was posted, so this comment is
        // never told it did nothing when it, or another comment still posting, has the hint.
        const [held] = await tx
          .select({ posted: d.handleHintPosted, claimant: d.handleHintClaimant })
          .from(d)
          .where(and(eq(d.tenantId, tenantId), eq(d.repo, lower(repo)), eq(d.number, number)));
        const posted = held?.posted === true;
        if (held?.claimant === claimant) return posted ? "mine-posted" : "mine-pending";
        return posted ? "other-posted" : "other-pending";
      });
    },
    async handleHintPosted(repo, number) {
      // Posted: nothing of this PR's is released any more.
      const prefix = `${lower(repo)}#${number}#`;
      for (const key of claims.keys()) if (key.startsWith(prefix)) claims.delete(key);
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          .set({ handleHintPosted: true, updatedAt: now() })
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
            ),
          );
      });
    },
    async recordVerifyRun(run) {
      // A redelivered comment records nothing new (NIC-1319): it gets the first one's ID.
      const repo = lower(run.repo);
      return withTenant(db, tenantId, async (tx) => {
        const [made] = await tx
          .insert(verifyRuns)
          .values({ tenantId, ...run, repo })
          .onConflictDoNothing({
            target: [
              verifyRuns.tenantId,
              verifyRuns.repo,
              verifyRuns.prNumber,
              verifyRuns.requestKey,
              verifyRuns.app,
            ],
          })
          .returning({ id: verifyRuns.id });
        if (made !== undefined) return made.id;
        const [held] = await tx
          .select({ id: verifyRuns.id })
          .from(verifyRuns)
          .where(
            and(
              eq(verifyRuns.tenantId, tenantId),
              eq(verifyRuns.repo, repo),
              eq(verifyRuns.prNumber, run.prNumber),
              eq(verifyRuns.requestKey, run.requestKey),
              eq(verifyRuns.app, run.app),
            ),
          );
        if (held === undefined) throw new Error("The verify run was neither recorded nor found.");
        return held.id;
      });
    },
    async reviewOutcome(runId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            repo: pullRequests.repo,
            prNumber: pullRequests.number,
            installationId: pullRequests.installationId,
            headSha: reviewRuns.headSha,
            status: reviewRuns.status,
            reviewsCode: reviewRuns.reviewsCode,
            shadow: reviewRuns.shadow,
            complete: reviewRuns.complete,
            decision: reviewRuns.decision,
            blocking: reviewRuns.decisionBlocking,
            holds: reviewRuns.decisionHolds,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              eq(reviewRuns.id, runId),
            ),
          );
        if (row === undefined) return undefined;
        const { installationId, decision, blocking, ...rest } = row;
        return {
          ...rest,
          reviewsCode: row.reviewsCode === true,
          complete: row.complete === true,
          holds: row.holds ?? [],
          ...(installationId === null ? {} : { installationId }),
          ...(decision === null ? {} : { decision }),
          ...(blocking === null ? {} : { blocking }),
        };
      });
    },
    async verifiedApps(repo, number, headSha, requestKey) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            app: verifyRuns.app,
            key: verifyRuns.requestKey,
            status: verifyRuns.status,
          })
          .from(verifyRuns)
          .where(
            and(
              eq(verifyRuns.tenantId, tenantId),
              eq(verifyRuns.repo, lower(repo)),
              eq(verifyRuns.prNumber, number),
              eq(verifyRuns.headSha, headSha),
            ),
          );
        const own = new Set(rows.flatMap((row) => (row.key === requestKey ? [row.app] : [])));
        return new Set(
          rows.flatMap((row) => (row.status === "blocked" || own.has(row.app) ? [] : [row.app])),
        );
      });
    },
    async releaseHandleHint(repo, number, claimant) {
      // Only the claim this store made for this claimant, still unposted: never one another
      // comment, or a later attempt of the same one, has taken since.
      const key = claimKey(repo, number, claimant);
      const at = claims.get(key);
      if (at === undefined) return;
      claims.delete(key);
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          .set({
            handleHintAt: null,
            handleHintPosted: false,
            handleHintClaimant: null,
            updatedAt: now(),
          })
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
              eq(pullRequestDispatches.handleHintClaimant, claimant),
              eq(pullRequestDispatches.handleHintAt, at),
              eq(pullRequestDispatches.handleHintPosted, false),
            ),
          );
      });
    },
    async claimCommentReply(repo, number, key) {
      const at = now();
      const d = pullRequestDispatches;
      const replied = d.repliedComments;
      return withTenant(db, tenantId, async (tx) => {
        // One statement, as the handle hint's claim: of two jobs for one comment, the second
        // waits on the row and then finds the key. The newest 50 are kept, as `noteDelivery`'s.
        const rows = await tx
          .insert(d)
          .values({
            tenantId,
            repo: lower(repo),
            number,
            lastEventAt: new Date(0),
            repliedComments: [key],
          })
          .onConflictDoUpdate({
            target: [d.tenantId, d.repo, d.number],
            set: {
              repliedComments: sql`(array_append(coalesce(${replied}, '{}'::text[]), ${key}::text))[greatest(1, coalesce(cardinality(${replied}), 0) + 1 - 49):]`,
              updatedAt: at,
            },
            setWhere: sql`not (${key}::text = any(coalesce(${replied}, '{}'::text[])))`,
          })
          .returning({ repo: d.repo });
        return rows.length > 0;
      });
    },
    async commentReplyClaimed(repo, number, key) {
      const d = pullRequestDispatches;
      return withTenant(db, tenantId, async (tx) => {
        const [claimed] = await tx
          .select({ number: d.number })
          .from(d)
          .where(
            and(
              eq(d.tenantId, tenantId),
              eq(d.repo, lower(repo)),
              eq(d.number, number),
              sql`${key}::text = any(${d.repliedComments})`,
            ),
          )
          .limit(1);
        return claimed !== undefined;
      });
    },
    async releaseCommentReply(repo, number, key) {
      // Only this comment's key: no other job holds it while this one's claim stands.
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequestDispatches)
          .set({
            repliedComments: sql`array_remove(${pullRequestDispatches.repliedComments}, ${key}::text)`,
            updatedAt: now(),
          })
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, lower(repo)),
              eq(pullRequestDispatches.number, number),
            ),
          );
      });
    },
  };
}

/** Reviews a command asks for, onto the gateway's FIFO job queue in the PR's group. */
export function sqsJobQueue(
  client: Pick<SQSClient, "send">,
  queueUrl: string,
): { send(job: ReviewJob | VerifyAfterReviewJob): Promise<void> } {
  return {
    async send(job) {
      await client.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(job),
          MessageGroupId: fifoId(conversationGroupId(job)),
          MessageDeduplicationId: fifoId(job.deliveryId),
        }),
      );
    },
  };
}
