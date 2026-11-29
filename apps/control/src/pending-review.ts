import { pullRequestDispatches, pullRequests } from "@lgtmoose/db";
import { and, eq, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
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
 * - **Clear:** a run that succeeds or is covered clears the request it took on (recorded on the
 *   run as its prepare step took it), if its kind covers it (`clearCoveredReview`). A run that
 *   took none on, such as one for replies or `explain`, clears nothing. A close clears it too. A run of it that fails doesn't: it
 *   counts the failure at its head against the request it took on (`recordFailedReview`).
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
 * Whether `next` replaces what's pending: a command replaces a request at least as strong (never
 * a full review with a plain one); at the same kind a command is more than a label. A label's
 * request replaces only the same label's. Undefined `pending` is replaced.
 */
export function replaces(pending: ReviewRequest | undefined, next: ReviewRequest): boolean {
  if (pending === undefined) return true;
  if (next.origin === "label") {
    return pending.origin === "label" && pending.label.toLowerCase() === next.label.toLowerCase();
  }
  if (pending.origin === "command") return strength(next.kind) >= strength(pending.kind);
  // A command is more than a label at the same kind.
  return strength(next.kind) >= strength(pending.kind);
}

const t = pullRequestDispatches;
const pendingStrength = sql`(case ${t.pendingKind} when 'full_review' then 2 else 1 end)`;

/** `replaces`, as a condition on the pull request's `pull_request_dispatches` row. */
export function replacesCondition(next: ReviewRequest): SQL {
  const wanted = strength(next.kind);
  const byOrigin =
    next.origin === "label"
      ? sql`(${t.pendingOrigin} = 'label' and lower(${t.pendingLabel}) = ${next.label.toLowerCase()})`
      : sql`((${t.pendingOrigin} = 'command' and ${pendingStrength} <= ${wanted}) or (${t.pendingOrigin} = 'label' and ${pendingStrength} <= ${wanted}))`;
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
  // The same request again: as strong, from the same origin.
  const sameStrength = sql`${t.pendingKind} is not null and ${pendingStrength} = ${strength(request.kind)} and ${t.pendingOrigin} = ${request.origin}`;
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

/** Drops what's pending, if it's still the request asked for at `requestedAt`. */
export async function dropPendingReview(
  db: Pick<Db, "update">,
  repo: string,
  number: number,
  requestedAt: Date,
  at: Date,
): Promise<void> {
  await db
    .update(t)
    .set({ ...NO_PENDING_REVIEW, updatedAt: at })
    .where(and(thePull(repo, number), eq(t.pendingRequestedAt, requestedAt)));
}

/** Drops what's pending, if it was asked for at or before `upTo` and is of `kind`. */
export async function dropPendingUpTo(
  db: Pick<Db, "update">,
  repo: string,
  number: number,
  upTo: Date,
  kind: ReviewRequest["kind"],
  at: Date,
): Promise<void> {
  await db
    .update(t)
    .set({ ...NO_PENDING_REVIEW, updatedAt: at })
    .where(and(thePull(repo, number), lte(t.pendingRequestedAt, upTo), eq(t.pendingKind, kind)));
}

/** Counts a failure at `head` against the pending request, if it's still the one asked at `requestedAt`. */
function countFailure(head: string, at: Date) {
  return {
    pendingFailures: sql`case when ${t.pendingFailedHead} = ${head} then ${t.pendingFailures} + 1 else 1 end`,
    pendingFailedHead: head,
    updatedAt: at,
  };
}

/**
 * A run failed (the caller's own status update changed its row): the request it took on stays
 * pending, with the failure counted at the run's head, whatever kind the run ended up, so the
 * reconciler queues it again at most once there.
 */
export async function recordFailedReview(
  tx: Pick<Db, "update">,
  run: { pullRequestId: string; headSha: string; carriedRequestedAt: Date | null },
  at: Date,
): Promise<void> {
  if (run.carriedRequestedAt === null) return;
  await tx
    .update(t)
    .set(countFailure(run.headSha, at))
    .where(
      and(
        sql`(${t.repo}, ${t.number}) = (select lower(${pullRequests.repo}), ${pullRequests.number} from ${pullRequests} where ${pullRequests.id} = ${run.pullRequestId})`,
        eq(t.pendingRequestedAt, run.carriedRequestedAt),
      ),
    );
}

/** An execution of the pending request failed before it had a run (the reconciler saw it). */
export async function recordPendingFailure(
  db: Pick<Db, "update">,
  repo: string,
  number: number,
  requestedAt: Date,
  head: string,
  at: Date,
): Promise<void> {
  await db
    .update(t)
    .set(countFailure(head, at))
    .where(and(thePull(repo, number), eq(t.pendingRequestedAt, requestedAt)));
}

/** The kinds of request a run of `kind` does: a first or full review does both, any other one. */
function covered(kind: string | null): ReviewRequest["kind"][] {
  if (kind === "first" || kind === "full") return ["review", "full_review"];
  if (kind === "incremental") return ["review"];
  return [];
}

/** A finished run, as `clearCoveredReview` reads it. */
interface FinishedRun {
  pullRequestId: string;
  kind: string | null;
  /** The pending request it took on, by when it was asked for; null for none. */
  carriedRequestedAt: Date | null;
}

/**
 * The pending request `run` took on, if it's still the one pending and the run's kind covers it.
 * Undefined for a run that took none on (a run for replies or `explain` never does) or covers
 * nothing.
 */
function ranFor(run: FinishedRun): SQL | undefined {
  const kinds = covered(run.kind);
  if (kinds.length === 0 || run.carriedRequestedAt === null) return undefined;
  return and(
    sql`(${t.repo}, ${t.number}) = (select lower(${pullRequests.repo}), ${pullRequests.number} from ${pullRequests} where ${pullRequests.id} = ${run.pullRequestId})`,
    inArray(t.pendingKind, kinds),
    eq(t.pendingRequestedAt, run.carriedRequestedAt),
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
