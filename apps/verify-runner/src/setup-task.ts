// The verify runner's parts of a verify run's setup task (NIC-1382): setup-fetch and carrier,
// beside setup-container.ts, which says what the task is. `LGTMOOSE_VERIFY_PART` (set in the
// task definition) says which part a container is; task.ts starts it.
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname } from "node:path";
import { createGzip } from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { z } from "zod";
import {
  MAX_SNAPSHOT_BYTES,
  SETUP_EXIT,
  SETUP_PACKED,
  SETUP_PATHS,
  SetupInputSchema,
  setupScript,
  setupSucceeded,
} from "./setup-container.js";

const presigned = z.url({ protocol: /^https?$/ });

/** setup-fetch's presigned GETs: the run's checkout and its setup input. Nothing else. */
export const setupFetchUrlsSchema = z.strictObject({ checkout: presigned, setup: presigned });

/** The carrier's presigned PUT, for the packed /work. */
export const carrierUrlsSchema = z.strictObject({ work: presigned });

/** Where the setup task's parts put things. /work and each container's /tmp are volumes. */
export interface SetupTaskPaths {
  /** The directory the packed parts are under: /work. */
  work: string;
  checkout: string;
  home: string;
  dir: string;
  script: string;
  exit: string;
  /** The checkout's download, removed once it's unpacked. */
  archive: string;
  /** The packed /work, on the carrier's own /tmp volume. */
  snapshot: string;
}

export const SETUP_TASK_PATHS: SetupTaskPaths = {
  work: "/work",
  checkout: SETUP_PATHS.checkout,
  home: SETUP_PATHS.home,
  dir: SETUP_PATHS.dir,
  script: SETUP_PATHS.script,
  exit: SETUP_PATHS.exit,
  archive: "/work/checkout.tar.gz",
  snapshot: "/tmp/verify-setup/work.tar.gz",
};

/** The setup input holds at most 20 commands of 2000 characters. */
const MAX_SETUP_INPUT_BYTES = 256 * 1024;

export interface SetupTaskDeps {
  fetch: typeof fetch;
  /** Extracts a gzip tarball into `dir`, which it creates. */
  extract(archive: string, dir: string): Promise<void>;
  /**
   * Packs `entries` of `dir` into a gzip tarball at `archive`, never following a symlink, and
   * resolves with its size; or with undefined, writing no more, as soon as it passes `maxBytes`.
   */
  pack(
    dir: string,
    entries: readonly string[],
    archive: string,
    maxBytes: number,
  ): Promise<number | undefined>;
  /** PUTs `bytes` bytes of `file` to `url`, with a Content-Length, as S3 wants for a PUT. */
  upload(url: string, file: string, bytes: number): Promise<void>;
  paths: SetupTaskPaths;
  /** The most bytes the packed /work may take. */
  maxSnapshotBytes: number;
  log(message: string): void;
}

/** The URL's path only: the query string is the signature. */
function where(url: string): string {
  return new URL(url).pathname;
}

async function get(deps: SetupTaskDeps, url: string): Promise<Response> {
  const response = await deps.fetch(url);
  if (!response.ok) throw new Error(`GET ${where(url)} failed with HTTP ${response.status}.`);
  return response;
}

/**
 * setup-fetch: the setup input and the checkout, then the setup script. Unlike the run's fetch,
 * any failure fails it, so setup never starts, and neither does the carrier: there's nothing to
 * set up.
 */
export async function runSetupFetch(deps: SetupTaskDeps, rawUrls: string): Promise<number> {
  const urls = setupFetchUrlsSchema.parse(JSON.parse(rawUrls));
  const { paths } = deps;
  await mkdir(paths.dir, { recursive: true });
  await mkdir(paths.home, { recursive: true, mode: 0o700 });

  const text = await (await get(deps, urls.setup)).text();
  if (Buffer.byteLength(text) > MAX_SETUP_INPUT_BYTES) {
    throw new Error("The setup input is too large.");
  }
  const input = SetupInputSchema.safeParse(JSON.parse(text));
  // The issues' paths only: never a command.
  if (!input.success) {
    throw new Error(
      `The setup input isn't valid at ${input.error.issues.map((issue) => issue.path.join(".")).join(", ")}.`,
    );
  }

  try {
    const download = await get(deps, urls.checkout);
    if (download.body === null) throw new Error("The checkout download has no body.");
    await pipeline(
      Readable.fromWeb(download.body as WebReadableStream<Uint8Array>),
      createWriteStream(paths.archive, { mode: 0o600 }),
    );
    await deps.extract(paths.archive, paths.checkout);
  } finally {
    await rm(paths.archive, { force: true });
  }
  await writeFile(paths.script, setupScript(input.data, paths.checkout), { mode: 0o600 });
  deps.log(`ready: ${input.data.commands.length} setup commands`);
  return 0;
}

