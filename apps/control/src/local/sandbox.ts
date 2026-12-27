import { randomBytes } from "node:crypto";
import {
  effortEnv,
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_LIMITED_ROUNDS,
  PERSON_LIMITED_WAIT_MS,
  type ProviderConfig,
} from "@lgtmoose/config";
import {
  attemptOutcome,
  firstSharedPosition,
  handoffKey as handoffKeyOf,
  personRefreshKey,
  recordAttempt,
  recordWaitedOnAuthor,
  runKeys,
  type BatchAttempt,
} from "@lgtmoose/pipeline";
import {
  acquireLease,
  acquirePersonLease,
  CredentialBusyError,
  PERSON_RELEASE_LIMITED,
  releaseLease,
  releasePersonLease,
  skipPerson,
  personWaitCheck,
  type BrokerDeps,
  type CredentialSecrets,
  type HeldLease,
  type ReleasePersonEvent,
} from "../credentials.js";
import { presignBatch } from "../presign.js";
import type { Docker } from "./docker.js";
import { retried } from "./retry.js";
import { readTar, writeTar } from "./tar.js";
import type { BatchRunner } from "./workflow.js";

/**
 * Runs each batch in its own sandbox container (NIC-843), as the review state machine runs a
 * Fargate task per batch on AWS: Lease → Presign → Review → Release on each provider in order,
 * moving on to the next on the same failures as on AWS (`wantsFallback`).
 *
 * The container gets only its batch: the runner writes the batch's URL set with local URLs
 * (`presignBatch`, with `LOCAL_BATCH_ORIGIN`), copies those objects into the container's own
 * volume before it starts, and copies back what it wrote once it stops. It has no socket, no
 * host path, no GitHub token, and only its provider's credential, on a network whose only other
 * member is the egress proxy.
 */

/** What the sandbox's local I/O treats as its batch's URLs (apps/sandbox `local-io.ts`). */
export const LOCAL_BATCH_ORIGIN = "https://batch.invalid";
/** Every sandbox's label. */
export const SANDBOX_LABEL = "lgtmoose.sandbox";
/** The runner that started a sandbox (NIC-1056). */
export const RUNNER_LABEL = "lgtmoose.runner";

/** The key a sandbox's refreshed sign-in is stored under, on those that may hand one back. */
export const REFRESH_LABEL = "lgtmoose.refresh";

type Log = (message: string, fields?: Record<string, unknown>) => void;

/** What cleaning up sandboxes needs. */
export interface CleanUpDeps {
  docker: Pick<Docker, "listByLabel" | "kill" | "getArchive" | "remove">;
  store: { putText(key: string, body: string): Promise<void> };
  log: Log;
}

/**
 * Cleans up after runners that have stopped: `recover` ends their executions, and their sandboxes
 * are removed. A refreshed sign-in one of those holds is copied out before `recover`, which frees
 * its credential's slot: the batch that takes the slot over then stores it (`refreshOnTakeOver`).
 * Each is killed before that, since one whose runner was killed still runs: it can't refresh the
 * sign-in after the copy, or use it once another batch does.
 * A sandbox that can't be copied from or removed never keeps `recover` from running.
 *
 * Theirs are the sandboxes labelled with a runner that isn't `live`. A sandbox with no runner
 * label was started before runners were labelled (NIC-1056), by a runner that has stopped since.
 * A live runner's are never removed, nor are `runnerId`'s, the caller's own: a runner takes a new
 * ID at each start, so they're the batches it's running now, even while a late heartbeat leaves
 * it out of `live`.
 */
export async function cleanUpStopped(
  deps: CleanUpDeps,
  runnerId: string,
  live: ReadonlySet<string>,
  recover: () => Promise<unknown>,
): Promise<void> {
  const { docker, log } = deps;
  const listed = await docker.listByLabel(`${SANDBOX_LABEL}=1`).catch((error: unknown) => {
    log("sandboxes not listed", { error: error instanceof Error ? error.message : String(error) });
    return [];
  });
  const stranded = listed.filter(({ labels }) => {
    const owner = labels[RUNNER_LABEL];
    return owner === undefined || (owner !== runnerId && !live.has(owner));
  });
  // One limit for them all: many slow copies mustn't hold up `recover`.
  const signal = AbortSignal.timeout(REFRESH_COPY_MS);
  await Promise.all(
    stranded.map(async ({ id, labels }) => {
      await docker.kill(id, signal).catch(() => undefined);
      await keepRefresh(deps, id, labels[REFRESH_LABEL], signal);
    }),
  );
  await recover();
  for (const { id } of stranded) await removeSandbox(deps, id);
}

/** Kills `runnerId`'s own sandboxes, as it stops. `dockerBatchRunner` then cleans each up. */
export async function killSandboxes(
  docker: Pick<Docker, "listByLabel" | "kill">,
  runnerId: string,
): Promise<void> {
  const own = await docker.listByLabel(`${RUNNER_LABEL}=${runnerId}`);
  await Promise.all(own.map(({ id }) => docker.kill(id)));
}

