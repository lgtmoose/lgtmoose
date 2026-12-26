import {
  DEFAULT_TENANT_ID,
  MAX_ATTEMPT_POSITION,
  assertRunId,
  attemptOutcome,
  batchTranscriptKeys,
  batchUrlsSchema,
  handoffKey,
  isTenantKeyId,
  personRefreshKey,
  recordAttempt,
  recordWaitedOnAuthor,
  runKeys,
  scopeArtifactKey,
  wantsFallback,
  type BatchUrls,
} from "@lgtmoose/pipeline";
import { z } from "zod";
import { failedOutput, type StoredOutput } from "./batch-output.js";
import { verifyRunKeys } from "./verify-run-task.js";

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

const tenantIdField = z.string().refine(isTenantKeyId, "not a tenant ID").optional();

const presignEventFields = z
  .object({
    tenantId: tenantIdField,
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
     * Sealed one-time credential handoff (`BatchUrls.handoff`), written by the broker when leasing
     * a PR author's personal token (NIC-1230) or a tenant BYO credential (NIC-1554): signs GET
     * and DELETE URLs for the batch's handoff object.
     */
    handoff: z.boolean().optional(),
    /**
     * Provider ID for the batch's attempt. Required when `handoff` is true (`handoffKey`), and
     * used for `personRefreshKey` when a personal ChatGPT sign-in refreshes.
     */
    providerId: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/)
      .optional(),
  })
  .strict();

/** What the map state passes for each batch. */
export const presignEventSchema = presignEventFields.refine(
  (event) => event.handoff !== true || event.providerId !== undefined,
  "a handoff needs its provider ID",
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
  const { tenantId, runId, index, credentialRefresh, handoff, providerId } =
    presignEventSchema.parse(event);
  const effectiveTenant = tenantId ?? DEFAULT_TENANT_ID;
  const handoffTtl = Math.min(expiresInSeconds, HANDOFF_URL_TTL_SECONDS);
  const keys = runKeys(runId, effectiveTenant);
  const scope = (key: string) => scopeArtifactKey(effectiveTenant, key);
  const transcripts: Record<string, string> = {};
  for (const key of batchTranscriptKeys(runId, index)) {
    transcripts[key] = await deps.presign(
      "PUT",
      scope(keys.batchTranscript(index, key)),
      expiresInSeconds,
    );
  }
  const handoffObject =
    handoff === true && providerId !== undefined
      ? scope(handoffKey(runId, index, providerId, effectiveTenant))
      : undefined;
  const urls: BatchUrls = batchUrlsSchema.parse({
    checkout: await deps.presign("GET", scope(keys.checkout), expiresInSeconds),
    input: await deps.presign("GET", scope(keys.batchInput(index)), expiresInSeconds),
    output: await deps.presign("PUT", scope(keys.batchOutput(index)), expiresInSeconds),
    transcripts,
    ...(credentialRefresh === true
      ? {
          credential: await deps.presign(
            "PUT",
            handoff === true && providerId !== undefined
              ? scope(personRefreshKey(runId, index, providerId, effectiveTenant))
              : scope(keys.batchCredential(index)),
            expiresInSeconds,
          ),
        }
      : {}),
    ...(handoffObject !== undefined
      ? {
          handoff: {
            get: await deps.presign("GET", handoffObject, handoffTtl),
            delete: await deps.presign("DELETE", handoffObject, handoffTtl),
          },
        }
      : {}),
  });
  const urlsKey = scope(keys.batchUrls(index));
  await deps.putText(urlsKey, JSON.stringify(urls));
  return { urls: await deps.presign("GET", urlsKey, expiresInSeconds) };
}

/** After a batch's attempt on one provider: whether to try it on the next one. */
export const outcomeEventSchema = z
  .object({
    action: z.literal("outcome"),
    tenantId: tenantIdField,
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
    /**
     * The attempt failed outright (its retries spent): no output to judge. One it wrote before
     * that only counts for its usage (`failedOutput`).
     */
    failed: z.boolean().optional(),
    /** True when the credential broker leased a tenant BYO credential for this attempt. */
    isByo: z.boolean().optional(),
    /** Billing attribution source recorded on provider_usage for Cloud pool-charge exemptions. */
    billingSource: z.enum(["byo", "pool"]).optional(),
  })
  .strict();

export type OutcomeEvent = z.infer<typeof outcomeEventSchema>;

/**
 * Reads the batch's output after an attempt and says whether the state machine should try the
 * next provider (`wantsFallback`): a limit, an auth failure, a prompt too large for this
 * provider, a `shallow` review answer, or no usable output. The output is the sandbox's, so
 * untrusted; it only decides between trying another configured provider and stopping, never
 * what's posted.
 */
