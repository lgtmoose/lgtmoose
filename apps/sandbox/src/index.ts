import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { Harness } from "@lgtmoose/harness";
import { KMSClient } from "@aws-sdk/client-kms";
import { runSandboxBatch } from "./batch.js";
import { keyHandoffOpener, kmsByoHandoffOpener, kmsHandoffOpener } from "./handoff.js";
import { dropSymlinks } from "./checkout.js";
import { byoHarnessEnv, credentialEnv, harnessEnv, personalHarnessEnv } from "./credential.js";
import { readSandboxEnv } from "./env.js";
import { buildHarness, withTuning } from "./harness.js";
import { localBatchFetch } from "./local-io.js";

/** Writable volumes on the task; the root filesystem is read-only. */
const WORK = "/work";
const TMP = "/tmp";

function extract(archive: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    void mkdir(dir, { recursive: true }).then(() => {
      const child = spawn("tar", ["-xzf", archive, "-C", dir, "--no-same-owner"], {
        stdio: ["ignore", "ignore", "inherit"],
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`tar exited with ${code}.`)),
      );
    }, reject);
  });
}

function log(message: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ message, ...fields })}\n`);
}

/**
 * Entry point of the sandbox task: runs the reviewer on one batch (see `runSandboxBatch`). It
 * never prints a credential or a presigned URL's signature.
 */
async function main(): Promise<void> {
  const env = readSandboxEnv(process.env);
  if ("missing" in env) {
    throw new Error(`Missing environment variables: ${env.missing.join(", ")}`);
  }
  // A PR author's own token (NIC-1230) comes through the batch's sealed handoff; it's never in
  // the task's environment. On AWS the task role decrypts it with KMS. Under docker compose the
  // runner gives the container an AES key, which leaves the environment at once.
  const handoffKey = process.env.LGTMOOSE_HANDOFF_KEY?.trim();
  delete process.env.LGTMOOSE_HANDOFF_KEY;
  const personal = env.credentialSource === "handoff";
  const byo = env.byoHandoff === true;
  if (personal && byo) {
    throw new Error("A sandbox task cannot use both personal and BYO handoffs.");
  }
  // Which auth method a person's credential uses comes with it, in the handoff: the task only
  // names the harness and the personal provider (`LGTMOOSE_PROVIDER`).
  // Either opener refuses to start without `LGTMOOSE_PROVIDER`.
  let handoff: ReturnType<typeof keyHandoffOpener> | undefined;
  if (personal) {
    const providerId = process.env.LGTMOOSE_PROVIDER;
    handoff =
      handoffKey === undefined || handoffKey === ""
        ? kmsHandoffOpener(new KMSClient({}), providerId)
        : keyHandoffOpener(handoffKey, providerId);
  }
  let byoHandoff: ReturnType<typeof kmsByoHandoffOpener> | undefined;
  if (byo) {
    byoHandoff = kmsByoHandoffOpener(new KMSClient({}), env.providerId);
  }
  // When `byo` is enabled, `urls.handoff` is optional: BYO runs carry a sealed handoff while
  // shared Cloud pool runs use the task's configured pool credential.
  const providerVars =
    personal || byo
      ? undefined
      : harnessEnv(
          process.env,
          credentialEnv(env.harness, env.auth, process.env.LGTMOOSE_PROVIDER_CREDENTIAL),
        );
  // docker compose: the batch's objects are files in the container, not presigned URLs.
  const localDir = process.env.LGTMOOSE_BATCH_DIR?.trim();
  await runSandboxBatch(
    {
      fetch: localDir === undefined || localDir === "" ? fetch : localBatchFetch(localDir),
      writeFile: (path, body) =>
        pipeline(Readable.fromWeb(body as WebReadableStream<Uint8Array>), createWriteStream(path)),
      extract,
      dropSymlinks,
      ...(handoff === undefined ? {} : { handoff }),
      ...(byoHandoff === undefined ? {} : { byoHandoff }),
      harness: (transcripts, onAuthRefreshed, handedOver, tuning, byoHandedOver): Harness => {
        // Only the CLI's own environment ever holds the handed-over credential, stripped of task
        // role AWS vars so the CLI cannot decrypt other batches or touch LGTMoose AWS resources.
        let harnessVars: Record<string, string>;
        if (personal) {
          harnessVars = personalHarnessEnv(process.env, env.harness, handedOver);
        } else if (byoHandedOver !== undefined) {
          harnessVars = byoHarnessEnv(process.env, env.harness, byoHandedOver, env.profiles);
        } else {
          harnessVars =
            providerVars ??
            harnessEnv(
              process.env,
              credentialEnv(env.harness, env.auth, process.env.LGTMOOSE_PROVIDER_CREDENTIAL),
            );
        }
        return buildHarness(
          withTuning(env, tuning),
          harnessVars,
          transcripts,
          onAuthRefreshed,
          TMP,
        );
      },
      workDir: WORK,
      providerId: env.providerId,
      ...(env.model === undefined ? {} : { model: env.model }),
      ...(env.fastModel === undefined ? {} : { fastModel: env.fastModel }),
      ...(env.profiles === undefined ? {} : { profiles: env.profiles }),
      ...(env.thinkingTokens === undefined ? {} : { thinkingTokens: env.thinkingTokens }),
      ...(env.fastThinkingTokens === undefined
        ? {}
        : { fastThinkingTokens: env.fastThinkingTokens }),
      ...(env.requestFigures === undefined ? {} : { requestFigures: env.requestFigures }),
      log,
    },
    env.batchUrls,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
