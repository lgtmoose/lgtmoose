import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  withTenant,
} from "@lgtmoose/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { TurnedAwayReason } from "@lgtmoose/core";
import type { Db } from "./database.js";
import { ownedRepos } from "./dashboard-contributors.js";
import { json, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession } from "./dashboard-store.js";

/**
 * "Waiting on credentials" (the access gate), on the Contributors page, for org owners: the open
 * pull requests in their orgs' repositories whose newest run was turned away because the author
 * hasn't stored a personal credential (`credentials_required`), who opened each, and since when.
 * It's what to watch while rolling out `access.whenMissing: "block"`: see docs/access.md.
 */

/**
 * Runs that leave a PR as the run before them left it, so they never say whether it waits on
 * credentials: one superseded by a newer run, one whose event isn't a trigger at all
 * (`not_a_trigger`, a label that isn't the review label), one its trigger turned away
 * (`trigger`: under `label_once`, `on_push: manual` or `auto_pause_after`, the author's push
 * after adding a credential is one, as the turned-away run used up the label or request), and
 * one for replies or `explain` the access gate turned away (`conversation_credentials`), which
 * reviews no new code, and a review command on a head that was reviewed, turned away with the
 * comment only (`credentials_reviewed_head`), a claims-only recheck with nothing to check
 * (`nothing_to_recheck`), or the approval gate's full review of a head that has one
 * (`full_review_done`). The reconciler queues a PR still waiting again as
 * the run turned away for credentials was, on its head now.
 */
const DECIDE_NOTHING: readonly TurnedAwayReason[] = [
  "not_a_trigger",
  "trigger",
  "conversation_credentials",
  "credentials_reviewed_head",
  "nothing_to_recheck",
  "full_review_done",
];

/**
 * The runs that say whether a PR waits on credentials: all but those that decide nothing
 * (`DECIDE_NOTHING`, and superseded runs). Also what the reconciler reads (`waitingOnCredentials`).
 */
export const decidesCredentialsWait = sql`(${reviewRuns.status} <> 'superseded' and (${reviewRuns.turnedAway} is null or ${reviewRuns.turnedAway} not in (${sql.join(
  DECIDE_NOTHING.map((reason) => sql`${reason}`),
  sql`, `,
)})))`;

/**
 * Whether a PR's newest run that decides its wait (`decidesCredentialsWait`) leaves its review
 * waiting on the author's credentials: turned away for them (`credentials_required`), and not yet
 * queued again by the reconciler (`credentials_requeued_at`), which does that once per run. The
 * reconciler (`waitingOnCredentials`) and this list both go by it.
 */
export function reviewWaitsOnCredentials(run: {
  status: string;
  turnedAway: string | null;
  requeuedAt: Date | null;
}): boolean {
  return (
    run.status === "turned_away" &&
    run.turnedAway === "credentials_required" &&
    run.requeuedAt === null
  );
}

/**
 * A PR's newest run first: by its event time (else when its row was made), and among runs that
 * share an event time (a review queued again, or a sample review), the one recorded last. The
 * reconciler's credentials queries and this list both order by it.
 */
export const newestRunFirst = [
  desc(sql`coalesce(${reviewRuns.eventAt}, ${reviewRuns.createdAt})`),
  desc(reviewRuns.createdAt),
  desc(reviewRuns.id),
];

/** The most pull requests the list shows, longest waiting first. */
export const WAITING_LIMIT = 200;

/** A pull request turned away for its author's credentials. */
export interface WaitingPull {
  /** owner/name */
  repo: string;
  number: number;
  author: string;
  /** The author's numeric GitHub user ID, when recorded. */
  authorId: number | undefined;
  /** When its first run in a row was turned away for credentials. */
  since: Date;
}

export interface WaitingStore {
  /**
   * Open pull requests in `repos` (lowercased owner/name) whose newest run was turned away for
   * credentials, longest waiting first, at most `limit`.
   */
  waitingOnCredentials(repos: readonly string[], limit: number): Promise<WaitingPull[]>;
}

