import {
  FINDING_LIMITS,
  bootstrapOutputSchema,
  explanationSchema,
  findingSchema,
  judgementSchema,
  namedChecksOutputSchema,
  ticketCoverageSchema,
  verifierOutputSchema,
  verifyPlanSchema,
  walkthroughSchema,
} from "@lgtmoose/core";
import {
  DEFAULT_COOLDOWN_MS,
  MAX_PLAN_LIMIT_COOLDOWN_MS,
  PLAN_RESET_MARGIN_MS,
  VERIFY_APP_NAME,
  VERIFY_APPS_LIMITS,
  VERIFY_ENVIRONMENT_LIMITS,
  type Harness,
} from "@lgtmoose/config";
import {
  EFFORT_LEVELS,
  MODEL_TIERS,
  classifyClaudeFailure,
  classifyGrokBuildFailure,
  transcriptKey,
} from "@lgtmoose/harness";
import { VERIFY_LOGIN_NAME, plannedScenariosSchema } from "@lgtmoose/verify-scenarios";
import { z } from "zod";
import { tenantKeyPrefix } from "./tenant-keys.js";

/**
 * What the review workflow's tasks hand each other (NIC-811). The control task's prepare step
 * writes a run's objects under `runs/<run id>/`; a presign Lambda gives each sandbox task
 * presigned URLs for its own batch, because the sandbox role has no S3 access; the post step
 * reads the outputs back.
 *
 * - `runs/<id>/prepared.json`: the run manifest (the `PreparedReview` and its installation), for
 *   the post step
 * - `runs/<id>/checkout.tar.gz`: the PR's checkout (with .git), for the model to read
 * - `runs/<id>/batches/<n>/input.json`: a `BatchInput`
 * - `runs/<id>/batches/<n>/urls.json`: the batch's presigned URLs (`BatchUrls`)
 * - `runs/<id>/batches/<n>/output.json`: a `BatchOutput`, written by the sandbox
 * - `runs/<id>/batches/<n>/transcripts/...`: the batch's run transcripts
 * - `runs/<id>/batches/<n>/credential.json`: a ChatGPT sign-in's refreshed `auth.json`, briefly
 * - `runs/<id>/batches/<n>/attempts/<position>.json`: which credential an attempt used
 *   (`BatchAttempt`)
 * - `runs/<id>/batches/<n>/waited-on-author.json`: the batch ended on its author's credentials,
 *   every one limited or unusable, without a review (`recordWaitedOnAuthor`)
 * - `runs/<id>/batches/<n>/attempts/never-started.json`: the batch never started, in a run that
 *   stopped on an organization's own paused key
 */
export const RUN_PREFIX = "runs/";

/** The most attempts one batch can record: the author's token, then up to 64 providers. */
export const MAX_ATTEMPT_POSITION = 64;

