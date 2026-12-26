import { PULL_REQUEST_JOB_KINDS, REVIEW_REQUESTS } from "@lgtmoose/core";
import { isTenantKeyId } from "@lgtmoose/pipeline";
import { z } from "zod";

/**
 * The part of a review job (`ReviewJob` from @lgtmoose/core, as the dispatcher passes it to the
 * state machine) that the control task reads. Validated again here: the execution input comes
 * from the queue.
 */
export const workflowJobSchema = z.object({
  installationId: z.number().int().positive(),
  tenantId: z.string().refine(isTenantKeyId, "not a tenant ID").optional(),
  /** "owner/name". */
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "use owner/name"),
  /** GitHub's ID of the repository, which a rename keeps (`ReviewJob.githubRepoId`). */
  githubRepoId: z.number().int().positive().optional(),
  prNumber: z.number().int().positive(),
  /** The head the job was queued for. A run for an older head is superseded. */
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
    .optional(),
  /** When the job's event happened (see `ReviewJob.eventAt`): orders a PR's runs. */
  eventAt: z.iso.datetime().optional(),
  /** When the job's delivery came in (see `ReviewJob.receivedAt`). */
  receivedAt: z.iso.datetime().optional(),
  /** Set when a person asked for the review (`ReviewJob.requested`). */
  requested: z.enum(REVIEW_REQUESTS).optional(),
  /** Only the files an incomplete review of this head missed (`ReviewJob.restOnly`). */
  restOnly: z.literal(true).optional(),
  /** Only the claimed findings are rechecked, on a reviewed head (`ReviewJob.claimsOnly`). */
  claimsOnly: z.literal(true).optional(),
  /** A verify run settled for this reviewed head: decide again (`ReviewJob.verifySettled`). */
  verifySettled: z.literal(true).optional(),
  /** An `override` has this reviewed head's decision made again (`ReviewJob.overrideDecision`). */
  overrideDecision: z.literal(true).optional(),
  /**
   * What the job is (`ReviewJob.kind`), who caused it and, for a label, which one: whether it
   * starts a review is decided against the repo's `review` config (`reviewGate`). Left out by
   * jobs queued before NIC-1077, which are reviewed as before. For a requested review,
   * `actor` is who asked: their access is read from GitHub, never taken from the job.
   */
  kind: z.enum(PULL_REQUEST_JOB_KINDS).optional(),
  actor: z.string().min(1).max(100).optional(),
  label: z.string().min(1).max(100).optional(),
  botActor: z.literal(true).optional(),
  /** A full review the approval gate waits for, queued by the reconciler (`ReviewJob.fullForApproval`). */
  fullForApproval: z.literal(true).optional(),
  /** The PR's base changed (`ReviewJob.baseChanged`): its diff may have, at a reviewed head too. */
  baseChanged: z.literal(true).optional(),
  /** Re-queued once the author stored a credential (`ReviewJob.credentialsAdded`). */
  credentialsAdded: z.literal(true).optional(),
  /** A credentials wait whose review label came off (`ReviewJob.labelGone`). */
  labelGone: z.literal(true).optional(),
  /**
   * A `labelGone` job started on a paused PR (`ReviewJob.pausedPr`). The prepare step also sets it
   * on a job whose diff changed with the base there (NIC-2373).
   */
  pausedPr: z.literal(true).optional(),
  /**
   * Labels people added that this job inherited from runs a push superseded (NIC-1204), newest
   * first: if the job's own trigger turns it away, it's the first of them whose label run's gate
   * lets it through.
   */
  carriedLabels: z
    .array(z.object({ label: z.string().min(1).max(100), actor: z.string().min(1).max(100) }))
    .max(5)
    .optional(),
  /**
   * The job took over a run for replies or `explain` (NIC-1204): if its review waits for CI or
   * its trigger turns it away, it judges the replies and answers the explains instead, as that
   * run would have.
   */
  answersConversation: z.literal(true).optional(),
  /**
   * The job runs beside another run on its head (NIC-1209): it only judges replies and answers
   * explains, never reviews code, waits for CI or posts a check run. That run reviews the head as
   * its trigger says, and each answers only what it claims (NIC-1210).
   */
  conversationOnly: z.literal(true).optional(),
});

export type WorkflowJob = z.infer<typeof workflowJobSchema>;

/**
 * The reviews someone asked for that a job is, or carries from runs a push superseded (NIC-1204):
 * at most one command (`review` or `full review`, with who asked) and the labels people added
 * (at most `MAX_LABELS`, newest first; the dispatcher can't tell the review label from another,
 * so a label run's gate decides which, if any, starts a review).
 */
