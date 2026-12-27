import { join } from "node:path";
import { profiledModel, type ModelProfiles } from "@lgtmoose/config";
import type { Harness, TranscriptStore } from "@lgtmoose/harness";
import {
  batchInputSchema,
  batchOutputSchema,
  batchRunId,
  batchUrlsSchema,
  parseByoHandoffPayload,
  parseHandoffPayload,
  runBatch,
  runBootstrap,
  runExplain,
  runJudge,
  runNamedChecks,
  runRecheck,
  runTicketCheck,
  runVerifier,
  runVerifyPlan,
  runWalkthrough,
  type BatchOutput,
  type BatchInput,
  type BatchUrls,
  type ByoHandoffPayload,
  type HandoffPayload,
  type ProviderTuning,
} from "@lgtmoose/pipeline";

export interface SandboxDeps {
  fetch: typeof fetch;
  /** Streams `body` to a local file: a checkout can be larger than the task's memory. */
  writeFile(path: string, body: ReadableStream<Uint8Array>): Promise<void>;
  /** Extracts a gzip tarball into `dir`, which it creates. */
  extract(archive: string, dir: string): Promise<void>;
  /**
   * Removes every symlink in the checkout (see `dropSymlinks`), returning
   * their paths. Runs before the harness sees the checkout.
   */
  dropSymlinks(dir: string): Promise<string[]>;
  /**
   * The harness for this task's provider, saving transcripts to `transcripts`. A harness whose
   * CLI refreshes its credential (Codex with a ChatGPT sign-in) hands the new one to
   * `onAuthRefreshed`.
   */
  harness(
    transcripts: TranscriptStore,
    onAuthRefreshed: (credential: string) => Promise<void>,
    /** The PR author's own credential and its auth method, from the batch's handoff. */
    handedOver?: HandoffPayload,
    /**
     * The batch input's tuning for this task's provider (NIC-1469), whose `effort` replaces the
     * task definition's. Undefined: the task definition's.
     */
    tuning?: ProviderTuning,
    /** Tenant BYO credential opened from the batch's sealed BYO handoff (`NIC-1554`). */
    byoHandedOver?: ByoHandoffPayload,
  ): Harness;
  /**
   * How this task opens its credential handoff, for a task that runs a PR author's own token
   * (NIC-1230): KMS `Decrypt` with the task role on AWS, or the AES key the runner gave it under
   * docker compose. With it, the batch must have a handoff: the sandbox reads it, deletes it at
   * once and opens it. Without it, a batch with a handoff is refused.
   */
  handoff?: { open(sealed: string, batch: { runId: string; index: number }): Promise<string> };
  /**
   * How a multi-tenant Cloud task opens an optional per-batch BYO credential handoff (`NIC-1554`).
   * Unlike `handoff`, `urls.handoff` is optional: when present, the sandbox reads, deletes, and
   * decrypts it with KMS (`{ run, batch, tenant, provider }`); when absent, the shared Cloud pool
   * credential runs unchanged.
   */
  byoHandoff?: { open(sealed: string, batch: { runId: string; index: number }): Promise<string> };
  /** A writable directory for the checkout. */
  workDir: string;
  /**
   * This task's provider (`LGTMOOSE_PROVIDER`): the batch input's tuning for it, when it has
   * some, comes before the task definition's model, effort and thinking caps below.
   */
  providerId?: string;
  /**
   * The model this task's provider runs (`LGTMOOSE_MODEL`; empty for the harness's default).
   * Undefined: the input's, the reviewer provider's.
   */
  model?: string;
  /**
   * This task's provider's model for the fast tier (`LGTMOOSE_FAST_MODEL`; empty for the
   * harness's own choice), for a batch that asks for it (the reply judge). Undefined: the tier
   * alone picks it, where the harness maps tiers.
   */
  fastModel?: string;
  /**
   * Each Bedrock tier's tagged application inference profile (`LGTMOOSE_MODEL_PROFILES`,
   * NIC-1500). A batch on its tier's deploy-config model calls the profile instead.
   */
  profiles?: ModelProfiles;
  /** Thinking-token cap for the standard tier (`LGTMOOSE_THINKING_TOKENS`). Unset: the model's own. */
  thinkingTokens?: number;
  /** Thinking-token cap for the fast tier (`LGTMOOSE_FAST_THINKING_TOKENS`). Unset: the model's own. */
  fastThinkingTokens?: number;
  /**
   * Whether the control side reads the figures about requests in an output's usage
   * (`LGTMOOSE_REQUEST_FIGURES`, NIC-2612). Undefined: they're left out, since older control code
   * refuses an output that has them.
   */
  requestFigures?: true;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** The batch input's tuning for this task's provider, or undefined (`SandboxDeps.providerId`). */
function tuningOf(deps: SandboxDeps, input: BatchInput): ProviderTuning | undefined {
  return deps.providerId === undefined ? undefined : input.providers?.[deps.providerId];
}

/**
 * The model for this batch: the input's tuning for this provider at the batch's tier, else the
 * task definition's (fast, or the one it runs: a batch that fell back to this provider runs its
 * model, not the reviewer provider's in the input). A batch without a tier is standard. Then, on
 * the tier's deploy-config model, its tagged profile's ARN (`profiledModel`); any other model,
 * such as a runtime override or a cross-account BYO Bedrock role, is called as given.
 */
function modelOf(
  deps: SandboxDeps,
  input: BatchInput,
  tuning: ProviderTuning | undefined,
  byoHandedOver?: ByoHandoffPayload,
): string {
  const tier = input.tier ?? "standard";
  const model = tuning === undefined ? configuredModel(deps, input) : (tuning.models[tier] ?? "");
  return byoHandedOver?.kind === "bedrock-sts" ? model : profiledModel(model, tier, deps.profiles);
}

/** The task definition's model for the batch (`modelOf` without tuning). */
function configuredModel(deps: SandboxDeps, input: BatchInput): string {
  return input.tier === "fast" ? (deps.fastModel ?? "") : (deps.model ?? input.model);
}

/**
 * The cap for this batch's tier: the input's tuning's, else the task definition's. A reviewer
 * batch is the standard tier.
 */
function thinkingCap(
  deps: SandboxDeps,
  tier: BatchInput["tier"],
  tuning: ProviderTuning | undefined,
): { thinkingTokens?: number } {
  const fromEnv = tier === "fast" ? deps.fastThinkingTokens : deps.thinkingTokens;
  const cap = tuning === undefined ? fromEnv : tuning.thinkingTokens?.[tier ?? "standard"];
  return cap === undefined ? {} : { thinkingTokens: cap };
}

/** How long one hand-back of a refreshed credential may take: the end of the run waits for it. */
const CREDENTIAL_PUT_MS = 30_000;

/** The URL's path only: the query string is the signature. */
function where(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "(not a URL)";
  }
}

