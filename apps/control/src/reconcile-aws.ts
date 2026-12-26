import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { isBotUser, statusLabels, type RepoConfig } from "@lgtmoose/config";
import { fifoId } from "@lgtmoose/core";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  dispatchedExecutions,
  pendingReplies,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  spendLedger,
  withTenant,
} from "@lgtmoose/db";
import {
  GitHubClient,
  GitHubError,
  GitHubLabelClient,
  appJwt,
  installationTokenProvider,
  repoPath,
} from "@lgtmoose/poster";
import { syncStatusLabel } from "@lgtmoose/summary";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  decidesCredentialsWait,
  newestRunFirst,
  reviewWaitsOnCredentials,
} from "./dashboard-waiting.js";
import { mayMention } from "./commands.js";
import type { Db } from "./database.js";
import { executionName } from "./dispatch.js";
import { readRequest } from "./dispatch-aws.js";
import { waitsOnReviewedHead } from "./job.js";
import { recordFirst } from "./pull-record.js";
import { fullForApprovalDeliveryId } from "./reconcile.js";
import { repoConfigAt } from "./repo-config.js";
import { mergeBaseOf } from "./merge-base.js";
import { baseInHand, reviewedBaseAt } from "./reviewed-base.js";

/** How long a recorded reply is left to the run its comment asked for before the reconciler asks again. */
export const PENDING_REPLY_GRACE_MS = 30 * 60_000;
import type {
  ChecksWaitRow,
  CredentialsWaitRow,
  HumanComment,
  InstallationGitHub,
  OpenPull,
  ReconcileGitHub,
  ReconcileQueue,
  ReconcileStore,
} from "./reconcile.js";