/** A run ID is the review run's UUID; nothing else may be used in a key. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function assertRunId(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error(`Not a run ID: ${JSON.stringify(runId)}`);
  return runId;
}

function assertIndex(index: number): number {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  return index;
}

/** The S3 keys of one run's objects (namespaced under `tenants/<id>/` for non-default tenants). */
export function runKeys(runId: string, tenantId?: string) {
  const root = `${tenantKeyPrefix(tenantId)}${RUN_PREFIX}${assertRunId(runId)}/`;
  const batch = (index: number) => `${root}batches/${assertIndex(index)}/`;
  return {
    prepared: `${root}prepared.json`,
    /** What the post step has posted so far, for a retry to carry on from. */
    posted: `${root}posted.json`,
    /** Written once, before the run's review is posted: the attempt that writes it posts. */
    reviewClaim: `${root}review-claim.json`,
    checkout: `${root}checkout.tar.gz`,
    /**
     * Other reviewers' findings on files the run reviewed that none of ours was near (paths,
     * lines, severities and sources, no comment text): what the bot missed, for the evals.
     */
    misses: `${root}misses.json`,
    /**
     * What the post step decided about the run's judged replies, written once before any of it
     * is acted on, so a retried attempt writes the same replies rather than deciding again.
     */
    replies: `${root}replies.json`,
    /**
     * What the post step decided about the run's recheck (NIC-1120): the findings it closed as
     * fixed, written once so a retried attempt writes the same thread replies.
     */
    rechecks: `${root}rechecks.json`,
    /**
     * How many times the post step has started for the run: its attempt number, counted by the
     * attempts themselves (the workflow's retry count also counts tasks that never started).
     */
    postAttempts: `${root}post-attempts.json`,
    /**
     * Where the run's in-progress check run is (NIC-1755): the PR, the head and the conclusion
     * to close it with. Written before the run starts it, so every step that ends the run, the
     * failure path included, can complete it.
     */
    checkRun: `${root}check-run.json`,
    /**
     * Written once the run found the PR's diff the same as at its head's earlier result
     * (NIC-2363): a check run that this run ends without a decision may show that result again.
     * Holds that head (NIC-2471).
     */
    sameDiff: `${root}same-diff.json`,
    batchInput: (index: number) => `${batch(index)}input.json`,
    batchUrls: (index: number) => `${batch(index)}urls.json`,
    batchOutput: (index: number) => `${batch(index)}output.json`,
    /**
     * A ChatGPT sign-in's refreshed `auth.json`, written by the sandbox when Codex refreshed its
     * tokens. The credential broker stores it in the provider's secret and deletes this object.
     */
    batchCredential: (index: number) => `${batch(index)}credential.json`,
    /**
     * Which credential one attempt at the batch used, and how it ended (`BatchAttempt`,
     * NIC-1230), by its place in the batch's chain: written whole by the credential broker or the
     * outcome check (trusted code, never the sandbox), with no read first, and read by the post
     * step into `batch_credentials`.
     */
    batchAttempt: (index: number, position: number) => {
      if (!Number.isSafeInteger(position) || position < 0 || position > MAX_ATTEMPT_POSITION) {
        throw new Error(`Not an attempt position: ${position}`);
      }
      return `${batch(index)}attempts/${position}.json`;
    },
    /**
     * Written when a batch never started because its run stopped on an organization's own paused
     * key (NIC-2469), by the control task's fail step once the workflow has stopped: it costs
     * nothing. Without it, a batch with no output counts at its estimate. It's with the attempts
     * because the reconciler, which settles such a run, may read only those and the output.
     */
    batchNeverStarted: (index: number) => `${batch(index)}attempts/never-started.json`,
    /**
     * Written when a batch that runs on its PR author's credentials only (`access.whenLimited` of
     * `next-personal` or `wait`) ended with every one limited or unusable: by trusted code (the
     * workflow's `PersonalExhausted` step, the compose runner), never the sandbox. The post step
     * says such a batch waits on the author, and any other batch with no output failed.
     */
    batchWaitedOnAuthor: (index: number) => `${batch(index)}waited-on-author.json`,
    /** Where a transcript key from the harness is stored for this batch. */
    batchTranscript: (index: number, key: string) => `${batch(index)}${key}`,
  };
}

/** Convenience wrapper returning tenant-scoped `runKeys(runId, tenantId)`. */
export function tenantRunKeys(tenantId: string, runId: string) {
  return runKeys(runId, tenantId);
}

/**
 * Keys shared by every run of a PR at one head, under `runs/heads/` (or
 * `tenants/<id>/runs/heads/`). `repo` is owner/name, lowercased here (GitHub's names are
 * case-insensitive).
 */
export function headKeys(repo: string, prNumber: number, headSha: string, tenantId?: string) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`Not owner/name: ${repo}`);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error("Not a PR number.");
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(headSha)) throw new Error("Not a commit SHA.");
  const root = `${tenantKeyPrefix(tenantId)}${RUN_PREFIX}heads/${repo.toLowerCase()}/${prNumber}/${headSha}/`;
  return {
    /** Held while a run checks the head for our review and submits one, so runs take turns. */
    reviewClaim: `${root}review-claim.json`,
    /**
     * The ticket checker's checklist for one linked ticket at this head, with the ticket's
     * `updatedAt` and the merge base it was made from: reused by later runs at this head until
     * either changes.
     */
    ticketCoverage: (key: string) => {
      if (!/^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/.test(key)) throw new Error("Not a ticket key.");
      return `${root}tickets/${key}.json`;
    },
    /**
     * The named-check batch's results at this head (NIC-1241), with the fingerprint of the
     * checks and the base they were made against. Reused until those change, never by a full
     * review. Kept only when it answers every check.
     */
    namedChecks: `${root}named-checks.json`,
    /**
     * The verification planner's plan for this head (NIC-1242): later runs at this head, those
     * that only answer replies included, show it again instead of making a new one. It holds the
     * merge base it was made against (NIC-2369): one for another diff is made again.
     */
    verifyPlan: `${root}verify-plan.json`,
    /**
     * The explainer's answer for one finding at this head (or that it was flagged): later
     * `explain`s of the finding at this head reuse it, so the model runs at most once.
     */
    explanation: (findingId: string) => {
      // A row's UUID in the database; any one path segment of plain characters is safe.
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(findingId)) {
        throw new Error("Not a finding ID.");
      }
      return `${root}explanations/${findingId}.json`;
    },
  };
}

/** Convenience wrapper returning tenant-scoped `headKeys(repo, prNumber, headSha, tenantId)`. */
export function tenantHeadKeys(tenantId: string, repo: string, prNumber: number, headSha: string) {
  return headKeys(repo, prNumber, headSha, tenantId);
}