export interface Carried {
  command?: { kind: "review" | "full_review"; actor: string };
  labels: { label: string; actor: string }[];
  /** A run for replies or `explain`'s duty: whatever takes it over answers them if it can't review. */
  conversation?: true;
  /**
   * The job only answers, beside other runs on its head (`WorkflowJob.conversationOnly`,
   * NIC-1209): it never reads the head's checks. Kept only as an execution's own request:
   * `combine` drops it, so whatever takes it over carries the duty alone.
   */
  answersOnly?: true;
  /**
   * A full review the approval gate waits for (`WorkflowJob.fullForApproval`, NIC-1659) that
   * waits for CI (NIC-1684). Kept only by the wait at its head, so the run that reads the checks
   * once they pass is that full review: `added` keeps it, `combine` drops it, and `carriedOf`
   * never makes it, so neither a push nor a duplicate carries it on.
   */
  fullForApproval?: true;
  /** A base change (`WorkflowJob.baseChanged`, NIC-2363) that waits for CI: kept the same way. */
  baseChanged?: true;
}

/** Labels carried at most: a few people adding labels in a burst. */
export const MAX_LABELS = 5;

const labelRequest = z.object({
  label: z.string().min(1).max(100),
  actor: z.string().min(1).max(100),
});

export const carriedSchema = z.object({
  command: z
    .object({ kind: z.enum(["review", "full_review"]), actor: z.string().min(1).max(100) })
    .optional(),
  labels: z.array(labelRequest).max(MAX_LABELS).default([]),
  conversation: z.literal(true).optional(),
  answersOnly: z.literal(true).optional(),
  fullForApproval: z.literal(true).optional(),
  baseChanged: z.literal(true).optional(),
});

export const NOTHING_CARRIED: Carried = { labels: [] };

/** Whether `carried` asks for anything. */
export function asksFor(carried: Carried | undefined): carried is Carried {
  return (
    carried !== undefined &&
    (carried.command !== undefined ||
      carried.labels.length > 0 ||
      carried.conversation === true ||
      carried.fullForApproval === true ||
      carried.baseChanged === true)
  );
}

/**
 * Whether a wait for CI holds a review that runs once CI passes even on a head that was reviewed: a
 * full one (NIC-1684), asked for or the one the approval gate waits for, or a base change's
 * (NIC-2363).
 */
export function waitsOnReviewedHead(carried: Carried | undefined): boolean {
  return (
    carried?.command?.kind === "full_review" ||
    carried?.fullForApproval === true ||
    carried?.baseChanged === true
  );
}

/** `carried` without a run for replies' duty: what a wait for CI keeps for the run after it. */
export function withoutConversation(carried: Carried): Carried {
  const rest: Carried = { ...carried };
  delete rest.conversation;
  return rest;
}

/** `carried` without its command: what a job that doesn't take the command on still does. */
export function withoutCommand(carried: Carried): Carried {
  const rest: Carried = { ...carried };
  delete rest.command;
  return rest;
}

/** What a job asks for: its own command or label, and the labels it carries. */
export function carriedOf(job: WorkflowJob): Carried {
  // A verify run's decision (NIC-1396) or an override's (NIC-2196) isn't a command: a push that
  // stops it doesn't carry it.
  const command =
    (job.requested === "review" || job.requested === "full_review") &&
    job.actor !== undefined &&
    job.verifySettled !== true &&
    job.overrideDecision !== true
      ? { kind: job.requested, actor: job.actor }
      : undefined;
  const own =
    job.kind === "pr_labeled" &&
    job.botActor !== true &&
    job.label !== undefined &&
    job.actor !== undefined
      ? [{ label: job.label, actor: job.actor }]
      : [];
  const asked = merged({ labels: job.carriedLabels ?? [] }, { labels: own }, command);
  const conversation =
    job.requested === "replies" || job.requested === "explain" || job.answersConversation === true;
  if (!conversation) return asked;
  return job.conversationOnly === true
    ? { ...asked, conversation: true, answersOnly: true }
    : { ...asked, conversation: true };
}

/**
 * The request an execution of `job` is recorded with, if any: also that it's a base change's
 * (NIC-2363), for the failure path. A job that takes on requests drops that (`combine`).
 */
export function recordedRequest(job: WorkflowJob): { request?: Carried } {
  const own = carriedOf(job);
  const request: Carried = job.baseChanged === true ? { ...own, baseChanged: true } : own;
  return asksFor(request) ? { request } : {};
}

const strength = (kind: "review" | "full_review") => (kind === "full_review" ? 2 : 1);