/** `pull_requests` and `review_runs`, as the reconciler reads and restores them. */
export function drizzleReconcileStore(
  db: Db,
  now: () => Date = () => new Date(),
  tenantId: string = DEFAULT_TENANT_ID,
): ReconcileStore {
  assertTenantId(tenantId);
  return {
    async pullRequests(repo, numbers) {
      if (numbers !== undefined && numbers.length === 0) return new Map();
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            id: pullRequests.id,
            number: pullRequests.number,
            headSha: pullRequests.headSha,
            lastReviewedSha: pullRequests.lastReviewedSha,
            statusLabel: pullRequests.statusLabel,
            commentsThrough: pullRequests.commentsThrough,
            recordedAt: pullRequests.createdAt,
            reviewShadow: pullRequests.reviewShadow,
            outOfReview: pullRequests.outOfReview,
          })
          .from(pullRequests)
          // GitHub names are case-insensitive; rows keep the spelling a job had.
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              numbers === undefined ? undefined : inArray(pullRequests.number, [...numbers]),
            ),
          )
          .orderBy(...recordFirst);
        // The record goes in last, over any other row the PR has.
        return new Map(
          rows.toReversed().map((row) => [
            row.number,
            {
              id: row.id,
              headSha: row.headSha,
              lastReviewedSha: row.lastReviewedSha ?? undefined,
              statusLabel: row.statusLabel ?? undefined,
              commentsThrough: row.commentsThrough ?? undefined,
              recordedAt: row.recordedAt,
              ...(row.reviewShadow === false ? { reviewLive: true } : {}),
              ...(row.outOfReview ? { outOfReview: true } : {}),
            },
          ]),
        );
      });
    },
    async baseBefore(pullRequestId, headSha, baseSha) {
      return withTenant(db, tenantId, async (tx) => {
        const pull = eq(reviewRuns.pullRequestId, pullRequestId);
        const reviewed = await reviewedBaseAt(tx, tenantId, pull, headSha);
        if (reviewed === undefined || reviewed.baseSha === baseSha) return undefined;
        return (await baseInHand(tx, tenantId, reviewed, baseSha)) ? undefined : reviewed;
      });
    },
    async postedRunAt(pullRequestId, headSha) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            runId: reviewRuns.id,
            headSha: reviewRuns.headSha,
            statusLabel: reviewRuns.statusLabel,
            reviewEvent: reviewRuns.reviewEvent,
            reviewId: reviewRuns.reviewId,
            reviewHeld: reviewRuns.reviewHeld,
            shadow: reviewRuns.shadow,
          })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.headSha, headSha),
              eq(reviewRuns.wrotePr, true),
            ),
          )
          .orderBy(...newestRunFirst)
          .limit(1);
        return row === undefined
          ? undefined
          : {
              runId: row.runId,
              headSha: row.headSha,
              statusLabel: row.statusLabel ?? undefined,
              reviewEvent: row.reviewEvent ?? undefined,
              reviewId: row.reviewId ?? undefined,
              reviewHeld: row.reviewHeld ?? undefined,
              shadow: row.shadow,
            };
      });
    },
    async restore(pullRequestId, recordedHead, run) {
      return withTenant(db, tenantId, async (tx) => {
        const updated = await tx
          .update(pullRequests)
          .set({
            headSha: run.headSha,
            lastReviewedSha: run.headSha,
            ...(run.statusLabel === undefined ? {} : { statusLabel: run.statusLabel }),
            // Without a review of its own (a quiet or covered run), none is recorded: the next
            // run then posts one rather than trust a review of another head.
            lastReviewEvent: run.reviewEvent ?? null,
            lastReviewId: run.reviewId ?? null,
            // None for a run from before it was kept per run (NIC-1800), as for one without.
            lastReviewHeld: run.reviewHeld ?? null,
            // Whether that record was on GitHub (NIC-1141): not known, not trusted.
            reviewShadow: run.shadow ?? null,
            updatedAt: now(),
          })
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              eq(pullRequests.id, pullRequestId),
              eq(pullRequests.headSha, recordedHead),
            ),
          )
          .returning({ id: pullRequests.id });
        return updated.length > 0;
      });
    },
    async pendingReply(pullRequestId) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            id: pendingReplies.id,
            attempts: pendingReplies.attempts,
            kind: pendingReplies.kind,
          })
          .from(pendingReplies)
          .where(
            and(
              eq(pendingReplies.tenantId, tenantId),
              eq(pendingReplies.pullRequestId, pullRequestId),
              eq(pendingReplies.status, "pending"),
              // Not one just recorded: its own run was asked for and is likely under way.
              lt(pendingReplies.createdAt, new Date(now().getTime() - PENDING_REPLY_GRACE_MS)),
            ),
          )
          .orderBy(asc(pendingReplies.createdAt))
          .limit(1);
        if (row === undefined) return undefined;
        // Only the newest run: one that failed, or found nothing to judge, isn't asked for daily.
        // Not one that only decided again with no batch reserved: past a cap, it left the reply
        // waiting too (NIC-2407).
        const [run] = await tx
          .select({ status: reviewRuns.status, turnedAway: reviewRuns.turnedAway })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              or(
                ne(reviewRuns.status, "succeeded"),
                sql`coalesce(${reviewRuns.reviewsCode}, true)`,
                exists(
                  tx
                    .select({ one: sql`1` })
                    .from(spendLedger)
                    .where(
                      and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, reviewRuns.id)),
                    ),
                ),
              ),
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(1);
        const capped = run?.status === "turned_away" && run.turnedAway === "spend_cap";
        return { ...row, ...(capped ? { capped } : {}) };
      });
    },
    async waitingOnCredentials(repo, numbers) {
      if (numbers.length === 0) return new Map();
      return withTenant(db, tenantId, async (tx) => {
        // Each of these PRs' newest run, and its newest run that says whether it waits on
        // credentials (`decidesCredentialsWait`): a superseded run, or one for replies the gate
        // turned away, leaves the PR as the run before it left it.
        const newest = (deciding: boolean) =>
          tx
            .selectDistinctOn([reviewRuns.pullRequestId], {
              number: pullRequests.number,
              runId: reviewRuns.id,
              headSha: reviewRuns.headSha,
              status: reviewRuns.status,
              turnedAway: reviewRuns.turnedAway,
              kind: reviewRuns.turnedAwayKind,
              requested: reviewRuns.turnedAwayRequested,
              actor: reviewRuns.turnedAwayActor,
              requeuedAt: reviewRuns.credentialsRequeuedAt,
              authorId: pullRequests.authorId,
              eventAt: reviewRuns.eventAt,
              createdAt: reviewRuns.createdAt,
            })
            .from(reviewRuns)
            .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
            .where(
              and(
                eq(reviewRuns.tenantId, tenantId),
                eq(pullRequests.tenantId, tenantId),
                sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
                inArray(pullRequests.number, [...numbers]),
                ...(deciding ? [decidesCredentialsWait] : []),
              ),
            )
            .orderBy(reviewRuns.pullRequestId, ...newestRunFirst);
        const decided = await newest(true);
        const latest = await newest(false);
        const turnedAway = (row: { status: string; turnedAway: string | null }, reason: string) =>
          row.status === "turned_away" && row.turnedAway === reason;
        const rowOf = (row: (typeof decided)[number], waitsFor: "review" | "replies") => ({
          runId: row.runId,
          headSha: row.headSha,
          authorId: row.authorId ?? undefined,
          // The run's own time, as the runs are ordered (`newestRunFirst`).
          since: row.eventAt ?? row.createdAt,
          waitsFor,
          ...(row.kind === null ? {} : { kind: row.kind }),
          ...(row.requested === null ? {} : { requested: row.requested }),
          ...(row.actor === null ? {} : { actor: row.actor }),
        });
        const waiting = new Map<number, CredentialsWaitRow>();
        // A run the reconciler queued a run for already waits no more: that one was queued once,
        // and whatever became of it (dropped on a paused PR, say), it isn't queued again.
        const queued = (row: { requeuedAt: Date | null }) => row.requeuedAt !== null;
        for (const row of latest) {
          if (queued(row)) continue;
          // Its replies wait on the author's credentials, though its code doesn't.
          if (
            turnedAway(row, "conversation_credentials") ||
            turnedAway(row, "credentials_reviewed_head")
          ) {
            waiting.set(row.number, rowOf(row, "replies"));
          }
        }
        const newestOf = new Map(latest.map((row) => [row.number, row]));
        for (const row of decided) {
          // A review queued again (`queued`) waits no more; a newer run for replies turned away,
          // set above, still does.
          if (!reviewWaitsOnCredentials(row)) continue;
          // Every run after it decides nothing (`decidesCredentialsWait`): a push its trigger turned
          // away (under `label_once`, say), a run for replies turned away, a superseded one. The
          // PR still waits, on the newest one's head now.
          const newestRow = newestOf.get(row.number);
          const carried =
            newestRow !== undefined &&
            newestRow.runId !== row.runId &&
            newestRow.headSha !== row.headSha;
          waiting.set(row.number, {
            ...rowOf(row, "review"),
            ...(carried ? { carriedTo: newestRow.headSha } : {}),
          });
        }
        return waiting;
      });
    },
    async skippedHeads(repo, numbers) {
      if (numbers.length === 0) return new Map();
      return withTenant(db, tenantId, async (tx) => {
        // Each PR's newest run that decides its wait (`decidesCredentialsWait`), as above.
        const rows = await tx
          .selectDistinctOn([reviewRuns.pullRequestId], {
            number: pullRequests.number,
            headSha: reviewRuns.headSha,
            status: reviewRuns.status,
            turnedAway: reviewRuns.turnedAway,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              inArray(pullRequests.number, [...numbers]),
              decidesCredentialsWait,
            ),
          )
          .orderBy(reviewRuns.pullRequestId, ...newestRunFirst);
        const skipped = new Map<number, string>();
        for (const row of rows) {
          if (row.status === "turned_away" && row.turnedAway === "bot_or_fork") {
            skipped.set(row.number, row.headSha);
          }
        }
        return skipped;
      });
    },
    async heldForFullReview(repo, numbers) {
      if (numbers.length === 0) return new Map();
      return withTenant(db, tenantId, async (tx) => {
        // Each of these PRs' newest run, of any status, with whether the PR is paused. Read only
        // for the open PRs listed, one row each.
        const newest = await tx
          .selectDistinctOn([reviewRuns.pullRequestId], {
            pullRequestId: reviewRuns.pullRequestId,
            number: pullRequests.number,
            headSha: reviewRuns.headSha,
            status: reviewRuns.status,
            holds: reviewRuns.decisionHolds,
            pausedAt: pullRequestDispatches.pausedAt,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .leftJoin(
            pullRequestDispatches,
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              eq(pullRequestDispatches.number, pullRequests.number),
            ),
          )
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              inArray(pullRequests.number, [...numbers]),
            ),
          )
          .orderBy(reviewRuns.pullRequestId, ...newestRunFirst);
        // `approve_disabled` (`gate.approve: false`) comes with every decision there: it isn't
        // another hold on the approval.
        const holdsOf = (holds: string[]) => holds.filter((hold) => hold !== "approve_disabled");
        const held = newest.filter(
          (row) =>
            row.status === "succeeded" &&
            row.pausedAt === null &&
            row.holds !== null &&
            holdsOf(row.holds).join() === "full_review_required",
        );
        if (held.length === 0) return new Map();
        // A first or full review at the head, whatever became of it (failed, or stopped by a spend
        // cap): the head isn't queued one again.
        const full = await tx
          .select({ pullRequestId: reviewRuns.pullRequestId, headSha: reviewRuns.headSha })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              inArray(
                reviewRuns.pullRequestId,
                held.map((row) => row.pullRequestId),
              ),
              inArray(reviewRuns.kind, ["first", "full"]),
            ),
          );
        const read = new Set(full.map((row) => `${row.pullRequestId}@${row.headSha}`));
        const unread = held.filter((row) => !read.has(`${row.pullRequestId}@${row.headSha}`));
        if (unread.length === 0) return new Map();
        // The full review queued for the head before, once the dispatcher recorded its execution
        // (it records it before it starts it, and keeps the row if the start throws), whatever
        // became of it: its run is `incremental` until it plans, so one turned away (for CI, a
        // spend cap or access) or failed while cloning isn't a full run above (NIC-1685). Until
        // a row is recorded (deferred by the pooled queue, or refused as `blocked` behind a
        // review running at the head), the head is still listed and queued again each sweep.
        // The execution is named after the head's delivery ID, under the state machine's ARN.
        const recorded = await tx
          .select({ executionArn: dispatchedExecutions.executionArn })
          .from(dispatchedExecutions)
          .where(
            and(
              eq(dispatchedExecutions.tenantId, tenantId),
              eq(dispatchedExecutions.repo, repo.toLowerCase()),
              inArray(
                dispatchedExecutions.number,
                unread.map((row) => row.number),
              ),
              inArray(
                dispatchedExecutions.headSha,
                unread.map((row) => row.headSha),
              ),
            ),
          );
        const queued = (row: (typeof unread)[number]) => {
          const name = executionName(
            repo,
            row.number,
            row.headSha,
            fullForApprovalDeliveryId(repo, row.number, row.headSha),
          );
          return recorded.some((execution) => execution.executionArn.endsWith(`:${name}`));
        };
        return new Map(
          unread.filter((row) => !queued(row)).map((row) => [row.number, row.headSha]),
        );
      });
    },
    async heldAsDraft(repo, numbers) {
      if (numbers.length === 0) return new Map();
      return withTenant(db, tenantId, async (tx) => {
        // Not a run that recorded no decision: turned away, running or failed.
        const decisions = await tx
          .selectDistinctOn([reviewRuns.pullRequestId], {
            number: pullRequests.number,
            headSha: reviewRuns.headSha,
            holds: reviewRuns.decisionHolds,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              inArray(pullRequests.number, [...numbers]),
              eq(reviewRuns.status, "succeeded"),
              isNotNull(reviewRuns.decisionHolds),
            ),
          )
          .orderBy(reviewRuns.pullRequestId, ...newestRunFirst);
        const held = decisions.filter((row) => row.holds?.includes("draft"));
        return new Map(held.map((row) => [row.number, row.headSha]));
      });
    },
    async markOutOfReview(pullRequestId, outOfReview) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(pullRequests)
          .set({ outOfReview })
          .where(and(eq(pullRequests.tenantId, tenantId), eq(pullRequests.id, pullRequestId)));
      });
    },
    async closedCandidates(repo, openNumbers, limit) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({ number: pullRequests.number })
          .from(pullRequests)
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              eq(pullRequests.outOfReview, false),
              openNumbers.length === 0
                ? undefined
                : notInArray(pullRequests.number, [...openNumbers]),
            ),
          )
          .orderBy(desc(pullRequests.updatedAt), desc(pullRequests.number))
          .limit(limit);
        return rows.map((row) => row.number);
      });
    },
    async markClosedOutOfReview(repo, which) {
      if ("numbers" in which && which.numbers.length === 0) return 0;
      const only =
        "numbers" in which ? inArray(pullRequests.number, [...which.numbers]) : undefined;
      const except =
        "except" in which && which.except.length > 0
          ? notInArray(pullRequests.number, [...which.except])
          : undefined;
      return withTenant(db, tenantId, async (tx) => {
        const marked = await tx
          .update(pullRequests)
          .set({ outOfReview: true })
          .where(
            and(
              eq(pullRequests.tenantId, tenantId),
              sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
              eq(pullRequests.outOfReview, false),
              only,
              except,
            ),
          )
          .returning({ id: pullRequests.id });
        return marked.length;
      });
    },
    async credentialsRequeued(runId) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({ credentialsRequeuedAt: now() })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)));
      });
    },
    async checksWaits(repo) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            number: pullRequestDispatches.number,
            headSha: pullRequestDispatches.checksWaitSha,
            since: pullRequestDispatches.checksWaitSince,
            state: pullRequestDispatches.checksWaitState,
            request: pullRequestDispatches.checksWaitRequest,
          })
          .from(pullRequestDispatches)
          .where(
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, repo.toLowerCase()),
              isNotNull(pullRequestDispatches.checksWaitSha),
            ),
          );
        const waits = new Map<number, ChecksWaitRow>();
        for (const row of rows) {
          if (row.headSha === null || row.since === null) continue;
          const request = readRequest(row.request);
          waits.set(row.number, {
            headSha: row.headSha,
            since: row.since,
            state: row.state ?? undefined,
            ...(request?.command === undefined ? {} : { asked: true }),
            ...(waitsOnReviewedHead(request) ? { full: true } : {}),
          });
        }
        return waits;
      });
    },
  };
}