/** The harness run ID for a batch: its transcripts are grouped under it. */
export function batchRunId(runId: string, index: number): string {
  return `${assertRunId(runId)}-batch-${assertIndex(index)}`;
}

/**
 * How many transcript URLs a batch gets: one per attempt, with room for the harness's repair
 * retry. A run can't write more transcripts than this.
 */
export const TRANSCRIPT_ATTEMPTS = 3;

/** The transcript keys the harness writes for a batch, attempt 1 first. */
export function batchTranscriptKeys(runId: string, index: number): string[] {
  const id = batchRunId(runId, index);
  return Array.from({ length: TRANSCRIPT_ATTEMPTS }, (_, i) => transcriptKey(id, i + 1));
}

/**
 * One provider's tuning in a batch input: each tier's model (empty for the CLI's own), and the
 * `--effort` levels and thinking caps it sets. A tier left out of `effort` or `thinkingTokens`
 * has the harness's default.
 */
export const providerTuningSchema = z
  .object({
    models: z.partialRecord(z.enum(MODEL_TIERS), z.string().max(256)),
    effort: z.partialRecord(z.enum(MODEL_TIERS), z.enum(EFFORT_LEVELS)).optional(),
    thinkingTokens: z
      .partialRecord(z.enum(MODEL_TIERS), z.number().int().min(1024).max(128_000))
      .optional(),
  })
  .strict();

export type ProviderTuning = z.infer<typeof providerTuningSchema>;

/** The sign-in variables' names a planner is given (NIC-1874): names only, never values. */
const verifyLoginNamesSchema = z
  .array(z.string().regex(VERIFY_LOGIN_NAME))
  .max(VERIFY_ENVIRONMENT_LIMITS.variables);

/**
 * Each app's sign-in variables' names (NIC-1885), by app name: names in the form `verify.apps`
 * allows, at most as many as it allows, as `plannedScenariosByAppSchema`.
 */
const appLoginNamesSchema = z
  .record(z.string().regex(VERIFY_APP_NAME), verifyLoginNamesSchema)
  .refine((apps) => Object.keys(apps).length <= VERIFY_APPS_LIMITS.apps, "too many apps");

/** What a sandbox task reviews: one batch's prompt and how to run it. */
export const batchInputSchema = z
  .object({
    version: z.literal(1),
    runId: z.string().regex(RUN_ID),
    index: z.number().int().min(0),
    prompt: z.string().min(1),
    /**
     * The part of the prompt every batch of the run shares (`PreparedReview.reviewerSystem`),
     * sent as the harness's `system` so it's prompt-cached. Absent in inputs written before it
     * was split out, whose `prompt` is whole.
     */
    system: z.string().min(1).optional(),
    /**
     * Conventions, the pull request and its general comments (`PreparedReview.reviewerShared`).
     * The same on every reviewer batch. Claude Code sends it as its own turn so the next batch
     * reads it from the cache. Absent for the other roles, and for inputs written before it.
     */
    shared: z.string().min(1).optional(),
    /**
     * The reviewer provider's model name or alias; empty means the harness's default. A sandbox
     * task runs its own provider's model (`LGTMOOSE_MODEL` on its task definition), which for the
     * reviewer provider is this one, so a batch that falls back to another provider runs that
     * provider's model.
     */
    model: z.string(),
    /**
     * Each provider's tuning for this batch (NIC-1469), by provider id: the deploy file's
     * `models`, `effort` and `thinkingTokens` with the runtime settings on top, as prepare read
     * them. A sandbox task takes its own provider's, over the ones on its task definition
     * (`LGTMOOSE_MODEL`, `LGTMOOSE_EFFORT`, …), so a change applies from the next batch. Absent
     * in inputs written before it, or for a provider it doesn't list: the task definition's.
     */
    providers: z
      .record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), providerTuningSchema)
      .optional(),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(2 * 60 * 60_000),
    /**
     * What the batch runs: the reviewer on a batch of files (the default), the reply judge on
     * one person's reply to a finding (`buildReplyJudgePrompt`), whose output is a `judgement`,
     * the ticket checker on one ticket (`buildTicketCoveragePrompt`), whose output is a
     * `coverage`, the explainer on one finding (`buildExplainPrompt`), whose output is an
     * `explanation`, or the bootstrapper on a batch of a repository's past review comments
     * (`buildBootstrapPrompt`, NIC-1080), whose output is `candidates`, the recheck on our open
     * findings the new commits may have fixed (`buildRecheckPrompt`, NIC-1120), or the verifier
     * on this run's new findings (`buildVerifierPrompt`, NIC-1239). The recheck and the verifier
     * return `verdicts`. The named checks (`buildNamedChecksPrompt`, NIC-1241) return `checks`.
     * Or the verification planner on the pull request (`buildVerifyPlanPrompt`, NIC-1242), whose
     * output is a `plan`, or the walkthrough (`buildWalkthroughPrompt`, NIC-1641), whose output is
     * a `walkthrough`.
     */
    role: z
      .enum([
        "reviewer",
        "judge",
        "ticket",
        "explain",
        "bootstrap",
        "recheck",
        "verifier",
        "checks",
        "plan",
        "walkthrough",
      ])
      .optional(),
    /**
     * The model tier: the judge runs on `fast`. The sandbox then runs its provider's fast model
     * (`LGTMOOSE_FAST_MODEL`) instead of `model`.
     */
    tier: z.enum(MODEL_TIERS).optional(),
    /**
     * Reviewer batches only: the files the reviewer must touch with a tool call, or its run fails
     * as `shallow` and falls back (`BatchJob.mustRead`). Absent: no check.
     */
    mustRead: z.array(z.string().min(1).max(4096)).max(1000).optional(),
    /** As `mustRead`, for deleted files it must search for instead (`BatchJob.mustSearch`). */
    mustSearch: z.array(z.string().min(1).max(4096)).max(1000).optional(),
    /**
     * Plan batches only: the sign-in variables' names the planner was given (NIC-1874), never
     * their values. Its screening drops a scenario that fills from any other name. Absent: none.
     */
    loginNames: verifyLoginNamesSchema.optional(),
    /**
     * Plan batches with `verify.apps` only (NIC-1885): each app's sign-in variables' names, from
     * its own environment, by app name, never their values. Its screening drops a scenario of an
     * app that fills from a name not in that app's list. Absent, or an app left out: none.
     */
    appLoginNames: appLoginNamesSchema.optional(),
  })
  .strict();