/** The store on the database: each PR's newest run, and when its wait began. */
export function drizzleWaitingStore(db: Db, tenantId: string = DEFAULT_TENANT_ID): WaitingStore {
  assertTenantId(tenantId);
  return {
    async waitingOnCredentials(repos, limit) {
      if (repos.length === 0) return [];
      return withTenant(db, tenantId, async (tx) => {
        const newest = await tx
          .selectDistinctOn([reviewRuns.pullRequestId], {
            pullRequestId: reviewRuns.pullRequestId,
            repo: pullRequests.repo,
            number: pullRequests.number,
            author: pullRequests.author,
            authorId: pullRequests.authorId,
            status: reviewRuns.status,
            turnedAway: reviewRuns.turnedAway,
            requeuedAt: reviewRuns.credentialsRequeuedAt,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          // Closed PRs aren't waiting on anything.
          .leftJoin(
            pullRequestDispatches,
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              eq(pullRequestDispatches.repo, sql`lower(${pullRequests.repo})`),
              eq(pullRequestDispatches.number, pullRequests.number),
            ),
          )
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              inArray(sql`lower(${pullRequests.repo})`, [...repos]),
              isNull(pullRequestDispatches.closedAt),
              // Drafts, skip-labelled PRs and closed ones the reconciler no longer saw open, which
              // it doesn't review either (`recordOutOfReview`).
              eq(pullRequests.outOfReview, false),
              decidesCredentialsWait,
            ),
          )
          .orderBy(reviewRuns.pullRequestId, ...newestRunFirst);
        const waiting = newest.filter(reviewWaitsOnCredentials);
        if (waiting.length === 0) return [];
        // Since the first of the PR's turned-away runs after its last run that wasn't one.
        const runs = await tx
          .select({
            pullRequestId: reviewRuns.pullRequestId,
            status: reviewRuns.status,
            turnedAway: reviewRuns.turnedAway,
            eventAt: reviewRuns.eventAt,
            createdAt: reviewRuns.createdAt,
          })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              inArray(
                reviewRuns.pullRequestId,
                waiting.map((row) => row.pullRequestId),
              ),
              decidesCredentialsWait,
            ),
          )
          .orderBy(reviewRuns.pullRequestId, ...newestRunFirst);
        const since = new Map<string, Date>();
        const done = new Set<string>();
        for (const run of runs) {
          if (done.has(run.pullRequestId)) continue;
          if (run.status !== "turned_away" || run.turnedAway !== "credentials_required") {
            done.add(run.pullRequestId);
            continue;
          }
          // The run's own time, as the runs are ordered (`newestRunFirst`).
          since.set(run.pullRequestId, run.eventAt ?? run.createdAt);
        }
        return waiting
          .map((row) => ({
            repo: row.repo,
            number: row.number,
            author: row.author,
            authorId: row.authorId ?? undefined,
            since: since.get(row.pullRequestId) ?? new Date(0),
          }))
          .sort((a, b) => a.since.getTime() - b.since.getTime())
          .slice(0, limit);
      });
    },
  };
}

/**
 * `GET /api/contributors/waiting`: owners of an allowed org see their orgs' repositories' PRs
 * waiting on credentials. Anyone else gets an empty list (`scope: "self"`): another person's
 * PRs are no business of theirs, and their own say so on GitHub.
 */
export async function listWaiting(
  deps: { waiting?: WaitingStore | undefined },
  session: DashboardSession,
): Promise<DashboardResponse> {
  const repos = ownedRepos(session).map((repo) => repo.toLowerCase());
  if (session.ownerOrgs.length === 0 || deps.waiting === undefined) {
    return json(200, {
      scope: session.ownerOrgs.length === 0 ? "self" : "owner",
      available: deps.waiting !== undefined,
      pulls: [],
    });
  }
  const pulls = await deps.waiting.waitingOnCredentials(repos, WAITING_LIMIT);
  return json(200, {
    scope: "owner",
    available: true,
    pulls: pulls.map((pull) => ({
      repo: pull.repo,
      number: pull.number,
      author: pull.author,
      ...(pull.authorId === undefined ? {} : { authorId: pull.authorId }),
      since: pull.since.toISOString(),
    })),
  });
}