/** Review jobs onto the gateway's FIFO job queue. */
export function sqsReconcileQueue(
  client: Pick<SQSClient, "send">,
  queueUrl: string,
): ReconcileQueue {
  return {
    async send(job, options) {
      await client.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(job),
          MessageGroupId: fifoId(options.groupId),
          MessageDeduplicationId: fifoId(options.dedupeId),
        }),
      );
    },
  };
}

const installationsReply = z.array(
  z.object({
    id: z.number().int().positive(),
    account: z.object({ login: z.string() }).nullable(),
  }),
);
const repositoriesReply = z.object({
  repositories: z.array(
    z.object({ id: z.number(), full_name: z.string(), archived: z.boolean().optional() }),
  ),
});
const pullsReply = z.array(
  z.object({
    number: z.number().int().positive(),
    head: z.object({ sha: z.string() }),
    base: z.object({ sha: z.string(), ref: z.string() }),
    user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
    draft: z.boolean().optional(),
    labels: z.array(z.object({ name: z.string() })).default([]),
    updated_at: z.string(),
  }),
);
const pullReply = z.object({ state: z.string() });
const commentsReply = z.array(
  z.object({
    id: z.number().int().positive(),
    created_at: z.string(),
    body: z.string().nullish(),
    in_reply_to_id: z.number().nullish(),
    user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
  }),
);