function merged(older: Carried, newer: Carried, command: Carried["command"]): Carried {
  const seen = new Set<string>();
  const labels = [...newer.labels, ...older.labels].filter((request) => {
    const key = request.label.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    ...(command === undefined ? {} : { command }),
    labels: labels.slice(0, MAX_LABELS),
  };
}

/** A request, and where it came from, as `combine` takes it. */
export interface Sourced {
  carried: Carried;
  /** Where it came from, for the log of labels the cap drops: "own", "wait", "merged"… */
  source: string;
}

/** What `combine` came to, and the labels the cap left out (with where each came from). */
export interface Combined {
  carried: Carried;
  dropped: { label: string; source: string }[];
}

/**
 * `stored` with `next` added (NIC-1204), the rule a wait for CI and an execution's duplicates
 * keep: the stronger command, `stored`'s on a tie; `stored`'s labels, then `next`'s, one per
 * label, at most `MAX_LABELS`.
 */
export function added(stored: Carried, next: Carried): Combined {
  const { carried, dropped } = combine([
    { carried: stored, source: "stored" },
    { carried: next, source: "added" },
  ]);
  // Both are at one head, so a full review the approval gate waits for there stays (NIC-1684),
  // and so does a base change (NIC-2363).
  const full = stored.fullForApproval === true || next.fullForApproval === true;
  const based = stored.baseChanged === true || next.baseChanged === true;
  return {
    carried: {
      ...carried,
      ...(full ? { fullForApproval: true as const } : {}),
      ...(based ? { baseChanged: true as const } : {}),
    },
    dropped,
  };
}

/**
 * What several requests come to (NIC-1204), from `parts` in order of priority. The command is the
 * strongest of them all (a full review, then a `review`); of two as strong, the earlier part's
 * wins. The labels are taken in part order, one per label (any case), the first `MAX_LABELS`
 * kept; the rest are `dropped`. So a caller lists first what must not be pushed out (the runs'
 * own requests, newest first), then the rest. A `fullForApproval` or `baseChanged` is dropped:
 * it's for its own head only (`added` keeps it).
 */
export function combine(parts: readonly Sourced[]): Combined {
  let command: Carried["command"];
  for (const { carried } of parts) {
    const next = carried.command;
    if (
      next !== undefined &&
      (command === undefined || strength(next.kind) > strength(command.kind))
    ) {
      command = next;
    }
  }
  const seen = new Set<string>();
  const labels: Carried["labels"] = [];
  const dropped: Combined["dropped"] = [];
  for (const { carried, source } of parts) {
    for (const request of carried.labels) {
      const key = request.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (labels.length < MAX_LABELS) labels.push(request);
      else dropped.push({ label: request.label, source });
    }
  }
  const conversation = parts.some(({ carried }) => carried.conversation === true);
  return {
    carried: {
      ...(command === undefined ? {} : { command }),
      labels,
      ...(conversation ? { conversation: true as const } : {}),
    },
    dropped,
  };
}

/**
 * `job`, carrying `carried` (NIC-1204): a command's kind and asker, and the labels to fall back on
 * if the job's own trigger turns it away.
 */
export function carrying<T extends WorkflowJob>(job: T, carried: Carried): T {
  const next: T = { ...job };
  if (carried.command !== undefined) {
    next.requested = carried.command.kind;
    next.actor = carried.command.actor;
    // An override's decision that takes on a command is that command (NIC-2196).
    delete next.overrideDecision;
    // Nor does a carried command say which files it's for (NIC-2568): it may be a `full review`.
    delete next.restOnly;
  }
  if (carried.labels.length > 0) next.carriedLabels = carried.labels;
  else delete next.carriedLabels;
  if (carried.conversation === true) next.answersConversation = true;
  if (carried.fullForApproval === true) next.fullForApproval = true;
  if (carried.baseChanged === true) next.baseChanged = true;
  return next;
}

/**
 * The event time of a job no webhook sent: older than any of the PR's events. The dispatcher takes
 * a review asked for then as a late command: it runs on the PR's newest recorded head and never
 * stops the review of a newer one. A full review may take the place of a push's run still waiting
 * on that head. For a verify run's decision (NIC-1396) and onboarding's sample review (NIC-2150).
 */
export const BEFORE_ANY_EVENT = new Date(0).toISOString();

export function parseJob(text: string | undefined): WorkflowJob {
  if (text === undefined || text.trim() === "") throw new Error("LGTMOOSE_JOB is not set.");
  return workflowJobSchema.parse(JSON.parse(text));
}
/** `repo`, or the name it's stored under now if that's another, not only another spelling. */
export function underName(repo: string, stored: string | undefined): string {
  return stored === undefined || stored.toLowerCase() === repo.toLowerCase() ? repo : stored;
}
export function jobTarget(job: WorkflowJob): { owner: string; repo: string; number: number } {
  const [owner = "", repo = ""] = job.repo.split("/");
  return { owner, repo, number: job.prNumber };
}