export type BatchInput = z.infer<typeof batchInputSchema>;

const httpsUrl = z.url({ protocol: /^https$/ });

/** The presigned URLs a sandbox task gets for its batch. */
export const batchUrlsSchema = z
  .object({
    checkout: httpsUrl,
    input: httpsUrl,
    output: httpsUrl,
    /** Transcript key (from the harness) to its presigned PUT URL. */
    transcripts: z.record(z.string(), httpsUrl),
    /**
     * For a ChatGPT sign-in: a PUT for the refreshed `auth.json` (`batchCredential`), which the
     * credential broker stores once the task is done.
     */
    credential: httpsUrl.optional(),
    /**
     * For a PR author's own token (NIC-1230): a GET and a DELETE for the batch's encrypted,
     * one-time credential handoff. The sandbox reads it, deletes it at once, and decrypts it with
     * KMS using its own task role, the only role allowed to, under the batch's encryption
     * context. Nothing in the task's overrides opens it. (Under docker compose, the runner gives
     * the container an AES key instead.)
     */
    handoff: z.object({ get: httpsUrl, delete: httpsUrl }).strict().optional(),
  })
  .strict();

export type BatchUrls = z.infer<typeof batchUrlsSchema>;

/** A GitHub user ID, as personal credentials are keyed. */
const githubUserId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** Tokens and cost as a harness reports them, in a batch output or an attempt's record. */
const usageSchema = z
  .object({
    inputTokens: z.number().nonnegative().optional(),
    outputTokens: z.number().nonnegative().optional(),
    cacheReadTokens: z.number().nonnegative().optional(),
    cacheWriteTokens: z.number().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
    // The figures about requests (NIC-2612), for the record only: never priced or decided on.
    // Absent when the harness doesn't report them, and in records from before them.
    modelCalls: z.number().int().nonnegative().optional(),
    firstRequestTokens: z.number().nonnegative().optional(),
    largestContextTokens: z.number().nonnegative().optional(),
  })
  .strict();

export type ReportedUsage = z.infer<typeof usageSchema>;

/**
 * One attempt at a batch, as recorded in `batchAttempt(index, position)` (NIC-1230): which
 * credential it ran on (a person's own, by GitHub user ID and personal provider, or a shared
 * provider's) and how it ended. `position` is the attempt's place in the batch's chain: the PR
 * author's personal providers first, from 0, in the workflow's order (`personalChainOf`), then
 * the shared providers in fallback order from `firstSharedPosition`. Written only by trusted code (the broker, the
 * outcome check, the docker compose runner); the post step records it in `batch_credentials`.
 */