async function removeSandbox(
  deps: Pick<CleanUpDeps, "log"> & { docker: Pick<Docker, "remove"> },
  id: string,
) {
  await deps.docker.remove(id).catch((error: unknown) => {
    deps.log("sandbox not removed", {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/** How long copying refreshed sign-ins out may take, and the most one's archive may be. */
const REFRESH_COPY_MS = 5_000;
const MAX_REFRESH_ARCHIVE_BYTES = 64 * 1024;

/**
 * Stores the refreshed sign-in a sandbox left under `key`, if it left one, before the sandbox is
 * removed by force: with the refresh lost, the stored sign-in may be spent. Only a plain file of
 * that very name. Never throws, and logs only an error's name: its text could hold the sign-in.
 */
async function keepRefresh(
  deps: Pick<CleanUpDeps, "store" | "log"> & { docker: Pick<Docker, "getArchive"> },
  id: string,
  key: string | undefined,
  signal = AbortSignal.timeout(REFRESH_COPY_MS),
): Promise<void> {
  if (key === undefined) return;
  try {
    const name = localName(key);
    const limits = { maxBytes: MAX_REFRESH_ARCHIVE_BYTES, signal };
    const archive = await deps.docker.getArchive(id, `${BATCH_DIR}/${name}`, limits);
    if (archive === undefined) return;
    const file = readTar(archive, MAX_REFRESH_ARCHIVE_BYTES).get(name);
    if (file === undefined) return;
    await deps.store.putText(key, file.toString("utf8"));
    deps.log("refreshed sign-in copied out of a sandbox", { id });
  } catch (error) {
    deps.log("refreshed sign-in not copied out of a sandbox", {
      id,
      error: error instanceof Error ? error.name : "error",
    });
  }
}

/** Inside the container: the batch's volume, and the directory the sandbox reads and writes. */
const BATCH_MOUNT = "/batch";
const BATCH_DIR = `${BATCH_MOUNT}/io`;
/** The sandbox image's user (infra/sandbox/Dockerfile). */
const SANDBOX_UID = 10001;
/** The most the runner takes back from one container. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** One provider a batch can run on, in fallback order. */
export interface SandboxProvider {
  id: string;
  harness: string;
  auth: string;
  /** `default` for the harness's own model. */
  model: string;
  fastModel: string;
  /** The standard tier's thinking cap. Undefined keeps the model's own thinking. */
  thinkingTokens?: number;
  /** The fast tier's thinking cap. Undefined keeps the model's own thinking. */
  fastThinkingTokens?: number;
  /** Effort per tier (Claude Code's `--effort`, Codex's reasoning effort). Undefined: the harness's defaults. */
  effort?: ProviderConfig["effort"];
  /** The stored credential, with how many sandboxes may hold it at once. Undefined: none. */
  credential?: { secretId: string; limit: number };
  /** A personal provider that may run a ChatGPT sign-in: its refresh is handed back. */
  refresh?: boolean;
}

export interface DockerBatchDeps {
  docker: Pick<
    Docker,
    "createSandbox" | "putArchive" | "start" | "wait" | "kill" | "logs" | "getArchive" | "remove"
  >;
  store: {
    getText(key: string): Promise<string | undefined>;
    putText(key: string, body: string): Promise<void>;
    getObject(key: string): Promise<{ body: Buffer } | undefined>;
  };
  secrets: CredentialSecrets;
  /** The credential broker, without the per-deployment parts this fills in. */
  broker: Omit<BrokerDeps, "credentials" | "secrets">;
  /**
   * Whether an execution may still hold the credential slots it took: also for a while after it
   * was stopped, until its runner gives them back (`STOPPED_HOLD_MS`). Unset: only while it runs.
   */
  holdsSlots?: (executionArn: string) => Promise<boolean>;
  /** The reviewer's provider first, then the others (`providerChain`). */
  providers: readonly SandboxProvider[];
  /**
   * The verifier's chain (`roles.verifier`), models already the deep tier. Unset: `providers`,
   * so a runner that doesn't name one keeps the reviewer's.
   */
  verifierProviders?: readonly SandboxProvider[];
  image: string;
  network: string;
  /** The runner process starting the sandboxes: their `lgtmoose.runner` label (NIC-1056). */
  runnerId: string;
  /** The egress proxy, as sandboxes reach it on their network. */
  proxyUrl: string;
  timeoutMs: number;
  memoryBytes: number;
  cpus: number;
  /** How long a batch waits for a credential slot before it gives up on that provider. */
  leaseWaitMs: number;
  /**
   * PR authors' own credentials (NIC-1230), from the secrets directory
   * (`lgtmoose__person__<id>__<provider id>`): the personal providers in the order a batch tries
   * them, how long a batch waits for a slot on one before it moves on, and how long it waits
   * when every one is limited (`waitWhenLimited`). The broker's `personal` holds the slots.
   */
  personal?: {
    providers: readonly SandboxProvider[];
    /**
     * The verifier's personal chain, deep-tier models (NIC-1239): a verifier batch whose run
     * waits on its author (`person.waitWhenLimited`) runs on it, never on the shared providers.
     * Unset: `providers`.
     */
    verifierProviders?: readonly SandboxProvider[];
    leaseWaitMs: number;
    /** Between rounds when every personal credential is limited, and how many rounds at most. */
    limitedWaitMs?: number;
    limitedRounds?: number;
  };
  /** Aborted once this runner is stopping: no container starts, and no batch moves on. */
  stopping?: AbortSignal;
  /** Returns early once `stopping` is aborted. */
  sleep(ms: number): Promise<void>;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** How often a running sandbox's execution is looked at, to end the sandbox once it's stopped. */
export const WATCH_MS = 5_000;

/**
 * How long a stopped execution keeps its credential slots at most (NIC-2523). Its runner ends the
 * sandbox within seconds and gives the slot back, with the refreshed sign-in stored. If that
 * runner has died, another one does so (`cleanUpStopped`), by default within three minutes: its
 * heartbeat goes stale after two, and it's looked for every minute. Shorter than a batch waits
 * for a slot on an author's credential (5 minutes), so a hung runner doesn't cost it that wait.
 */
export const STOPPED_HOLD_MS = 4 * 60_000;

const isStopping = (deps: DockerBatchDeps): boolean => deps.stopping?.aborted === true;

/** The local URL for an artifact key, and the file name the sandbox finds it under. */
function localName(key: string): string {
  return encodeURIComponent(key);
}

/**
 * Whether the batch's execution still runs, in a runner that isn't stopping. One short database
 * error mustn't fail the batch or use up a provider (NIC-2500); a read that fails every time
 * throws, so it never counts as running.
 */
function stillRunning(
  deps: DockerBatchDeps,
  batch: { runId: string; index: number; executionArn: string },
): Promise<boolean> {
  if (isStopping(deps)) return Promise.resolve(false);
  const { runId, index, executionArn } = batch;
  return retried("execution status check", () => deps.broker.executionRunning(executionArn), {
    sleep: (ms) => deps.sleep(ms),
    log: (event, fields) => deps.log(event, fields),
    fields: { runId, index, executionArn },
  });
}

/**
 * Stores what a finished batch left, or gives its slot back, tried again after 10 and then 20
 * seconds, so a short database outage doesn't throw away work that's paid for (NIC-2528). `write`
 * may have landed before it failed, so it must be harmless to repeat: the stored ones write the
 * same bodies under the batch's own keys.
 */
function storing(
  deps: DockerBatchDeps,
  name: string,
  fields: Record<string, unknown>,
  write: () => Promise<void>,
): Promise<void> {
  return retried(name, write, {
    sleep: (ms) => deps.sleep(ms),
    log: (event, failed) => deps.log(event, failed),
    fields,
  });
}

/** Once one take has waited this long between tries, its later calls are tried once. */
const TAKE_RETRY_WAIT_MS = 2 * 60_000;

/**
 * The broker for taking one slot, with each database call tried again after a short error
 * (NIC-2502). The calls, not the whole take: a repeated write has the same body, which the store
 * knows as its own (`ifSame` in packages/db), so it can't take a second slot, or look for the
 * refresh a stopped batch left in the wrong place. A broker's own errors, such as
 * `CredentialBusyError`, are never tried again.
 * - Writes and deletes conditional on an ETag, or on there being no object, change nothing once
 *   another batch has written.
 * - `putText` writes this batch's own handoff, which nothing reads until the take is over.
 * - `delete` has no condition and may name another batch's handoff, so it's tried once.
 */
function takingBroker(
  deps: DockerBatchDeps,
  broker: BrokerDeps,
  fields: { runId: string; index: number; executionArn: string; providerId: string },
): BrokerDeps {
  let waited = 0;
  const again = <T>(call: string, step: () => Promise<T>): Promise<T> =>
    retried("credential slot call", step, {
      // A lease's time runs from the start of the take: many short errors mustn't use it up.
      attempts: waited >= TAKE_RETRY_WAIT_MS ? 1 : 3,
      sleep: (ms) => {
        waited += ms;
        return deps.sleep(ms);
      },
      // A failed query's message ends with its parameters: a lease, or a sealed handoff.
      log: (event, failed) =>
        deps.log(event, { ...failed, error: String(failed?.error).split("\nparams:")[0] }),
      fields: { ...fields, call },
    });
  const { store } = broker;
  const { putText } = store;
  return {
    ...broker,
    executionRunning: (arn) => again("executionRunning", () => broker.executionRunning(arn)),
    store: {
      ...store,
      getTagged: (key) => again("getTagged", () => store.getTagged(key)),
      createText: (key, body) => again("createText", () => store.createText(key, body)),
      replaceText: (key, body, etag) =>
        again("replaceText", () => store.replaceText(key, body, etag)),
      deleteIfMatch: (key, etag) => again("deleteIfMatch", () => store.deleteIfMatch(key, etag)),
      ...(putText === undefined
        ? {}
        : { putText: (key: string, body: string) => again("putText", () => putText(key, body)) }),
    },
  };
}

/** How long a batch waits between asks for a shared credential's slot, at least and at most. */
const LEASE_POLL_MS = { min: 20_000, max: 25_000 };

async function holdLease(
  deps: DockerBatchDeps,
  broker: BrokerDeps,
  provider: SandboxProvider,
  batch: { runId: string; index: number; executionArn: string },
): Promise<HeldLease | "stopped" | "busy"> {
  const started = Date.now();
  for (;;) {
    // Woken as the runner stops: the slot stays with its holder, whose refresh comes back to it.
    if (isStopping(deps)) return "stopped";
    try {
      const taking = takingBroker(deps, broker, { ...batch, providerId: provider.id });
      return await acquireLease(taking, { action: "acquire", providerId: provider.id, ...batch });
    } catch (error) {
      if (!(error instanceof CredentialBusyError)) throw error;
    }
    if (!(await stillRunning(deps, batch))) return "stopped";
    if (Date.now() - started >= deps.leaseWaitMs) return "busy";
    // Spread out, so batches that wait together don't all ask at once.
    const { min, max } = LEASE_POLL_MS;
    await deps.sleep(min + Math.floor(deps.broker.random() * (max - min)));
    // Stopped while it waited: taking a slot now would count it as started.
    if (!(await stillRunning(deps, batch))) return "stopped";
  }
}

/**
 * The batch's execution ended before its container was made, so none was, or the container was
 * cut short (`cutShort`), as this runner stops or the execution was stopped, and left no output.
 */
class ExecutionEndedError extends Error {
  constructor(readonly cutShort = false) {
    super("The execution has ended.");
  }
}

/**
 * Waits for a batch's container, and ends it soon after its execution is stopped (a newer push, a
 * closed pull request), as Step Functions stops the task on AWS. Only a status that was read and
 * isn't RUNNING ends it: after a failed read or kill it's looked at again. `ended` says whether
 * the execution was found stopped, also when waiting failed.
 */
async function waitWatched(
  deps: DockerBatchDeps,
  batch: { runId: string; index: number; executionArn: string },
  id: string,
): Promise<{ ended: boolean } & ({ code: number } | { failed: unknown })> {
  let ended = false;
  let looking = false;
  const look = async () => {
    if (looking) return;
    looking = true;
    try {
      if (!ended && (await deps.broker.executionRunning(batch.executionArn))) return;
      ended = true;
      await deps.docker.kill(id);
      deps.log("sandbox ended: its execution was stopped", {
        runId: batch.runId,
        index: batch.index,
      });
    } catch (error) {
      deps.log("stopped execution not looked for", {
        runId: batch.runId,
        index: batch.index,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      looking = false;
    }
  };
  const timer = setInterval(() => void look(), WATCH_MS);
  try {
    const code = await deps.docker.wait(id, deps.timeoutMs);
    return { ended, code };
  } catch (failed) {
    return { ended, failed };
  } finally {
    clearInterval(timer);
  }
}

/**
 * Runs one attempt's container and copies back what it wrote. Returns the batch output this
 * container wrote, or undefined when it wrote none (an earlier attempt's may still be stored). With
 * `handoffKey`, the container runs a PR author's own token (NIC-1230): the sealed handoff the
 * broker wrote is copied in with the batch's other objects, and the key goes in its environment.
 * The token itself is never in the container's environment, so `docker inspect` doesn't show it.
 * Throws `ExecutionEndedError` once the execution has ended or this runner is stopping, unless
 * the container had written its output.
 */
async function runContainer(
  deps: DockerBatchDeps,
  provider: SandboxProvider,
  batch: { runId: string; index: number; executionArn: string },
  handoffKey?: string,
): Promise<string | undefined> {
  const keys = runKeys(batch.runId);
  const personal = handoffKey !== undefined;
  const refresh = personal
    ? provider.refresh === true
    : provider.auth === "chatgpt-login" && provider.credential !== undefined;
  // A person's refresh has its own key, so a shared provider's release never reads it.
  const refreshKey = personal
    ? personRefreshKey(batch.runId, batch.index, provider.id)
    : keys.batchCredential(batch.index);
  // The URL set, as on AWS, with local URLs: each names one object of this batch only.
  const presigned = await presignBatch(
    {
      presign: async (_method, key) => `${LOCAL_BATCH_ORIGIN}/${localName(key)}`,
      putText: (key, body) => deps.store.putText(key, body),
    },
    {
      runId: batch.runId,
      index: batch.index,
      ...(refresh ? { credentialRefresh: true } : {}),
      ...(personal ? { handoff: true, providerId: provider.id } : {}),
    },
    0,
  );
  const urlsKey = keys.batchUrls(batch.index);
  const urls = JSON.parse((await deps.store.getText(urlsKey)) ?? "{}") as {
    transcripts?: Record<string, string>;
  };
  const inbound: [string, Buffer][] = [];
  for (const key of [
    urlsKey,
    keys.batchInput(batch.index),
    keys.checkout,
    ...(personal ? [handoffKeyOf(batch.runId, batch.index, provider.id)] : []),
  ]) {
    const object = await deps.store.getObject(key);
    if (object === undefined) throw new Error(`The batch's ${key} isn't in the artifact store.`);
    inbound.push([key, object.body]);
  }
  const owned = { mode: 0o600, uid: SANDBOX_UID, gid: SANDBOX_UID };
  const archive = writeTar([
    { name: "io", mode: 0o700, uid: SANDBOX_UID, gid: SANDBOX_UID },
    ...inbound.map(([key, body]) => ({ name: `io/${localName(key)}`, body, ...owned })),
  ]);

  const credential =
    provider.credential === undefined || personal
      ? undefined
      : await deps.secrets.read(provider.credential.secretId);
  // Only after the URLs are written: another runner that took this one for stopped ends the
  // execution, then reads them to record which batches never started (`recover`, NIC-2486).
  if (!(await stillRunning(deps, batch))) throw new ExecutionEndedError();
  const id = await deps.docker.createSandbox({
    image: deps.image,
    network: deps.network,
    name: `lgtmoose-sandbox-${batch.runId.slice(0, 24)}-${batch.index}-${randomBytes(3).toString("hex")}`,
    labels: {
      [SANDBOX_LABEL]: "1",
      [RUNNER_LABEL]: deps.runnerId,
      "lgtmoose.run": batch.runId,
      ...(refresh ? { [REFRESH_LABEL]: refreshKey } : {}),
    },
    batchPath: BATCH_MOUNT,
    memoryBytes: deps.memoryBytes,
    cpus: deps.cpus,
    env: {
      LGTMOOSE_PROVIDER: provider.id,
      LGTMOOSE_HARNESS: provider.harness,
      LGTMOOSE_AUTH: provider.auth,
      LGTMOOSE_MODEL: provider.model,
      LGTMOOSE_FAST_MODEL: provider.fastModel,
      ...(provider.thinkingTokens === undefined
        ? {}
        : { LGTMOOSE_THINKING_TOKENS: String(provider.thinkingTokens) }),
      ...(provider.fastThinkingTokens === undefined
        ? {}
        : { LGTMOOSE_FAST_THINKING_TOKENS: String(provider.fastThinkingTokens) }),
      ...effortEnv(provider),
      LGTMOOSE_BATCH_URLS: presigned.urls,
      LGTMOOSE_BATCH_DIR: BATCH_DIR,
      // This runner reads them. An older one doesn't ask, though it may start this image.
      LGTMOOSE_REQUEST_FIGURES: "1",
      HTTPS_PROXY: deps.proxyUrl,
      HOME: "/tmp",
      ...(credential === undefined ? {} : { LGTMOOSE_PROVIDER_CREDENTIAL: credential }),
      ...(handoffKey === undefined
        ? {}
        : { LGTMOOSE_CREDENTIAL_SOURCE: "handoff", LGTMOOSE_HANDOFF_KEY: handoffKey }),
    },
  });
  // Whether what it wrote was stored, a refreshed sign-in with it.
  let stored = false;
  try {
    await deps.docker.putArchive(id, BATCH_MOUNT, archive);
    if (isStopping(deps)) throw new ExecutionEndedError();
    await deps.docker.start(id);
    const waited = await waitWatched(deps, batch, id);
    if ("failed" in waited) {
      if (waited.ended) throw new ExecutionEndedError(true);
      throw waited.failed;
    }
    const { code, ended } = waited;
    if (code !== 0 && !ended) {
      deps.log("sandbox exited with an error", {
        runId: batch.runId,
        index: batch.index,
        providerId: provider.id,
        code,
        // The sandbox never prints a credential (apps/sandbox/src/index.ts).
        output: (await deps.docker.logs(id, 20)).slice(-2000),
      });
    }
    // What the sandbox was allowed to write, and nothing else: the output, its transcripts and,
    // for a ChatGPT sign-in, the refreshed auth.json.
    const writable = [
      keys.batchOutput(batch.index),
      ...Object.keys(urls.transcripts ?? {}).map((key) => keys.batchTranscript(batch.index, key)),
      ...(refresh ? [refreshKey] : []),
    ];
    const returned = await deps.docker.getArchive(id, BATCH_DIR);
    const files = returned === undefined ? new Map() : readTar(returned, MAX_OUTPUT_BYTES);
    // Tried together, so they wait 30 seconds at most however many there are: a stopped execution
    // keeps its slot for `STOPPED_HOLD_MS` only. The container, which has them too, stays until then.
    const fields = { runId: batch.runId, index: batch.index, providerId: provider.id };
    await storing(deps, "batch output write", fields, async () => {
      for (const key of writable) {
        const body = files.get(`io/${localName(key)}`) as Buffer | undefined;
        if (body !== undefined) await deps.store.putText(key, body.toString("utf8"));
      }
    });
    stored = true;
    // This container's own output, never an earlier attempt's still in the store: a container
    // that wrote none (a crash, an OOM kill) reads as no output (NIC-1467).
    const own = files.get(`io/${localName(keys.batchOutput(batch.index))}`) as Buffer | undefined;
    if (own === undefined && (ended || isStopping(deps))) throw new ExecutionEndedError(true);
    return own?.toString("utf8");
  } finally {
    // The release that follows stores it, while the lease is still held.
    if (refresh && !stored) await keepRefresh(deps, id, refreshKey);
    await removeSandbox(deps, id);
  }
}

/** The batch input's role, when the object is JSON. Anything else is a reviewer batch. */
function batchRole(input: string | undefined): string | undefined {
  if (input === undefined) return undefined;
  try {
    const role = (JSON.parse(input) as { role?: unknown }).role;
    return typeof role === "string" ? role : undefined;
  } catch {
    return undefined;
  }
}

/** A `BatchRunner` that runs batches in sandbox containers, with leases and fallback. */
export function dockerBatchRunner(deps: DockerBatchDeps): BatchRunner {
  const listed = [...deps.providers, ...(deps.verifierProviders ?? [])];
  const { holdsSlots } = deps;
  const broker: BrokerDeps = {
    ...deps.broker,
    ...(holdsSlots === undefined ? {} : { executionRunning: holdsSlots }),
    secrets: deps.secrets,
    credentials: Object.fromEntries(
      listed.flatMap((provider) =>
        provider.credential === undefined
          ? []
          : [
              [
                provider.id,
                {
                  secretId: provider.credential.secretId,
                  auth: provider.auth,
                  limit: provider.credential.limit,
                },
              ],
            ],
      ),
    ),
  };
  // An attempt's record holds the usage that a later attempt's output replaces.
  const putRecord = (batch: { runId: string; index: number }, key: string, body: string) =>
    storing(deps, "batch attempt write", { runId: batch.runId, index: batch.index }, () =>
      deps.store.putText(key, body),
    );
  const record = (
    batch: { runId: string; index: number },
    attempt: Omit<BatchAttempt, "at">,
  ): Promise<void> =>
    recordAttempt(
      (key, body) => putRecord(batch, key, body),
      batch.runId,
      batch.index,
      attempt,
      new Date(),
      (event, fields) => deps.log(event, fields),
    );
  return async (batch) => {
    const input = await deps.store.getText(runKeys(batch.runId).batchInput(batch.index));
    const verifier = batchRole(input) === "verifier";
    const providers = verifier ? (deps.verifierProviders ?? deps.providers) : deps.providers;
    // A PR author's own credentials first (NIC-1230), when the run names them and they're on.
    // The verifier spends them only for a run that waits on its author (`waitWhenLimited`,
    // `planVerification`), which never uses the shared providers; otherwise it uses its chain.
    if (
      batch.person !== undefined &&
      deps.personal !== undefined &&
      broker.personal !== undefined &&
      (!verifier || batch.person.waitWhenLimited === true)
    ) {
      const personal = verifier
        ? {
            ...deps.personal,
            providers: deps.personal.verifierProviders ?? deps.personal.providers,
          }
        : deps.personal;
      const done = await personalChain(deps, broker, personal, {
        ...batch,
        person: batch.person,
      });
      if (done === "waits on the author") {
        // The policy keeps the author's PRs off the shared providers: no output, and the post
        // step says the batch waits on their credentials (`authorOnly`), as on AWS. A verifier
        // batch leaves its findings unverified.
        deps.log(
          verifier
            ? "verification skipped: waiting on the author's credentials"
            : "batch not reviewed: waiting on the author's credentials",
          {
            runId: batch.runId,
            index: batch.index,
            userId: batch.person.userId,
          },
        );
        // What the post step reads to say so (`batchWaitedOnAuthor`), as `PersonalExhausted`
        // writes it on AWS. Not written: the batch reports its own error instead.
        try {
          await recordWaitedOnAuthor(
            (key, body) => deps.store.putText(key, body),
            batch.runId,
            batch.index,
            new Date(),
          );
        } catch (error) {
          deps.log("waiting on the author not recorded", {
            runId: batch.runId,
            index: batch.index,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      if (done === "failed on the author") {
        // Used, and failed for something other than a limit: no output and no record, so the
        // post step reports the batch failed. Never the shared providers.
        deps.log(
          verifier
            ? "verification failed on the author's credentials"
            : "batch failed on the author's credentials",
          { runId: batch.runId, index: batch.index, userId: batch.person.userId },
        );
        return;
      }
      if (done !== "fall back") return;
    }
    // After the personal providers' positions, as on AWS (`firstSharedPosition`).
    const firstShared = firstSharedPosition(deps.personal?.providers.length ?? 0);
    for (const [position, provider] of providers.entries()) {
      const last = position === providers.length - 1;
      const fields = { runId: batch.runId, index: batch.index, providerId: provider.id };
      const recordProvider = (
        outcome: BatchAttempt["outcome"],
        reason: string,
        usage?: BatchAttempt["usage"],
      ) =>
        record(batch, {
          position: firstShared + position,
          credential: { kind: "provider", providerId: provider.id },
          outcome,
          reason,
          ...(usage === undefined ? {} : { usage }),
        });
      let lease: HeldLease | undefined;
      if (provider.credential !== undefined) {
        const held = await holdLease(deps, broker, provider, {
          runId: batch.runId,
          index: batch.index,
          executionArn: batch.executionArn,
        });
        if (held === "stopped") return;
        if (held === "busy") {
          deps.log("no credential slot came free; trying the next provider", fields);
          await recordProvider(last ? "failed" : "fell_back", "busy");
          if (last) throw new Error(`No credential slot for ${provider.id}.`);
          continue;
        }
        lease = held;
      }
      let output: string | undefined;
      let failed: unknown;
      try {
        output = await runContainer(deps, provider, batch);
      } catch (error) {
        failed = error;
      } finally {
        if (lease !== undefined) {
          const held = lease;
          // Safe to repeat, also after a lost reply: a release looks at the slot afresh, and only
          // deletes the lease this batch took (NIC-2544).
          await storing(deps, "credential slot release", fields, () =>
            releaseLease(
              broker,
              {
                action: "release",
                providerId: provider.id,
                runId: batch.runId,
                index: batch.index,
                lease: held,
              },
              output,
            ),
          ).catch((error: unknown) => {
            deps.log("credential lease not given back", {
              ...fields,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
      if (failed !== undefined) {
        deps.log("sandbox attempt failed", {
          ...fields,
          error: failed instanceof Error ? failed.message : "unknown error",
        });
        if (failed instanceof ExecutionEndedError) return;
        await recordProvider(last ? "failed" : "fell_back", "attempt failed");
        if (last) throw failed;
        continue;
      }
      const { fallback, outcome, reason, usage } = attemptOutcome(output, !last);
      deps.log(fallback ? "batch falls back to the next provider" : "batch done on this provider", {
        ...fields,
        reason,
      });
      await recordProvider(outcome, reason, usage);
      if (!fallback) return;
    }
  };
}

/** How long the compose runner waits between asks for a slot on a person's credential. */
const PERSON_LEASE_POLL_MS = 20_000;
/**
 * A release that throws (a ChatGPT refresh that couldn't be stored, say) is tried this many
 * times, this long apart, as the state machine's release step is, while the lease is still held.
 */
const PERSON_RELEASE_ATTEMPTS = 5;
const PERSON_RELEASE_RETRY_MS = 5_000;
/** When every personal credential is limited: how long between rounds, and how many, as on AWS. */
export { PERSON_LIMITED_ROUNDS, PERSON_LIMITED_WAIT_MS };

/**
 * A batch's personal chain (NIC-1230), as the state machine's on AWS: each personal provider the
 * batch names, in order (`personAttempt`). When every one the author stored is limited and the
 * batch waits rather than move on (`waitWhenLimited`), it waits and tries them again, for at
 * most `limitedRounds` rounds; not when one of them was used and fell back for another reason,
 * which a wait won't fix. With `stayWhenLimited` (`whenLimited: "wait"`), only the first
 * credential the author has is used: a limit waits on it, and any other fallback ends the
 * round. One they stored nothing for is skipped. Without the wait, what's left goes to the shared
 * providers (`fall back`). A batch that waits (`waitWhenLimited`, set only by
 * `access.whenLimited` of `next-personal` or `wait`) never uses them: it ends unreviewed, as
 * waiting on its author (`waits on the author`) when theirs were only limited, busy, unusable
 * now or not stored, and as failed (`failed on the author`) when one was used and failed for
 * another reason (a crash, no usable output, an auth refusal), or when every lease step that
 * ran failed and nothing else waits on the author. With `onePass` (past prepare's wait cap,
 * `capPersonalBatches`), it doesn't wait: one pass, then the same ends. With `exhausted` (past
 * prepare's cap on personal chains), a batch that waits ends waiting on its author at once. With
 * `moveOnWhenLimited` (`whenLimited: "shared"`), a limit or any other fallback from a credential
 * goes to the shared providers at once. A run waits about one wait period at most: once a batch
 * has spent its rounds, the run's later batches don't wait (`personWaitCheck`), and end the same
 * way.
 */
async function personalChain(
  deps: DockerBatchDeps,
  broker: BrokerDeps,
  personal: NonNullable<DockerBatchDeps["personal"]>,
  batch: {
    runId: string;
    index: number;
    executionArn: string;
    person: {
      userId: number;
      providers?: readonly string[];
      waitWhenLimited?: boolean;
      stayWhenLimited?: boolean;
      moveOnWhenLimited?: boolean;
      extraTries?: number;
      onePass?: boolean;
      exhausted?: boolean;
    };
  },
): Promise<"done" | "fall back" | "waits on the author" | "failed on the author"> {
  // A batch from before personal providers names none: the personal Claude provider.
  const names = new Set(batch.person.providers ?? [LEGACY_PERSONAL_PROVIDER_ID]);
  const rounds = personal.limitedRounds ?? PERSON_LIMITED_ROUNDS;
  const strict = batch.person.waitWhenLimited === true;
  const stay = batch.person.stayWhenLimited === true;
  const end = (fellBack: boolean) => {
    if (!strict) return "fall back" as const;
    return fellBack ? ("failed on the author" as const) : ("waits on the author" as const);
  };
  // Past prepare's cap on personal chains: no room in the history for one, as on AWS.
  if (strict && batch.person.exhausted === true) return "waits on the author";
  for (let round = 0; round < rounds; round += 1) {
    let ran = false;
    let fellBack = false;
    // Not stored, or stored and not usable now: the batch waits on the author for it.
    let waits = false;
    let leaseFailed = false;
    // Of the round's extra tries, for an author with several accounts (`PersonBatch.extraTries`).
    let tries = 0;
    for (const [position, provider] of personal.providers.entries()) {
      if (!names.has(provider.id)) continue;
      // What may follow it, for the broker to judge a fallback by (`followsAttempt`).
      const follow = {
        shared: deps.providers.length > 0,
        later: personal.providers.slice(position + 1).map((later) => later.id),
        person: {
          providers: [...names],
          ...(batch.person.waitWhenLimited === undefined
            ? {}
            : { waitWhenLimited: batch.person.waitWhenLimited }),
          ...(batch.person.stayWhenLimited === undefined
            ? {}
            : { stayWhenLimited: batch.person.stayWhenLimited }),
          ...(batch.person.moveOnWhenLimited === undefined
            ? {}
            : { moveOnWhenLimited: batch.person.moveOnWhenLimited }),
          ...(batch.person.extraTries === undefined ? {} : { extraTries: batch.person.extraTries }),
        },
        round,
        rounds,
        fellBack,
      };
      const attempt = () =>
        personAttempt(deps, broker, personal, provider, position, batch, { ...follow, tries });
      let result = await attempt();
      // A limit or refusal with another of their accounts ready: that one, as on AWS (`Again`).
      while (typeof result === "object" && tries < (batch.person.extraTries ?? 0)) {
        tries += 1;
        result = await attempt();
      }
      if (typeof result === "object") result = result.again;
      if (result === "done") return "done";
      // `whenLimited: "wait"`: only the first credential the author has is used. Any other
      // outcome from it ends the round, never the next personal one.
      if (result === "fell back") {
        fellBack = true;
        if (stay) return end(true);
      }
      if (result === "unusable" && stay) return end(false);
      if (result === "unusable" || result === "none") waits = true;
      // The lease step failed: on to the next, as on AWS (`LeaseFailed`). Under "wait", which
      // uses only the first the author has, the round ends there.
      if (result === "lease failed") {
        leaseFailed = true;
        if (stay) return end(!waits);
      }
      // `whenLimited: "shared"`: a limit, a refusal or a stored credential not usable now goes to
      // the shared providers at once, as on AWS (`movingOn`).
      if (
        (result === "limited" || result === "fell back" || result === "unusable") &&
        batch.person.moveOnWhenLimited === true
      ) {
        return "fall back";
      }
      if (result === "limited") {
        ran = true;
        // Wait on this one, not the next.
        if (stay) break;
      }
    }
    // One that fell back for something other than a limit won't do better after a wait. When
    // every lease step that ran failed and nothing else waits on the author, the batch failed.
    if (!strict || !ran || fellBack) return end(fellBack || (leaseFailed && !ran && !waits));
    // Past the wait cap: one pass, then it ends waiting on its author, as on AWS.
    if (batch.person.onePass === true) break;
    // No wait after the last round, or once the run waited them out: it ends waiting on its
    // author, as on AWS.
    const check = await personWaitCheck(broker, {
      action: "wait-check",
      userId: batch.person.userId,
      providers: [...names],
      runId: batch.runId,
      index: batch.index,
      round,
      rounds,
    }).catch(() => ({ wait: round < rounds - 1 }));
    if (!check.wait) break;
    if (!(await stillRunning(deps, batch))) return "done";
    deps.log("every personal credential is limited; waiting for a slot", {
      runId: batch.runId,
      index: batch.index,
      userId: batch.person.userId,
    });
    await deps.sleep(personal.limitedWaitMs ?? PERSON_LIMITED_WAIT_MS);
  }
  return end(false);
}

/**
 * One batch on its PR author's own credential for one personal provider (NIC-1230), as the
 * state machine's personal attempt on AWS: the broker takes a lease and seals the credential
 * into the batch's handoff (or says there's none), the container reads and deletes it, and
 * release says whether to move on. A slot that stays busy past `leaseWaitMs` is recorded and
 * counts as limited. A container that fails moves on too (its lease is given back first).
 * `none`: the author stored nothing for it; `limited`: it hit a limit or stayed busy;
 * `unusable`: stored, but not usable now (cooling down after an auth refusal, unreadable);
 * `fell back`: it was used and moved on for another reason (no usable output, a failed task);
 * `lease failed`: the broker's lease step itself failed, so nothing was used;
 * `{ again }`: `limited` or `fell back`, with another of the author's accounts ready to try.
 */
async function personAttempt(
  deps: DockerBatchDeps,
  broker: BrokerDeps,
  personal: NonNullable<DockerBatchDeps["personal"]>,
  provider: SandboxProvider,
  position: number,
  batch: {
    runId: string;
    index: number;
    executionArn: string;
    person: { userId: number; stayWhenLimited?: boolean; moveOnWhenLimited?: boolean };
  },
  follow: ReleasePersonEvent["follow"],
): Promise<
  | "done"
  | "limited"
  | "unusable"
  | "fell back"
  | "none"
  | "lease failed"
  | { again: "limited" | "fell back" }
> {
  const ref = {
    userId: batch.person.userId,
    providerId: provider.id,
    position,
    runId: batch.runId,
    index: batch.index,
  };
  const started = Date.now();
  let lease: Awaited<ReturnType<typeof acquirePersonLease>> | undefined;
  for (;;) {
    // As in `holdLease`.
    if (isStopping(deps)) return "done";
    try {
      const { runId, index, executionArn } = batch;
      const taking = takingBroker(deps, broker, {
        runId,
        index,
        executionArn,
        providerId: provider.id,
      });
      lease = await acquirePersonLease(taking, {
        action: "acquire-person",
        ...ref,
        executionArn: batch.executionArn,
      });
      break;
    } catch (error) {
      if (!(error instanceof CredentialBusyError)) {
        deps.log("personal credential not used", {
          ...ref,
          error: error instanceof Error ? error.message : "unknown error",
        });
        return "lease failed";
      }
    }
    if (!(await stillRunning(deps, batch))) return "done";
    if (Date.now() - started >= personal.leaseWaitMs) {
      await skipPerson(broker, { action: "skip-person", ...ref, reason: "busy" });
      return "limited";
    }
    await deps.sleep(PERSON_LEASE_POLL_MS);
    // As in `holdLease`.
    if (!(await stillRunning(deps, batch))) return "done";
  }
  if ("none" in lease) {
    if (lease.limited) return "limited";
    // Stored but not usable now: "wait" doesn't try the next, and a strict batch waits on it;
    // under "shared" it goes to the shared providers (`personalChain`).
    return lease.stored ? "unusable" : "none";
  }
  const held = {
    slot: lease.slot,
    holder: lease.holder,
    ...(lease.versionId === undefined ? {} : { versionId: lease.versionId }),
  };
  let output: string | undefined;
  let failed = false;
  let ended = false;
  let cutShort = false;
  try {
    if (lease.handoffKey === undefined)
      throw new Error("The runner seals with a key: none came back.");
    output = await runContainer(deps, provider, batch, lease.handoffKey);
  } catch (error) {
    failed = true;
    ended = error instanceof ExecutionEndedError;
    cutShort = error instanceof ExecutionEndedError && error.cutShort;
    deps.log("sandbox attempt failed", {
      ...ref,
      credential: "person",
      error: error instanceof Error ? error.message : "unknown error",
    });
  }
  // A release's only `putText` is the attempt's record, once the slot is given back.
  const { putText } = broker.store;
  const releasing: BrokerDeps =
    putText === undefined
      ? broker
      : {
          ...broker,
          store: {
            ...broker.store,
            putText: (key, body) =>
              storing(deps, "batch attempt write", ref, () => putText(key, body)),
          },
        };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const released = await releasePersonLease(
        releasing,
        {
          action: "release-person",
          ...ref,
          lease: held,
          // Cut short: recorded as moved on, which counts as no record would.
          ...(cutShort || (ended && isStopping(deps)) ? {} : { follow }),
          ...(failed ? { failed: true } : {}),
        },
        output,
      );
      const { fallback, limited } = released;
      if (ended) return "done";
      // Nothing followed its fallback (`followsAttempt`): it failed there, as a fallback that
      // ends the chain does, never as a review.
      if (!fallback) return released.failed === true ? "fell back" : "done";
      const outcome = limited ? "limited" : "fell back";
      return released.again === true ? { again: outcome } : outcome;
    } catch (error) {
      deps.log("personal credential lease not given back", {
        ...ref,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      // Unknown: another credential reviews it rather than leave the batch without one. One that
      // judged a limit before failing stays a limit, as on AWS.
      if (attempt >= PERSON_RELEASE_ATTEMPTS)
        return error instanceof Error && error.name === PERSON_RELEASE_LIMITED
          ? "limited"
          : "fell back";
      await deps.sleep(PERSON_RELEASE_RETRY_MS);
    }
  }
}
