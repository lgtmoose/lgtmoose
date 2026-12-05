import {
  MAX_ATTEMPT_POSITION,
  assertRunId,
  attemptOutcome,
  batchTranscriptKeys,
  batchUrlsSchema,
  handoffKey,
  legacyHandoffKey,
  personRefreshKey,
  recordAttempt,
  recordWaitedOnAuthor,
  runKeys,
  type BatchUrls,
} from "@lgtmoose/pipeline";
import { z } from "zod";

/** Presigns one S3 request on the artifact bucket. */
export type Presign = (
  method: "GET" | "PUT" | "DELETE",
  key: string,
  expiresInSeconds: number,
) => Promise<string>;

export interface PresignDeps {
  presign: Presign;
  putText(key: string, body: string): Promise<void>;
}

/**
 * How long a personal token's handoff URLs last, at most (NIC-1230): long enough for a cold
 * Fargate start, which reads the handoff first thing, and much shorter than the batch's other
 * URLs. The handoff is gone as soon as the task has read it anyway.
 */
export const HANDOFF_URL_TTL_SECONDS = 15 * 60;

const presignEventFields = z
  .object({
    runId: z.string().refine((id) => {
      try {
        assertRunId(id);
        return true;
      } catch {
        return false;
      }
    }, "not a run ID"),
    index: z.number().int().min(0),
    /** A ChatGPT sign-in: also a PUT for the refreshed `auth.json` (`BatchUrls.credential`). */
    credentialRefresh: z.boolean().optional(),
    /**
     * A PR author's own token (NIC-1230): also a GET and a DELETE for the batch's sealed
     * credential handoff (`BatchUrls.handoff`), which the broker wrote when it took the lease.
     */
    handoff: z.boolean().optional(),
    /**
     * With a handoff: the person's provider. Its handoff has its own key (`handoffKey`), and so
     * does a refreshed `auth.json` (`personRefreshKey`), never the shared providers' one. Left
     * out by a state machine from before per-provider keys: the legacy personal provider, whose
     * broker wrote the handoff at `legacyHandoffKey`.
     */
    providerId: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/)
      .optional(),
  })
  .strict();

/** What the map state passes for each batch. */
export const presignEventSchema = presignEventFields.refine(
  (event) =>
    !(event.handoff === true && event.credentialRefresh === true) || event.providerId !== undefined,
  "a personal refresh needs its provider ID",
);

export type PresignEvent = z.infer<typeof presignEventSchema>;

/** What the sandbox task gets: one URL, in `LGTMOOSE_BATCH_URLS`. */
export interface PresignResult {
  urls: string;
}

/**
 * Gives one batch's sandbox task its S3 access. The task role has none, so this writes the
 * batch's presigned URLs (read the checkout and input, write the output and transcripts) to
 * `urls.json` and returns a presigned GET for that one object: the whole set would crowd the
 * RunTask overrides' 8 KB limit. Every URL is for this run and batch only.
 */
export async function presignBatch(
  deps: PresignDeps,
  event: PresignEvent,
  expiresInSeconds: number,
): Promise<PresignResult> {
  const { runId, index, credentialRefresh, handoff, providerId } = presignEventSchema.parse(event);
  const handoffTtl = Math.min(expiresInSeconds, HANDOFF_URL_TTL_SECONDS);
  const keys = runKeys(runId);
  const transcripts: Record<string, string> = {};
  for (const key of batchTranscriptKeys(runId, index)) {
    transcripts[key] = await deps.presign(
      "PUT",
      keys.batchTranscript(index, key),
      expiresInSeconds,
    );
  }
  // An execution from before per-provider keys sends no provider: its handoff is the legacy one.
  const handoffObject =
    providerId === undefined
      ? legacyHandoffKey(runId, index)
      : handoffKey(runId, index, providerId);
  const urls: BatchUrls = batchUrlsSchema.parse({
    checkout: await deps.presign("GET", keys.checkout, expiresInSeconds),
    input: await deps.presign("GET", keys.batchInput(index), expiresInSeconds),
    output: await deps.presign("PUT", keys.batchOutput(index), expiresInSeconds),
    transcripts,
    ...(credentialRefresh === true
      ? {
          credential: await deps.presign(
            "PUT",
            handoff === true && providerId !== undefined
              ? personRefreshKey(runId, index, providerId)
              : keys.batchCredential(index),
            expiresInSeconds,
          ),
        }
      : {}),
    ...(handoff === true
      ? {
          handoff: {
            get: await deps.presign("GET", handoffObject, handoffTtl),
            delete: await deps.presign("DELETE", handoffObject, handoffTtl),
          },
        }
      : {}),
  });
  await deps.putText(keys.batchUrls(index), JSON.stringify(urls));
  return { urls: await deps.presign("GET", keys.batchUrls(index), expiresInSeconds) };
}