export const batchAttemptSchema = z
  .object({
    position: z.number().int().min(0).max(MAX_ATTEMPT_POSITION),
    credential: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("person"),
          userId: githubUserId,
          /** The personal provider. Left out by records from before personal providers. */
          providerId: z
            .string()
            .regex(/^[a-z][a-z0-9-]{0,31}$/)
            .optional(),
          /** The secret version the lease handed over. */
          versionId: z.string().max(100).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal("provider"),
          providerId: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
          isByo: z.boolean().optional(),
          billingSource: z.enum(["byo", "pool"]).optional(),
        })
        .strict(),
    ]),
    /**
     * `reviewed`: the batch's output stands. `fell_back`: the next credential in the chain was
     * tried (`reason` says why). `failed`: the batch failed here and nothing came after.
     */
    outcome: z.enum(["reviewed", "fell_back", "failed"]),
    /** Why: `wantsFallback`'s reason, or `busy`, `attempt failed`… Never a credential. */
    reason: z.string().max(200),
    /**
     * The usage the attempt's output reported, when the outcome was judged from one (NIC-1467),
     * or when the attempt failed after writing one that's known to be its own (NIC-2473).
     * Every attempt writes the batch's one output object, so this keeps an attempt's usage after
     * a later attempt replaces its output (`replacedAttempts`). Records from before it have none.
     */
    usage: usageSchema.optional(),
    at: z.iso.datetime(),
  })
  .strict();

export type BatchAttempt = z.infer<typeof batchAttemptSchema>;

/** One attempt's record text, or undefined when it's missing or unreadable. */
export function parseAttempt(text: string | undefined): BatchAttempt | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = batchAttemptSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records one attempt at a batch (`runKeys().batchAttempt`), written whole with no read first (a
 * missing object is unreadable without ListBucket). A retry of the same position replaces it.
 * The credential broker records the author's token's attempts, the outcome check the providers'.
 * A failure is logged, never thrown: the record is for the dashboard and spend, and the batch
 * goes on either way.
 */
export async function recordAttempt(
  putText: (key: string, body: string) => Promise<void>,
  runId: string,
  index: number,
  attempt: Omit<BatchAttempt, "at">,
  now: Date,
  log: (event: string, fields: Record<string, unknown>) => void,
  tenantId?: string,
): Promise<void> {
  try {
    const record = batchAttemptSchema.parse({ ...attempt, at: now.toISOString() });
    await putText(
      runKeys(runId, tenantId).batchAttempt(index, attempt.position),
      JSON.stringify(record),
    );
  } catch (error) {
    log("batch attempt not recorded", {
      runId,
      index,
      position: attempt.position,
      ...(attempt.credential.kind === "provider"
        ? { providerId: attempt.credential.providerId }
        : {}),
      error: error instanceof Error ? error.name : "error",
    });
  }
}

/**
 * Records that a batch ended on its author's credentials without a review
 * (`runKeys().batchWaitedOnAuthor`). Thrown errors are the caller's: without the record, the
 * post step reports the batch's own error, so the caller retries or logs it.
 */
export async function recordWaitedOnAuthor(
  putText: (key: string, body: string) => Promise<void>,
  runId: string,
  index: number,
  now: Date,
  tenantId?: string,
): Promise<void> {
  await putText(
    runKeys(runId, tenantId).batchWaitedOnAuthor(index),
    JSON.stringify({ waitedOnAuthor: true, at: now.toISOString() }),
  );
}

/** Whether a batch ended waiting on its author's credentials (`recordWaitedOnAuthor`). */
export async function waitedOnAuthor(
  getText: (key: string) => Promise<string | undefined>,
  runId: string,
  index: number,
  tenantId?: string,
): Promise<boolean> {
  const text = await getText(runKeys(runId, tenantId).batchWaitedOnAuthor(index));
  if (text === undefined) return false;
  try {
    return (JSON.parse(text) as { waitedOnAuthor?: unknown }).waitedOnAuthor === true;
  } catch {
    return false;
  }
}

/**
 * The position of a batch's first shared provider, with `personal` personal providers: after
 * them, and never before 1, so a deployment with none, or only the deprecated personal Claude
 * provider, numbers them as before personal providers.
 */
export function firstSharedPosition(personal: number): number {
  return Math.max(personal, 1);
}

/**
 * A batch's recorded attempts, in order: the author's personal providers it tried (positions
 * below `firstShared`, any of which may be missing: one they stored nothing for), then the shared
 * providers from `firstShared` until one is missing or the batch stopped there. A retried attempt
 * left one record per position, its last. A later wait round overwrites the positions it tries,
 * and reading stops at the attempt that ended the batch, so a stale `fell_back` past it (from an
 * earlier round) is never read. apps/control's personal.test checks this for every consumer ("a
 * batch reviewed on a personal provider after a wait round").
 */
export async function readAttempts(
  getText: (key: string) => Promise<string | undefined>,
  runId: string,
  index: number,
  firstShared = 1,
  tenantId?: string,
): Promise<BatchAttempt[]> {
  const keys = runKeys(runId, tenantId);
  const attempts: BatchAttempt[] = [];
  for (let position = 0; position <= MAX_ATTEMPT_POSITION; position += 1) {
    const attempt = parseAttempt(await getText(keys.batchAttempt(index, position)));
    // A personal provider's position is there only when the batch tried it.
    if (attempt === undefined || attempt.position !== position) {
      if (position < firstShared) continue;
      break;
    }
    attempts.push(attempt);
    if (attempt.outcome !== "fell_back") break;
  }
  return attempts;
}