/**
 * The carrier, once setup has stopped: when setup succeeded, packs the checkout and home from
 * /work, and uploads them with its presigned PUT unless they pass `maxSnapshotBytes`, which it
 * counts as the pack is written and stops at (NIC-1870). Returns one of `SETUP_EXIT`, which tells
 * the workflow why there's no snapshot; it throws (exit 1) on its own failure, a disk that fills
 * before the cap included.
 */
export async function runCarrier(deps: SetupTaskDeps, rawUrls: string): Promise<number> {
  const urls = carrierUrlsSchema.parse(JSON.parse(rawUrls));
  const { paths } = deps;
  const exit = await readFile(paths.exit, "utf8").catch(() => undefined);
  if (!setupSucceeded(exit)) {
    deps.log("setup didn't succeed: nothing uploaded");
    return SETUP_EXIT.setupFailed;
  }
  await mkdir(dirname(paths.snapshot), { recursive: true });
  try {
    const size = await deps.pack(paths.work, SETUP_PACKED, paths.snapshot, deps.maxSnapshotBytes);
    if (size === undefined) {
      deps.log(`/work packs to more than ${deps.maxSnapshotBytes} bytes: nothing uploaded`);
      return SETUP_EXIT.tooLarge;
    }
    await deps.upload(urls.work, paths.snapshot, size);
    deps.log(`uploaded ${size} bytes`);
    return SETUP_EXIT.uploaded;
  } finally {
    await rm(paths.snapshot, { force: true });
  }
}

/** The pack passed its cap: what's written so far is thrown away. */
class PackTooLarge extends Error {}

async function pack(
  dir: string,
  entries: readonly string[],
  archive: string,
  maxBytes: number,
): Promise<number | undefined> {
  // No -h: a symlink setup left is packed as a link, never followed. tar writes the archive to
  // its stdout, and the bytes are counted as they're compressed and written.
  const child = spawn("tar", ["-cf", "-", "-C", dir, "--", ...entries], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  let bytes = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(new PackTooLarge());
      else done(null, chunk);
    },
  });
  try {
    await pipeline(
      child.stdout,
      createGzip(),
      counted,
      createWriteStream(archive, { mode: 0o600 }),
    );
  } catch (error) {
    child.kill();
    await exited.catch(() => undefined);
    if (error instanceof PackTooLarge) return undefined;
    throw error;
  }
  const code = await exited;
  if (code !== 0) throw new Error(`tar exited with ${code}.`);
  return bytes;
}

function upload(url: string, file: string, bytes: number): Promise<void> {
  const target = new URL(url);
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      target,
      {
        method: "PUT",
        headers: { "content-length": String(bytes), "content-type": "application/gzip" },
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) resolve();
          else reject(new Error(`PUT ${target.pathname} failed with HTTP ${status}.`));
        });
        response.on("error", reject);
      },
    );
    req.on("error", reject);
    pipeline(createReadStream(file), req).catch(reject);
  });
}

/** The setup parts' own dependencies, beside the extract task.ts shares with the run's fetch. */
export function setupTaskDeps(
  extract: SetupTaskDeps["extract"],
  log: SetupTaskDeps["log"],
): SetupTaskDeps {
  return {
    fetch,
    extract,
    pack,
    upload,
    paths: SETUP_TASK_PATHS,
    maxSnapshotBytes: MAX_SNAPSHOT_BYTES,
    log,
  };
}

/** Exported for tests: the real pack and upload. */
export const setupTaskIo = { pack, upload };