const isBot = (user: { login: string; type?: string | undefined }) =>
  user.type === "Bot" || user.login.endsWith("[bot]");

function split(repo: string): { owner: string; repo: string } {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, repo: name };
}

export interface GitHubAppCredentials {
  appId: number;
  privateKey: string;
}

/** GitHub as the App: its installations with the App JWT, the rest with installation tokens. */
export function githubReconcile(
  app: GitHubAppCredentials,
  options: { timeoutMs: number; apiUrl?: string; fetch?: typeof fetch },
): ReconcileGitHub {
  const client = (token: () => Promise<string>) =>
    new GitHubClient({
      token,
      timeoutMs: options.timeoutMs,
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  const asApp = client(async () => appJwt(app.appId, app.privateKey));
  return {
    async installations() {
      const rows = installationsReply.parse(await asApp.list("/app/installations"));
      return rows.flatMap((row) =>
        row.account === null ? [] : [{ id: row.id, account: row.account.login }],
      );
    },
    async forInstallation(installationId) {
      const github = client(
        installationTokenProvider({
          ...app,
          installationId,
          timeoutMs: options.timeoutMs,
          ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }),
      );
      return installationGitHub(github);
    },
  };
}

/** One installation's calls. Exported for tests with a fake `fetch`. */
export function installationGitHub(github: GitHubClient): InstallationGitHub {
  // One read per repository and base commit: the status labels and the review settings share it.
  const configs = new Map<string, Promise<RepoConfig>>();
  const config = (repo: string, baseSha: string) => {
    const key = `${repo.toLowerCase()}@${baseSha}`;
    let read = configs.get(key);
    if (read === undefined) {
      read = repoConfigAt(github, repo, baseSha);
      // A failed read is tried again next time, not remembered.
      read.catch(() => configs.delete(key));
      configs.set(key, read);
    }
    return read;
  };
  return {
    async repositories() {
      const pages = await github.list(
        "/installation/repositories",
        (page) => repositoriesReply.parse(page).repositories,
      );
      return pages.flatMap((repo) =>
        repo.archived === true ? [] : [{ repo: repo.full_name, githubRepoId: repo.id }],
      );
    },
    async openPulls(repo) {
      const rows = pullsReply.parse(await github.list(`${repoPath(split(repo))}/pulls?state=open`));
      return rows.map((row): OpenPull => ({
        number: row.number,
        headSha: row.head.sha,
        baseSha: row.base.sha,
        baseRef: row.base.ref,
        author: row.user?.login ?? "ghost",
        authorIsBot: row.user === null ? false : isBot(row.user),
        draft: row.draft === true,
        labels: row.labels.map((label) => label.name),
        updatedAt: row.updated_at,
      }));
    },
    async pullOpen(repo, number) {
      try {
        const reply = await github.request("GET", `${repoPath(split(repo))}/pulls/${number}`);
        return pullReply.parse(reply).state === "open";
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return false;
        throw error;
      }
    },
    async statusLabels(repo, baseSha) {
      return statusLabels(await config(repo, baseSha));
    },
    async reviewSettings(repo, baseSha) {
      return (await config(repo, baseSha)).review;
    },
    async mergeBase(repo, baseSha, headSha) {
      try {
        return await mergeBaseOf(github, split(repo), baseSha, headSha);
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      }
    },
    async humanComments(repo, number, since) {
      const query = `since=${encodeURIComponent(since.toISOString())}`;
      const base = repoPath(split(repo));
      const [issue, review] = await Promise.all([
        github.list(`${base}/issues/${number}/comments?${query}`),
        github.list(`${base}/pulls/${number}/comments?${query}`),
      ]);
      const listed = [
        ...commentsReply.parse(issue).map((comment) => ({ ...comment, kind: "comment" as const })),
        ...commentsReply
          .parse(review)
          .map((comment) => ({ ...comment, kind: "review_comment" as const })),
      ];
      // `since` filters by last update; only comments made after it are new. A bot is whom the
      // gateway takes for one: it drops their webhooks. The conversation handler reads a comment
      // for a mention, and one that replies in a review thread for the reply judge.
      return listed
        .flatMap(({ id, kind, user, created_at: createdAt, body, in_reply_to_id: replyTo }) =>
          user !== null &&
          !isBotUser(user) &&
          Date.parse(createdAt) > since.getTime() &&
          (mayMention(body ?? "") || typeof replyTo === "number")
            ? [{ id, kind, author: user.login, createdAt } satisfies HumanComment]
            : [],
        )
        .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id);
    },
    async syncLabel(repo, number, target, labels) {
      const result = await syncStatusLabel(
        new GitHubLabelClient(github, { ...split(repo), pull: number }),
        { target, statusLabels: labels },
      );
      return result.ok ? { ok: true } : { ok: false, problem: result.problem ?? "not synced" };
    },
  };
}