/** After a batch's attempt on one provider: whether to try it on the next one. */
export const outcomeEventSchema = z
  .object({
    action: z.literal("outcome"),
    runId: presignEventFields.shape.runId,
    index: z.number().int().min(0),
    /** The provider the attempt ran on, for the log and the batch's record. */
    providerId: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    /**
     * The attempt's place in the batch's chain (`BatchAttempt.position`): with it, the attempt is
     * recorded in the batch's `attempts/<position>.json` (NIC-1230). The first provider is 1; 0 is the PR
     * author's own token.
     */
    position: z.number().int().min(1).max(MAX_ATTEMPT_POSITION).optional(),
    /** The last provider in the chain: nothing comes after, so a failure there is final. */
    last: z.boolean().optional(),
    /** The attempt failed outright (its retries spent): no output to judge. */
    failed: z.boolean().optional(),
  })
  .strict();

export type OutcomeEvent = z.infer<typeof outcomeEventSchema>;

/**
 * Reads the batch's output after an attempt and says whether the state machine should try the
 * next provider (`wantsFallback`): a limit, an auth failure or a prompt too large for this
 * provider, or no usable output. The output is the sandbox's, so untrusted; it only decides
 * between trying another configured provider and stopping, never what's posted.
 */
export async function checkOutcome(
  deps: {
    getText(key: string): Promise<string | undefined>;
    /** Records the attempt; left out, nothing is recorded. */
    putText?(key: string, body: string): Promise<void>;
    log(message: string, fields: Record<string, unknown>): void;
    now?: () => Date;
  },
  event: OutcomeEvent,
): Promise<{ fallback: boolean }> {
  const { runId, index, providerId, position, last, failed } = outcomeEventSchema.parse(event);
  const hasNext = last !== true;
  const { fallback, outcome, reason } =
    failed === true
      ? {
          fallback: hasNext,
          outcome: hasNext ? ("fell_back" as const) : ("failed" as const),
          reason: "attempt failed",
        }
      : attemptOutcome(await deps.getText(runKeys(runId).batchOutput(index)), hasNext);
  deps.log(fallback ? "batch falls back to the next provider" : "batch done on this provider", {
    runId,
    index,
    providerId,
    reason,
  });
  if (position !== undefined && deps.putText !== undefined) {
    const putText = deps.putText.bind(deps);
    await recordAttempt(
      putText,
      runId,
      index,
      { position, credential: { kind: "provider", providerId }, outcome, reason },
      deps.now?.() ?? new Date(),
      (message, fields) => deps.log(message, fields),
    );
  }
  return { fallback };
}

/**
 * A batch that runs on its PR author's credentials only ended with every one limited or
 * unusable (the workflow's `PersonalExhausted` step): recorded, so the post step says it waits on
 * the author rather than that it failed.
 */
export const waitedOnAuthorEventSchema = z
  .object({
    action: z.literal("waited-on-author"),
    runId: presignEventSchema.shape.runId,
    index: z.number().int().min(0),
  })
  .strict();

export type WaitedOnAuthorEvent = z.infer<typeof waitedOnAuthorEventSchema>;

export async function waitedOnAuthor(
  deps: {
    putText(key: string, body: string): Promise<void>;
    log(message: string, fields: Record<string, unknown>): void;
    now?: () => Date;
  },
  event: WaitedOnAuthorEvent,
): Promise<{ recorded: true }> {
  const { runId, index } = waitedOnAuthorEventSchema.parse(event);
  await recordWaitedOnAuthor(
    (key, body) => deps.putText(key, body),
    runId,
    index,
    deps.now?.() ?? new Date(),
  );
  deps.log("batch waits on the author's credentials", { runId, index });
  return { recorded: true };
}