/**
 * How an attempt ended, from its batch output and whether a later credential follows:
 * `wantsFallback`'s answer, read as an outcome.
 */
export function attemptOutcome(
  outputText: string | undefined,
  hasNext: boolean,
): {
  fallback: boolean;
  outcome: BatchAttempt["outcome"];
  reason: string;
  usage?: ReportedUsage;
} {
  const { fallback, reason, usage } = wantsFallback(outputText);
  const reported = usage === undefined ? {} : { usage };
  if (fallback) {
    return { fallback: hasNext, outcome: hasNext ? "fell_back" : "failed", reason, ...reported };
  }
  const outcome = reason === "reviewed" ? "reviewed" : "failed";
  return { fallback: false, outcome, reason, ...reported };
}

/** `wantsFallback`'s reason for an error output that doesn't move the batch on. */
const NO_FALLBACK_REASON = "failed (no fallback for this failure)";

/**
 * Which of a batch's attempts wrote the output that stands in its `output.json` (NIC-1467): the
 * last whose outcome was judged from an output that validated, or that failed after writing one
 * (its record has the usage, NIC-2473). Every attempt writes that one
 * object, so a later attempt replaces it, and one that failed outright or was skipped leaves the
 * earlier one's. -1 when none did.
 */
export function outputAttempt(attempts: readonly BatchAttempt[]): number {
  return attempts.findLastIndex(
    (attempt) =>
      attempt.usage !== undefined ||
      attempt.reason === "reviewed" ||
      attempt.reason === NO_FALLBACK_REASON ||
      (FALLBACK_ERROR_KINDS as readonly string[]).includes(attempt.reason),
  );
}

/**
 * A batch's attempts whose output a later attempt replaced, with the usage it reported
 * (NIC-1467): ones that fell back, other than the one whose output stands (`outputAttempt`),
 * whose usage is read from the output itself, so it is never counted twice. Records from before
 * NIC-1467 carry no usage and add nothing.
 */
export function replacedAttempts(
  attempts: readonly BatchAttempt[],
): (BatchAttempt & { usage: ReportedUsage })[] {
  const standing = outputAttempt(attempts);
  return attempts.filter(
    (attempt, i): attempt is BatchAttempt & { usage: ReportedUsage } =>
      i !== standing && attempt.outcome === "fell_back" && attempt.usage !== undefined,
  );
}

/**
 * How long a person's Claude credential sits out after a batch's output reported a plan limit
 * (NIC-1471): until the reset the limit message states, read as the Claude Code harness reads it
 * ("resets 11:50pm (UTC)" is the next 23:50 UTC, below), plus `PLAN_RESET_MARGIN_MS`, and at
 * most `MAX_PLAN_LIMIT_COOLDOWN_MS`. Without a reset it can read, the default hour. A date that
 * passed or doesn't exist can't be read (NIC-2564).
 *
 * A clock time is read from an hour before `now`, the default cooldown: the message was written
 * during the batch, so a reset that passed since then is in the past, not tomorrow. A reset that
 * isn't after `now` gets the default hour too.
 */
export function claudePlanLimitCooldownMs(outputText: string | undefined, now: number): number {
  return statedCooldownMs(outputText, now, (error) =>
    classifyClaudeFailure(error, new Date(now - DEFAULT_COOLDOWN_MS.plan_limit)),
  );
}

/**
 * The harnesses whose plan-limit message can state its reset, and how long a person's credential
 * for one sits out after it. Grok Build's says "It resets in 5 days" (NIC-2616), with the same
 * margin, limit and default as Claude's (`claudePlanLimitCooldownMs`).
 */
export const STATED_PLAN_LIMIT_COOLDOWN_MS: Readonly<
  Partial<Record<Harness, typeof claudePlanLimitCooldownMs>>
> = {
  "claude-code": claudePlanLimitCooldownMs,
  "grok-build": (outputText, now) => statedCooldownMs(outputText, now, classifyGrokBuildFailure),
};

