import { pullRequestDispatches, pullRequests } from "@lgtmoose/db";
import { and, eq, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "./database.js";
import type { PendingReview, ReviewRequest } from "./ports.js";

/**
 * A pull request's one pending request for a review (NIC-1204), on `pull_request_dispatches`. It
 * belongs to no run, so no run can lose it or hand it on wrong:
 *
 * - **Set:** by the dispatcher as it accepts `@lgtmoose review` or `full review`, or a label a
 *   person added (it can't read the repo's config, so any label: a label's request replaces only
 *   the same label's). Runs for replies or `explain` ask for none. A request replaces what's
 *   pending only if it's at least as strong (`replaces`).
 * - **Use:** a run that reviews (a push, open, ready, a finished check, a command) takes it on:
 *   it reviews at least the pending kind, with the pending origin's privileges. A label that
 *   isn't the review label is dropped there.
 * - **Clear:** a run that succeeds or is covered clears it if that run did as much
 *   (`clearCoveredReview`): it started after the request (or reviewed the head it was asked at)
 *   and its kind covers the request's. A close clears it too. A run of it that fails doesn't: it
 *   counts the failure at its head (`recordFailedReview`).
 * - **Backstop:** the reconciler queues one still pending after a while with nothing running for
 *   the pull request, as that request, so no race can lose it; after a failure at a head, once
 *   more, then it drops it.
 */

/** No pending request: every column of one, as one `set`. */
export const NO_PENDING_REVIEW = {
  pendingKind: null,
  pendingOrigin: null,
  pendingLabel: null,
  pendingActor: null,
  pendingRequestedAt: null,
  pendingHead: null,
  pendingFailures: 0,
  pendingFailedHead: null,
} as const;

/** The columns that make `request` the pending one. */
export function pendingColumns(request: PendingReview) {
  return {
    pendingKind: request.kind,
    pendingOrigin: request.origin,
    pendingLabel: request.origin === "label" ? request.label : null,
    pendingActor: request.actor ?? null,
    pendingRequestedAt: request.requestedAt,
    pendingHead: request.head ?? null,
  };
}

/** The pending request a row holds, or undefined for none or one this version can't read. */
export function pendingFrom(row: {
  kind: string | null;
  origin: string | null;
  label: string | null;
  actor: string | null;
  requestedAt: Date | null;
  head: string | null;
}): PendingReview | undefined {
  if (row.requestedAt === null) return undefined;
  const rest = {
    requestedAt: row.requestedAt,
    ...(row.actor === null ? {} : { actor: row.actor }),
    ...(row.head === null ? {} : { head: row.head }),
  };
  if (row.origin === "command" && (row.kind === "review" || row.kind === "full_review")) {
    return { origin: "command", kind: row.kind, ...rest };
  }
  if (row.origin === "label" && row.kind === "review" && row.label !== null) {
    return { origin: "label", kind: "review", label: row.label, ...rest };
  }
  return undefined;
}

/** How much a kind of request asks for: a full review is more than a plain one. */
export const strength = (kind: ReviewRequest["kind"]) => (kind === "full_review" ? 2 : 1);

/**
 * Whether `next` replaces what's pending: a command replaces a command at least as strong (never
 * a full review with a plain one), and a label's request only when stronger (a full review). A
 * label's request replaces only the same label's. Undefined `pending` is replaced.
 */
export function replaces(pending: ReviewRequest | undefined, next: ReviewRequest): boolean {
  if (pending === undefined) return true;
  if (next.origin === "label") {
    return pending.origin === "label" && pending.label.toLowerCase() === next.label.toLowerCase();
  }
  if (pending.origin === "command") return strength(next.kind) >= strength(pending.kind);
  return strength(next.kind) > strength(pending.kind);
}

const t = pullRequestDispatches;
const pendingStrength = sql`(case ${t.pendingKind} when 'full_review' then 2 else 1 end)`;

/** `replaces`, as a condition on the pull request's `pull_request_dispatches` row. */
export function replacesCondition(next: ReviewRequest): SQL {
  const wanted = strength(next.kind);
  const byOrigin =
    next.origin === "label"
      ? sql`(${t.pendingOrigin} = 'label' and lower(${t.pendingLabel}) = ${next.label.toLowerCase()})`
      : sql`((${t.pendingOrigin} = 'command' and ${pendingStrength} <= ${wanted}) or (${t.pendingOrigin} = 'label' and ${pendingStrength} < ${wanted}))`;
  return sql`(${t.pendingKind} is null or ${t.pendingOrigin} is null or ${byOrigin})`;
}

/**
 * Makes `request` the pull request's pending one if it replaces what's pending, in one guarded
 * statement. As strong as what's pending (the same origin, so), it keeps the later time of the
 * two; its origin and asker win. Nothing while the pull request is closed. Returns whether it was
 * written.
 */
export async function requestReview(
  db: Pick<Db, "insert">,
  repo: string,
  number: number,
  request: PendingReview,
  at: Date,
): Promise<boolean> {
  const values = pendingColumns(request);
  const sameStrength = sql`${t.pendingKind} is not null and ${pendingStrength} = ${strength(request.kind)}`;
  const written = await db
    .insert(t)
    // A row made here never moves the dispatcher's event watermark.
    .values({ repo: repo.toLowerCase(), number, lastEventAt: new Date(0), ...values })
    .onConflictDoUpdate({
      target: [t.repo, t.number],
      set: {
        ...values,
        pendingRequestedAt: sql`case when ${sameStrength} then greatest(${t.pendingRequestedAt}, excluded.pending_requested_at) else excluded.pending_requested_at end`,
        // The same request again keeps its failures; a stronger one starts over.
        pendingFailures: sql`case when ${sameStrength} then ${t.pendingFailures} else 0 end`,
        pendingFailedHead: sql`case when ${sameStrength} then ${t.pendingFailedHead} else null end`,
        updatedAt: at,
      },
      setWhere: sql`${t.closedAt} is null and ${replacesCondition(request)}`,
    })
    .returning({ number: t.number });
  return written.length > 0;
}

/** The pull request's row, by its repository and number. */
const thePull = (repo: string, number: number) =>
  and(eq(t.repo, repo.toLowerCase()), eq(t.number, number));

/** Drops what's pending, if it was asked for at or before `upTo` (and is of `kind`, if given). */
export async function dropPendingReview(
  db: Pick<Db, "update">,
  repo: string,
  number: number,
  upTo: Date,
  at: Date,
  kind?: ReviewRequest["kind"],
): Promise<void> {
  await db
    .update(t)
    .set({ ...NO_PENDING_REVIEW, updatedAt: at })
    .where(
      and(
        thePull(repo, number),
        lte(t.pendingRequestedAt, upTo),
        ...(kind === undefined ? [] : [eq(t.pendingKind, kind)]),
      ),
    );
}

/** The kinds of request a run of `kind` does: a first or full review does both, any other one. */
function covered(kind: string | null): ReviewRequest["kind"][] {
  if (kind === "first" || kind === "full") return ["review", "full_review"];
  if (kind === "incremental") return ["review"];
  return [];
}

/** A finished run, as `clearCoveredReview` and `recordFailedReview` read it. */
interface FinishedRun {
  pullRequestId: string;
  kind: string | null;
  headSha: string;
  eventAt: Date | null;
  createdAt: Date;
}

/**
 * The pending request `run` was a run of: on its pull request, of a kind it covers, and asked for
 * before it started (its event's time, else when it was made) or at the very head it reviewed.
 * Undefined for a run that covers nothing.
 */
function ranFor(run: FinishedRun): SQL | undefined {
  const kinds = covered(run.kind);
  if (kinds.length === 0) return undefined;
  return and(
    sql`(${t.repo}, ${t.number}) = (select lower(${pullRequests.repo}), ${pullRequests.number} from ${pullRequests} where ${pullRequests.id} = ${run.pullRequestId})`,
    inArray(t.pendingKind, kinds),
    or(lte(t.pendingRequestedAt, run.eventAt ?? run.createdAt), eq(t.pendingHead, run.headSha)),
  );
}

/**
 * A run succeeded or was covered (the caller's own status update changed its row): clears what's
 * pending if the run did as much (`ranFor`). One conditional statement.
 */
export async function clearCoveredReview(
  tx: Pick<Db, "update">,
  run: FinishedRun,
  at: Date,
): Promise<void> {
  const condition = ranFor(run);
  if (condition === undefined) return;
  await tx
    .update(t)
    .set({ ...NO_PENDING_REVIEW, updatedAt: at })
    .where(condition);
}

/**
 * A run of the pending request failed (the caller's own status update changed its row): it stays
 * pending, with the failure counted at the run's head, so the reconciler queues it again at most
 * once there.
 */
export async function recordFailedReview(
  tx: Pick<Db, "update">,
  run: FinishedRun,
  at: Date,
): Promise<void> {
  const condition = ranFor(run);
  if (condition === undefined) return;
  await tx
    .update(t)
    .set({
      pendingFailures: sql`case when ${t.pendingFailedHead} = ${run.headSha} then ${t.pendingFailures} + 1 else 1 end`,
      pendingFailedHead: run.headSha,
      updatedAt: at,
    })
    .where(condition);
}

/** The pull request's pending request, unless it's closed or paused (its pushes start nothing). */
export async function readPendingReview(
  db: Pick<Db, "select">,
  repo: string,
  number: number,
): Promise<PendingReview | undefined> {
  const [row] = await db
    .select({
      kind: t.pendingKind,
      origin: t.pendingOrigin,
      label: t.pendingLabel,
      actor: t.pendingActor,
      requestedAt: t.pendingRequestedAt,
      head: t.pendingHead,
    })
    .from(t)
    .where(and(thePull(repo, number), isNull(t.closedAt), isNull(t.pausedAt)));
  return row === undefined ? undefined : pendingFrom(row);
}