export async function checkOutcome(
  deps: {
    getText(key: string): Promise<string | undefined>;
    /** An object with its write time, to tell a failed attempt's own output (`failedOutput`). */
    getStored?(key: string): Promise<StoredOutput | undefined>;
    /** Records the attempt; left out, nothing is recorded. */
    putText?(key: string, body: string): Promise<void>;
    log(message: string, fields: Record<string, unknown>): void;
    now?: () => Date;
  },
  event: OutcomeEvent,
): Promise<{ fallback: boolean }> {
  const { tenantId, runId, index, providerId, position, last, failed, isByo, billingSource } =
    outcomeEventSchema.parse(event);
  const effectiveTenant = tenantId ?? DEFAULT_TENANT_ID;
  const keys = runKeys(runId, effectiveTenant);
  const outputKey = scopeArtifactKey(effectiveTenant, keys.batchOutput(index));
  const hasNext = last !== true;
  /** What a failed attempt reported in an output it wrote first, when that can be told. */
  const failedUsage = async () => {
    if (position === undefined || deps.getStored === undefined) return undefined;
    const previousKey = scopeArtifactKey(effectiveTenant, keys.batchAttempt(index, position - 1));
    try {
      const output = await deps.getStored(outputKey);
      const own = failedOutput(output, await deps.getStored(previousKey), position);
      return wantsFallback(own).usage;
    } catch (error) {
      deps.log("failed attempt's output not read", {
        runId,
        index,
        providerId,
        error: error instanceof Error ? error.name : "error",
      });
      return undefined;
    }
  };
  const { fallback, outcome, reason, usage } =
    failed === true
      ? {
          fallback: hasNext,
          outcome: hasNext ? ("fell_back" as const) : ("failed" as const),
          reason: "attempt failed",
          usage: await failedUsage(),
        }
      : attemptOutcome(await deps.getText(outputKey), hasNext);
  deps.log(fallback ? "batch falls back to the next provider" : "batch done on this provider", {
    runId,
    index,
    providerId,
    reason,
    ...(isByo === true || billingSource === "byo" ? { billingSource: "byo", isByo: true } : {}),
  });
  if (position !== undefined && deps.putText !== undefined) {
    const putText = deps.putText.bind(deps);
    const credential = {
      kind: "provider" as const,
      providerId,
      ...(isByo === true ? { isByo: true } : {}),
      ...(billingSource === undefined ? {} : { billingSource }),
    };
    await recordAttempt(
      putText,
      runId,
      index,
      {
        position,
        credential,
        outcome,
        reason,
        // What the output reported, kept for when a later attempt replaces it (NIC-1467).
        ...(usage === undefined ? {} : { usage }),
      },
      deps.now?.() ?? new Date(),
      (message, fields) => deps.log(message, fields),
      effectiveTenant,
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
    tenantId: tenantIdField,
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
  const { tenantId, runId, index } = waitedOnAuthorEventSchema.parse(event);
  const effectiveTenant = tenantId ?? DEFAULT_TENANT_ID;
  await recordWaitedOnAuthor(
    (key, body) => deps.putText(scopeArtifactKey(effectiveTenant, key), body),
    runId,
    index,
    deps.now?.() ?? new Date(),
    effectiveTenant,
  );
  deps.log("batch waits on the author's credentials", { runId, index });
  return { recorded: true };
}

/** The verify workflow's run task (NIC-1357): its URLs. */
export const verifyRunUrlsEventSchema = z
  .object({
    action: z.literal("verify-run"),
    tenantId: tenantIdField,
    verifyRunId: presignEventFields.shape.runId,
    /** The run's setup task ran (NIC-1382): fetch restores its packed /work, not the checkout. */
    setup: z.boolean().optional(),
  })
  .strict();

export type VerifyRunUrlsEvent = z.infer<typeof verifyRunUrlsEventSchema>;

/**
 * The run task's S3 access (NIC-1358): for the fetch container, a GET for the input and for the
 * head's checkout, or after a setup task (NIC-1382) for its packed /work instead; for the
 * executor, a PUT for the result; all under the run's own keys, and the app container gets none.
 * The task's role has no S3 access, so these are all it can reach in the bucket.
 */
export async function verifyRunUrls(
  deps: Pick<PresignDeps, "presign">,
  event: VerifyRunUrlsEvent,
  expiresInSeconds: number,
): Promise<{ fetch: string; executor: string }> {
  const parsed = verifyRunUrlsEventSchema.parse(event);
  const effectiveTenant = parsed.tenantId ?? DEFAULT_TENANT_ID;
  const keys = verifyRunKeys(parsed.verifyRunId, effectiveTenant);
  const scope = (key: string) => scopeArtifactKey(effectiveTenant, key);
  const files =
    parsed.setup === true
      ? { work: await deps.presign("GET", scope(keys.work), expiresInSeconds) }
      : { checkout: await deps.presign("GET", scope(keys.checkout), expiresInSeconds) };
  return {
    fetch: JSON.stringify({
      ...files,
      input: await deps.presign("GET", scope(keys.input), expiresInSeconds),
    }),
    executor: JSON.stringify({
      result: await deps.presign("PUT", scope(keys.result), expiresInSeconds),
    }),
  };
}

/** The verify workflow's setup task (NIC-1382): its URLs. */
export const verifySetupUrlsEventSchema = z
  .object({
    action: z.literal("verify-setup"),
    tenantId: tenantIdField,
    verifyRunId: presignEventFields.shape.runId,
  })
  .strict();

export type VerifySetupUrlsEvent = z.infer<typeof verifySetupUrlsEventSchema>;

/**
 * The setup task's S3 access (NIC-1382): for setup-fetch, a GET for the head's checkout and for
 * the setup input; for the carrier, a PUT for the packed /work. Never the run's input or result,
 * and the setup container gets none. Signed before the task starts, so they must outlive it.
 */
export async function verifySetupUrls(
  deps: Pick<PresignDeps, "presign">,
  event: VerifySetupUrlsEvent,
  expiresInSeconds: number,
): Promise<{ fetch: string; carrier: string }> {
  const parsed = verifySetupUrlsEventSchema.parse(event);
  const effectiveTenant = parsed.tenantId ?? DEFAULT_TENANT_ID;
  const keys = verifyRunKeys(parsed.verifyRunId, effectiveTenant);
  const scope = (key: string) => scopeArtifactKey(effectiveTenant, key);
  return {
    fetch: JSON.stringify({
      checkout: await deps.presign("GET", scope(keys.checkout), expiresInSeconds),
      setup: await deps.presign("GET", scope(keys.setup), expiresInSeconds),
    }),
    carrier: JSON.stringify({
      work: await deps.presign("PUT", scope(keys.work), expiresInSeconds),
    }),
  };
}