function statedCooldownMs(
  outputText: string | undefined,
  now: number,
  classify: typeof classifyGrokBuildFailure,
): number {
  const fallback = DEFAULT_COOLDOWN_MS.plan_limit;
  let error: string | undefined;
  try {
    error = batchOutputSchema.safeParse(JSON.parse(outputText ?? "")).data?.error;
  } catch {
    return fallback;
  }
  if (error?.startsWith("plan_limit:") !== true) return fallback;
  const limit = classify(error);
  if (limit?.kind !== "plan_limit") return fallback;
  const resets = limit.resetsAt === undefined ? Number.NaN : Date.parse(limit.resetsAt);
  let ms: number | undefined;
  if (Number.isFinite(resets)) {
    if (resets > now) ms = resets - now;
  } else if (limit.retryAfterSeconds !== undefined && limit.retryAfterSeconds > 0) {
    ms = limit.retryAfterSeconds * 1000;
  }
  if (ms === undefined) return fallback;
  return Math.min(ms + PLAN_RESET_MARGIN_MS, MAX_PLAN_LIMIT_COOLDOWN_MS);
}

/**
 * Whether a batch's model run was paid for by its PR author's own plan (NIC-1230): its last
 * recorded attempt ran on their credential and reviewed or failed there (a timeout, say). One
 * that fell back was paid for by whatever ran next, recorded or not. A batch the access gate keeps
 * off the shared providers (`authorOnly`: nothing shared runs after it) is the person's also when
 * its last attempt fell back, its last credential limited, or when it recorded no attempt at all.
 * Such a batch stays out of the deployment's spend.
 */
export function paidByPerson(attempts: readonly BatchAttempt[], authorOnly = false): boolean {
  const last = attempts.at(-1);
  // Author-only with nothing recorded (past the plan, nothing stored, every slot busy): no shared
  // provider could have run it either.
  if (last === undefined) return authorOnly;
  if (last.credential.kind !== "person") return false;
  return authorOnly || last.outcome !== "fell_back";
}

/**
 * Whether an attempt ran on the tenant's own provider key or AWS role (NIC-2447), as the
 * credential broker's lease said. Without that, such as on an attempt that never got a lease, the
 * deployment paid.
 */
export function onOwnKey(attempt: BatchAttempt): boolean {
  return attempt.credential.kind === "provider" && attempt.credential.isByo === true;
}

/**
 * Whether the tenant's own key paid for the output a batch ended with (NIC-2447): the attempt that
 * wrote it (`outputAttempt`) ran on it, and so did every later one. With no such output, every
 * attempt did. The PR author's own attempts don't count either way (NIC-2605): their plan paid for
 * them, and what they wrote isn't priced (`DispatchedBatch.author`), so what ran after them decides.
 * With only theirs recorded, it's not the key's. A batch whose last record fell back may have gone
 * on to a shared provider that replaced the output and was never recorded (a run stopped then), so
 * the deployment paid.
 */
export function outputOnOwnKey(attempts: readonly BatchAttempt[]): boolean {
  const last = attempts.at(-1);
  if (last?.credential.kind !== "provider" || last.outcome === "fell_back") return false;
  return attempts
    .slice(Math.max(outputAttempt(attempts), 0))
    .every((attempt) => attempt.credential.kind === "person" || onOwnKey(attempt));
}

/**
 * The planner's screened scenarios for each app of a `verify.apps` block (NIC-1873), by app name:
 * names in the form `verify.apps` allows, at most as many as it allows.
 */
export const plannedScenariosByAppSchema = z
  .record(z.string().regex(VERIFY_APP_NAME), plannedScenariosSchema)
  .refine((apps) => Object.keys(apps).length <= VERIFY_APPS_LIMITS.apps, "too many apps");

export type PlannedScenariosByApp = z.infer<typeof plannedScenariosByAppSchema>;

/**
 * `value` with every NUL and lone surrogate in its strings replaced by U+FFFD, since Postgres
 * can't store them (NIC-2374). One character for one, so text stays within its schema's limits.
 * Other control characters stay: a finding's evidence may quote code that has them.
 */
function storable(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\0", "\ufffd").toWellFormed();
  if (Array.isArray(value)) return value.map(storable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, storable(field)]));
}

/**
 * What a sandbox task returns. The post step validates it again: the sandbox ran a model on PR
 * content, so its output is untrusted like any model output. Every model's text reaches the
 * database through here, so it's made `storable` here.
 */