async function get(deps: SandboxDeps, url: string): Promise<Response> {
  const response = await deps.fetch(url);
  if (!response.ok) throw new Error(`GET ${where(url)} failed with HTTP ${response.status}.`);
  return response;
}

async function put(
  deps: SandboxDeps,
  url: string,
  body: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await deps.fetch(url, {
    method: "PUT",
    body,
    headers: { "content-type": "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new Error(`PUT ${where(url)} failed with HTTP ${response.status}.`);
}

/** Writes the batch's output, with the figures about requests only when asked for them. */
async function putOutput(deps: SandboxDeps, url: string, output: BatchOutput): Promise<void> {
  let { usage } = output;
  if (usage !== undefined && deps.requestFigures !== true) {
    usage = { ...usage };
    delete usage.modelCalls;
    delete usage.firstRequestTokens;
    delete usage.largestContextTokens;
  }
  await put(deps, url, JSON.stringify({ ...output, usage }));
}

async function fetchAndDeleteHandoff(
  deps: SandboxDeps,
  handoffUrls: NonNullable<BatchUrls["handoff"]>,
): Promise<string> {
  const response = await deps.fetch(handoffUrls.get);
  if (!response.ok) {
    throw new Error(
      // A presigned GET of a missing object is a 403 when the signer can't list the bucket.
      response.status === 404 || response.status === 403
        ? "The credential handoff is gone: it was already taken, or it expired."
        : `GET the credential handoff failed with HTTP ${response.status}.`,
    );
  }
  const sealed = await response.text();
  const deleted = await deps.fetch(handoffUrls.delete, { method: "DELETE" });
  if (!deleted.ok) {
    // The broker deletes it when the lease is given back; say so, and go on.
    deps.log("the credential handoff couldn't be deleted yet", { status: deleted.status });
  }
  return sealed;
}

/**
 * Takes this task's credential handoff:
 * - For personal tasks (`deps.handoff`): required `urls.handoff` -> `HandoffPayload`.
 * - For BYO-capable Cloud tasks (`deps.byoHandoff`): optional `urls.handoff` -> `ByoHandoffPayload`.
 * - For self-hosted shared tasks (neither): refuses `urls.handoff` if present.
 */
async function takeTaskHandoffs(
  deps: SandboxDeps,
  urls: BatchUrls,
  input: { runId: string; index: number },
): Promise<{ personal?: HandoffPayload; byo?: ByoHandoffPayload }> {
  if (deps.handoff !== undefined && deps.byoHandoff !== undefined) {
    throw new Error("Sandbox task cannot configure both personal and BYO handoffs.");
  }
  if (deps.byoHandoff !== undefined) {
    if (urls.handoff === undefined) return {};
    const sealed = await fetchAndDeleteHandoff(deps, urls.handoff);
    const payload = parseByoHandoffPayload(
      await deps.byoHandoff.open(sealed, { runId: input.runId, index: input.index }),
    );
    deps.log("took the BYO credential handoff", { kind: payload.kind, auth: payload.auth });
    return { byo: payload };
  }
  if (deps.handoff === undefined) {
    if (urls.handoff !== undefined) {
      throw new Error("This task doesn't run a person's token, but its batch has a handoff.");
    }
    return {};
  }
  if (urls.handoff === undefined) {
    throw new Error("This task runs a person's token, but its batch has no credential handoff.");
  }
  const sealed = await fetchAndDeleteHandoff(deps, urls.handoff);
  const payload = parseHandoffPayload(
    await deps.handoff.open(sealed, { runId: input.runId, index: input.index }),
  );
  deps.log("took the credential handoff", { auth: payload.auth });
  return { personal: payload };
}

/** Transcripts go to their presigned PUTs. A key without one is logged and dropped. */
function presignedTranscripts(deps: SandboxDeps, urls: BatchUrls): TranscriptStore {
  return {
    async put(key, body) {
      const url = urls.transcripts[key];
      if (url === undefined) {
        deps.log("transcript has no URL", { key });
        return;
      }
      await put(deps, url, body);
    },
  };
}

/**
 * One sandbox task: reads its batch through the presigned URLs, extracts the checkout, runs the
 * reviewer on the batch and writes the outcome. A model failure (timeout, rate limit, invalid
 * output) is written as the batch's error and the task succeeds; the post step counts it as a
 * failed batch. Anything before the run (an expired URL, a bad input) throws, so the task fails
 * and the state machine retries it.
 */
export async function runSandboxBatch(deps: SandboxDeps, batchUrls: string): Promise<BatchOutput> {
  const urls = batchUrlsSchema.parse(await (await get(deps, batchUrls)).json());
  const input = batchInputSchema.parse(await (await get(deps, urls.input)).json());
  // Handed-over tokens come first, before anything slow, so the handoff lives briefly.
  const handoffs = await takeTaskHandoffs(deps, urls, input);

  const archive = join(deps.workDir, "checkout.tar.gz");
  const checkout = join(deps.workDir, "checkout");
  const download = await get(deps, urls.checkout);
  if (download.body === null) throw new Error("The checkout download has no body.");
  await deps.writeFile(archive, download.body);
  await deps.extract(archive, checkout);
  // Read rules match the path the model asks for, not where a link leads.
  const dropped = await deps.dropSymlinks(checkout);
  if (dropped.length > 0) {
    deps.log("removed symlinks from the checkout", {
      count: dropped.length,
      paths: dropped.slice(0, 20),
    });
  }

  // A refreshed credential goes to its own presigned PUT, for the credential broker to store.
  // Without one, it's dropped: the provider's secret keeps the credential the task started with.
  const onAuthRefreshed = async (credential: string) => {
    if (urls.credential === undefined) {
      deps.log("the credential was refreshed, but there's nowhere to hand it back");
      return;
    }
    await put(deps, urls.credential, credential, AbortSignal.timeout(CREDENTIAL_PUT_MS));
    deps.log("handed the refreshed credential back");
  };
  const tuning = tuningOf(deps, input);
  const harness = deps.harness(
    presignedTranscripts(deps, urls),
    onAuthRefreshed,
    handoffs.personal,
    tuning,
    handoffs.byo,
  );
  if (input.role === "judge") {
    const judged = await runJudge(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(judged.judgement === undefined ? {} : { judgement: judged.judgement }),
      ...(judged.error === undefined ? {} : { error: judged.error.slice(0, 4000) }),
      transcriptKeys: judged.transcriptKeys.slice(0, 3),
      ...(judged.usage === undefined ? {} : { usage: judged.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("reply judged", {
      index: input.index,
      kind: output.judgement?.kind,
      error: output.error,
    });
    return output;
  }
  if (input.role === "verifier") {
    const verified = await runVerifier(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(verified.verdicts === undefined ? {} : { verdicts: verified.verdicts }),
      ...(verified.error === undefined ? {} : { error: verified.error.slice(0, 4000) }),
      transcriptKeys: verified.transcriptKeys.slice(0, 3),
      ...(verified.usage === undefined ? {} : { usage: verified.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("findings verified", {
      index: input.index,
      verdicts: output.verdicts?.length,
      confirmed: output.verdicts?.filter((verdict) => verdict.confirmed).length,
      error: output.error,
    });
    return output;
  }
  if (input.role === "recheck") {
    const rechecked = await runRecheck(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(rechecked.verdicts === undefined ? {} : { verdicts: rechecked.verdicts }),
      ...(rechecked.error === undefined ? {} : { error: rechecked.error.slice(0, 4000) }),
      transcriptKeys: rechecked.transcriptKeys.slice(0, 3),
      ...(rechecked.usage === undefined ? {} : { usage: rechecked.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("findings rechecked", {
      index: input.index,
      verdicts: output.verdicts?.length,
      stillOpen: output.verdicts?.filter((verdict) => verdict.confirmed).length,
      error: output.error,
    });
    return output;
  }
  if (input.role === "explain") {
    const explained = await runExplain(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(explained.explanation === undefined ? {} : { explanation: explained.explanation }),
      ...(explained.error === undefined ? {} : { error: explained.error.slice(0, 4000) }),
      transcriptKeys: explained.transcriptKeys.slice(0, 3),
      ...(explained.usage === undefined ? {} : { usage: explained.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("finding explained", {
      index: input.index,
      answered: output.explanation !== undefined,
      error: output.error,
    });
    return output;
  }
  if (input.role === "bootstrap") {
    // Past review comments only (NIC-1080): the checkout is an empty archive.
    const distilled = await runBootstrap(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(distilled.candidates === undefined ? {} : { candidates: distilled.candidates }),
      ...(distilled.error === undefined ? {} : { error: distilled.error.slice(0, 4000) }),
      transcriptKeys: distilled.transcriptKeys.slice(0, 3),
      ...(distilled.usage === undefined ? {} : { usage: distilled.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("comments distilled", {
      index: input.index,
      candidates: output.candidates?.length,
      error: output.error,
    });
    return output;
  }
  if (input.role === "plan") {
    const planned = await runVerifyPlan(
      harness,
      {
        index: input.index,
        prompt: input.prompt,
        ...(input.loginNames === undefined ? {} : { loginNames: input.loginNames }),
        ...(input.appLoginNames === undefined ? {} : { appLoginNames: input.appLoginNames }),
      },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(planned.plan === undefined ? {} : { plan: planned.plan }),
      ...(planned.scenarios === undefined ? {} : { scenarios: planned.scenarios }),
      ...(planned.scenariosByApp === undefined ? {} : { scenariosByApp: planned.scenariosByApp }),
      ...(planned.error === undefined ? {} : { error: planned.error.slice(0, 4000) }),
      transcriptKeys: planned.transcriptKeys.slice(0, 3),
      ...(planned.usage === undefined ? {} : { usage: planned.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("verification plan made", {
      index: input.index,
      scenarios: output.plan?.scenarios.length,
      ...(output.scenarios === undefined
        ? {}
        : {
            runScenarios: output.scenarios.document?.scenarios.length ?? 0,
            runScenariosDropped: output.scenarios.notes.length,
          }),
      ...(output.scenariosByApp === undefined
        ? {}
        : {
            runScenariosByApp: Object.fromEntries(
              Object.entries(output.scenariosByApp).map(([name, screened]) => [
                name,
                screened.document?.scenarios.length ?? 0,
              ]),
            ),
          }),
      error: output.error,
    });
    return output;
  }
  if (input.role === "walkthrough") {
    // Reads only the PR's title, body and file list (NIC-1641): the checkout is there, unread.
    const walked = await runWalkthrough(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(walked.walkthrough === undefined ? {} : { walkthrough: walked.walkthrough }),
      ...(walked.error === undefined ? {} : { error: walked.error.slice(0, 4000) }),
      transcriptKeys: walked.transcriptKeys.slice(0, 3),
      ...(walked.usage === undefined ? {} : { usage: walked.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("walkthrough written", {
      index: input.index,
      groups: output.walkthrough?.groups.length,
      error: output.error,
    });
    return output;
  }
  if (input.role === "ticket") {
    const checked = await runTicketCheck(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(checked.coverage === undefined ? {} : { coverage: checked.coverage }),
      ...(checked.error === undefined ? {} : { error: checked.error.slice(0, 4000) }),
      transcriptKeys: checked.transcriptKeys.slice(0, 3),
      ...(checked.usage === undefined ? {} : { usage: checked.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("ticket checked", {
      index: input.index,
      requirements: output.coverage?.requirements.length,
      error: output.error,
    });
    return output;
  }
  if (input.role === "checks") {
    const checked = await runNamedChecks(
      harness,
      { index: input.index, prompt: input.prompt },
      {
        cwd: checkout,
        model: modelOf(deps, input, tuning, handoffs.byo),
        timeoutMs: input.timeoutMs,
        runId: batchRunId(input.runId, input.index),
        ...thinkingCap(deps, input.tier, tuning),
      },
    );
    const output: BatchOutput = batchOutputSchema.parse({
      version: 1,
      index: input.index,
      ...(checked.checks === undefined ? {} : { checks: checked.checks }),
      ...(checked.error === undefined ? {} : { error: checked.error.slice(0, 4000) }),
      transcriptKeys: checked.transcriptKeys.slice(0, 3),
      ...(checked.usage === undefined ? {} : { usage: checked.usage }),
    });
    await putOutput(deps, urls.output, output);
    deps.log("checks judged", {
      index: input.index,
      results: output.checks?.results.length,
      error: output.error,
    });
    return output;
  }
  const outcome = await runBatch(
    harness,
    {
      index: input.index,
      files: [],
      prompt: input.prompt,
      // A symlink is gone from the checkout (`dropSymlinks`), so it can't be read.
      ...(input.mustRead === undefined
        ? {}
        : { mustRead: input.mustRead.filter((path) => !dropped.includes(path)) }),
      ...(input.mustSearch === undefined ? {} : { mustSearch: input.mustSearch }),
    },
    {
      cwd: checkout,
      model: modelOf(deps, input, tuning, handoffs.byo),
      timeoutMs: input.timeoutMs,
      runId: batchRunId(input.runId, input.index),
      ...thinkingCap(deps, undefined, tuning),
      ...(input.system === undefined ? {} : { system: input.system }),
      ...(input.shared === undefined ? {} : { shared: input.shared }),
    },
  );
  const output: BatchOutput = batchOutputSchema.parse({
    version: 1,
    index: input.index,
    ...(outcome.findings === undefined ? {} : { findings: outcome.findings }),
    ...(outcome.notes === undefined ? {} : { notes: outcome.notes }),
    ...(outcome.error === undefined ? {} : { error: outcome.error.slice(0, 4000) }),
    transcriptKeys: outcome.transcriptKeys.slice(0, 3),
    ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
  });
  await putOutput(deps, urls.output, output);
  deps.log("batch done", {
    index: input.index,
    findings: output.findings?.length ?? 0,
    error: output.error,
  });
  return output;
}
