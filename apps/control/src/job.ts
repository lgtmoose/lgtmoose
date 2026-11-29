import { PULL_REQUEST_JOB_KINDS, REVIEW_REQUESTS } from "@lgtmoose/core";
import { z } from "zod";

/**
 * The part of a review job (`ReviewJob` from @lgtmoose/core, as the dispatcher passes it to the
 * state machine) that the control task reads. Validated again here: the execution input comes
 * from the queue.
 */
export const workflowJobSchema = z.object({
  installationId: z.number().int().positive(),
  /** "owner/name". */
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "use owner/name"),
  prNumber: z.number().int().positive(),
  /** The head the job was queued for. A run for an older head is superseded. */
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
    .optional(),
  /** When the job's event happened (see `ReviewJob.eventAt`): orders a PR's runs. */
  eventAt: z.iso.datetime().optional(),
  /** Set when a person asked for the review (`ReviewJob.requested`). */
  requested: z.enum(REVIEW_REQUESTS).optional(),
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
  /**
   * A label's request this job inherited from a run a push superseded (NIC-1204): if the job's
   * own trigger turns it away, it's that label's run, with the label run's gate.
   */
  carriedLabel: z
    .object({ label: z.string().min(1).max(100), actor: z.string().min(1).max(100) })
    .optional(),
});

export type WorkflowJob = z.infer<typeof workflowJobSchema>;

/**
 * A review someone asked for (NIC-1204): a person's `review` or `full review` (`command`), or a
 * label a person added (`label`; the dispatcher can't tell the review label from another, so the
 * label run's gate decides). A push that supersedes the job's run takes it on.
 */
export type ReviewRequest =
  | { origin: "command"; kind: "review" | "full_review"; actor: string }
  | { origin: "label"; label: string; actor: string };

export const reviewRequestSchema = z.discriminatedUnion("origin", [
  z.object({
    origin: z.literal("command"),
    kind: z.enum(["review", "full_review"]),
    actor: z.string().min(1).max(100),
  }),
  z.object({
    origin: z.literal("label"),
    label: z.string().min(1).max(100),
    actor: z.string().min(1).max(100),
  }),
]);

/** The review a job asks for, if it's a request: its own, or one it inherited. */
export function requestOf(job: WorkflowJob): ReviewRequest | undefined {
  if ((job.requested === "review" || job.requested === "full_review") && job.actor !== undefined) {
    return { origin: "command", kind: job.requested, actor: job.actor };
  }
  if (
    job.kind === "pr_labeled" &&
    job.botActor !== true &&
    job.label !== undefined &&
    job.actor !== undefined
  ) {
    return { origin: "label", label: job.label, actor: job.actor };
  }
  if (job.carriedLabel !== undefined) return { origin: "label", ...job.carriedLabel };
  return undefined;
}

/** How much a request asks for: a full review, then a review command, then a label. */
function strength(request: ReviewRequest): number {
  if (request.origin === "label") return 1;
  return request.kind === "full_review" ? 3 : 2;
}

/**
 * The strongest of `requests`: a full review, then a `review` command, then any label. Of two as
 * strong, the later in `requests` wins, so a caller lists them oldest first and the one it trusts
 * most last (the dispatcher puts a wait for CI's request last: its label passed the gate).
 */
export function strongest(
  requests: readonly (ReviewRequest | undefined)[],
): ReviewRequest | undefined {
  let best: ReviewRequest | undefined;
  for (const request of requests) {
    if (request !== undefined && (best === undefined || strength(request) >= strength(best))) {
      best = request;
    }
  }
  return best;
}

/** `job`, carrying `request` (NIC-1204): a command's kind and asker, or a label to fall back on. */
export function carrying<T extends WorkflowJob>(job: T, request: ReviewRequest): T {
  if (request.origin === "command") {
    const carried: T = { ...job, requested: request.kind, actor: request.actor };
    delete carried.carriedLabel;
    return carried;
  }
  return { ...job, carriedLabel: { label: request.label, actor: request.actor } };
}

export function parseJob(text: string | undefined): WorkflowJob {
  if (text === undefined || text.trim() === "") throw new Error("LGTMOOSE_JOB is not set.");
  return workflowJobSchema.parse(JSON.parse(text));
}

export function jobTarget(job: WorkflowJob): { owner: string; repo: string; number: number } {
  const [owner = "", repo = ""] = job.repo.split("/");
  return { owner, repo, number: job.prNumber };
}