export const batchOutputSchema = z
  .object({
    version: z.literal(1),
    index: z.number().int().min(0),
    findings: z.array(findingSchema).optional(),
    /**
     * The reviewer's notes for the cross-file pass, within the soft limits the sandbox cuts them
     * to (`clipBatchNotes` in @lgtmoose/roles). Model output: leads to check, never facts.
     */
    notes: z
      .array(z.string().min(1).max(FINDING_LIMITS.note))
      .max(FINDING_LIMITS.notesPerRun)
      .optional(),
    /** The reply judge's answer, for a judge batch (`BatchInput.role`). Model output. */
    judgement: judgementSchema.optional(),
    /** The ticket checker's checklist, for a ticket batch (`BatchInput.role`). Model output. */
    coverage: ticketCoverageSchema.optional(),
    /**
     * The named-check batch's results (`BatchInput.role` `checks`, NIC-1241). Model output:
     * pass, fail or inconclusive per check. Plain code decides what that counts as.
     */
    checks: namedChecksOutputSchema.optional(),
    /** The explainer's answer, for an explain batch (`BatchInput.role`). Model output. */
    explanation: explanationSchema.optional(),
    /**
     * The bootstrapper's candidate learnings, for a bootstrap batch (`BatchInput.role`). Model
     * output: proposals only, which the post step checks and stores as pending.
     */
    candidates: bootstrapOutputSchema.shape.candidates.optional(),
    /**
     * The recheck's verdicts, for a recheck batch (`BatchInput.role`, NIC-1120): `confirmed`
     * means the finding still holds. Model output: plain code decides what closes.
     */
    verdicts: verifierOutputSchema.shape.verdicts.optional(),
    /**
     * The verification planner's plan, for a plan batch (`BatchInput.role`, NIC-1242). Model
     * output: advice for the summary, never part of the decision.
     */
    plan: verifyPlanSchema.optional(),
    /**
     * The scenarios for verify runs the planner wrote with its plan (NIC-1322), screened in the
     * sandbox. Model output: checked again here against the scenario schema, and again by the
     * runner before it carries any out.
     */
    scenarios: plannedScenariosSchema.optional(),
    /**
     * The scenarios the planner wrote for each app of a `verify.apps` block (NIC-1873), by app
     * name, each screened like `scenarios`. Model output: the post step keeps only the base's
     * apps.
     */
    scenariosByApp: plannedScenariosByAppSchema.optional(),
    /**
     * The walkthrough, for a walkthrough batch (`BatchInput.role`, NIC-1641). Model output: shown
     * escaped in the summary, never part of the decision.
     */
    walkthrough: walkthroughSchema.optional(),
    error: z.string().max(4000).optional(),
    transcriptKeys: z.array(z.string().max(300)).max(TRANSCRIPT_ATTEMPTS),
    usage: usageSchema.optional(),
  })
  .strict()
  .refine(
    (output) =>
      [
        output.findings,
        output.judgement,
        output.coverage,
        output.checks,
        output.explanation,
        output.candidates,
        output.verdicts,
        output.plan,
        output.walkthrough,
        output.error,
      ].filter((part) => part !== undefined).length === 1,
    {
      message:
        "a batch output has exactly one of findings, a judgement, a coverage, checks, an explanation, candidates, verdicts, a plan, a walkthrough or an error",
    },
  )
  .refine((output) => output.notes === undefined || output.findings !== undefined, {
    message: "only a batch with findings has notes",
  })
  .refine((output) => output.scenarios === undefined || output.plan !== undefined, {
    message: "only a batch with a plan has scenarios",
  })
  .transform((output) => storable(output) as typeof output);

export type BatchOutput = z.infer<typeof batchOutputSchema>;

/**
 * Harness failures that move a batch on to the next provider, as `FallbackHarness` does: limits
 * and auth (the provider can't be used now), a prompt too large for it (another may take it), and
 * a `shallow` answer: a review that touched none of the batch's files, or a Codex run whose
 * command sandbox couldn't start (another may read them).
 * Other failures (a timeout, invalid output) would fail the same way elsewhere.
 */
export const FALLBACK_ERROR_KINDS = [
  "rate_limit",
  "plan_limit",
  "auth",
  "input_too_large",
  "shallow",
] as const;

/**
 * Whether a batch should be tried on the next provider, from its output as the sandbox wrote it
 * (untrusted: it only picks between trying another provider and stopping). An output that's
 * missing or doesn't validate counts as a failed attempt, so the next provider is tried; one
 * with findings is done; one with an error falls back only for `FALLBACK_ERROR_KINDS`.
 */
export function wantsFallback(outputText: string | undefined): {
  fallback: boolean;
  reason: string;
  /** The usage the output reported, when it validated and reported one. */
  usage?: ReportedUsage;
} {
  if (outputText === undefined) return { fallback: true, reason: "no output" };
  let parsed: ReturnType<typeof batchOutputSchema.safeParse>;
  try {
    parsed = batchOutputSchema.safeParse(JSON.parse(outputText));
  } catch {
    return { fallback: true, reason: "output isn't JSON" };
  }
  if (!parsed.success) return { fallback: true, reason: "output doesn't validate" };
  const { error, usage } = parsed.data;
  const reported = usage === undefined ? {} : { usage };
  if (error === undefined) return { fallback: false, reason: "reviewed", ...reported };
  const kind = FALLBACK_ERROR_KINDS.find((name) => error.startsWith(`${name}:`));
  return kind === undefined
    ? { fallback: false, reason: NO_FALLBACK_REASON, ...reported }
    : { fallback: true, reason: kind, ...reported };
}
