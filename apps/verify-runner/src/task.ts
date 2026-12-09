// The verify runner's parts of a verify run's task (NIC-1357, NIC-1358). A run's task has three
// containers on one localhost: fetch and the executor, both this image, and the app, in the
// repository's base image. The verify workflow gives fetch two presigned GETs and the executor
// one presigned PUT, in LGTMOOSE_VERIFY_URLS, and the app nothing. `LGTMOOSE_VERIFY_PART` (set in
// the task definition) says which part a container is.
//
// - fetch downloads the input to a volume only the executor also mounts, unpacks the checkout
//   into /work, and writes the app's start script beside it (app-container.ts), then exits.
// - the executor runs `main.js` on the input, watching the app container rather than starting
//   the app, and uploads the result.
//
// Neither clones nor holds an AWS credential: the task role has no permissions.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { APP_DIR, APP_FILES, startScript } from "./app-container.js";
import { RunnerInputSchema } from "./input.js";

const presigned = z.url({ protocol: /^https?$/ });

/** Fetch's presigned URLs, as the presign Lambda's `verify-run` action writes them. */
export const fetchUrlsSchema = z.strictObject({ checkout: presigned, input: presigned });

/** The executor's presigned URL. */
export const executorUrlsSchema = z.strictObject({ result: presigned });

/** Where the parts put things: /work, /verify-input and each container's /tmp are volumes. */
export interface TaskPaths {
  /** The input's `checkoutDir`. */
  checkout: string;
  archive: string;
  /** On a volume the app container doesn't mount. */
  input: string;
  /** The app container's directory: its start script, log and exit status. */
  app: string;
  result: string;
}

export const TASK_PATHS: TaskPaths = {
  checkout: "/work/checkout",
  archive: "/work/checkout.tar.gz",
  input: "/verify-input/input.json",
  app: APP_DIR,
  result: "/tmp/verify-run/out/result.json",
};

/** As main.js refuses a bigger input. */
const MAX_INPUT_BYTES = 4 * 1024 * 1024;

export interface TaskDeps {
  fetch: typeof fetch;
  /** Extracts a gzip tarball into `dir`, which it creates. */
  extract(archive: string, dir: string): Promise<void>;
  /** Runs `main.js <input> <result>`, watching the app in `appDir`, and resolves with its exit code. */
  runRunner(input: string, result: string, appDir: string): Promise<number>;
  paths: TaskPaths;
  log(message: string): void;
}

/** The URL's path only: the query string is the signature. */
function where(url: string): string {
  return new URL(url).pathname;
}

async function get(deps: TaskDeps, url: string): Promise<Response> {
  const response = await deps.fetch(url);
  if (!response.ok) throw new Error(`GET ${where(url)} failed with HTTP ${response.status}.`);
  return response;
}

/**
 * Fetch: the input, the checkout and the app's start script. A checkout that can't be fetched
 * or unpacked isn't fatal, nor is an input the runner will refuse: the app container then fails
 * to start, and the executor writes a `blocked` result (`checkout_missing`, `input_invalid`),
 * which is uploaded like any other. Only an input that can't be fetched fails it, and then
 * nothing else in the task starts.
 */
export async function runFetch(deps: TaskDeps, rawUrls: string): Promise<number> {
  const urls = fetchUrlsSchema.parse(JSON.parse(rawUrls));
  const { paths } = deps;
  await mkdir(dirname(paths.input), { recursive: true });
  await mkdir(paths.app, { recursive: true });

  const input = await get(deps, urls.input);
  const text = await input.text();
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new Error("The input is too large.");
  await writeFile(paths.input, text, { mode: 0o600 });

  let parsed: ReturnType<typeof RunnerInputSchema.safeParse> | undefined;
  try {
    parsed = RunnerInputSchema.safeParse(JSON.parse(text));
  } catch {
    parsed = undefined;
  }
  if (parsed?.success === true) {
    await writeFile(join(paths.app, APP_FILES.script), startScript(parsed.data), { mode: 0o644 });
  } else deps.log("the input isn't valid: the executor blocks the run");

  try {
    const download = await get(deps, urls.checkout);
    if (download.body === null) throw new Error("The checkout download has no body.");
    await pipeline(
      Readable.fromWeb(download.body as WebReadableStream<Uint8Array>),
      createWriteStream(paths.archive, { mode: 0o600 }),
    );
    await deps.extract(paths.archive, paths.checkout);
  } catch (error) {
    deps.log(`checkout not unpacked: ${error instanceof Error ? error.message : "unknown error"}`);
    await rm(paths.checkout, { recursive: true, force: true });
  } finally {
    await rm(paths.archive, { force: true });
  }
  return 0;
}

/**
 * The executor: runs the runner on the input fetch wrote, and uploads its result. Returns the
 * runner's exit code, or 1 when there was no result to upload.
 */
export async function runExecutor(deps: TaskDeps, rawUrls: string): Promise<number> {
  const urls = executorUrlsSchema.parse(JSON.parse(rawUrls));
  const { paths } = deps;
  await mkdir(dirname(paths.result), { recursive: true });
  const code = await deps.runRunner(paths.input, paths.result, paths.app);
  let result: string;
  try {
    result = await readFile(paths.result, "utf8");
  } catch {
    deps.log(`no result to upload (the runner exited ${code})`);
    return 1;
  }
  const put = await deps.fetch(urls.result, {
    method: "PUT",
    body: result,
    headers: { "content-type": "application/json" },
  });
  if (!put.ok) throw new Error(`PUT ${where(urls.result)} failed with HTTP ${put.status}.`);
  deps.log(`result uploaded (the runner exited ${code})`);
  return code;
}

function extract(archive: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    mkdir(dir, { recursive: true }).then(() => {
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

function runRunner(input: string, result: string, appDir: string): Promise<number> {
  const main = join(dirname(fileURLToPath(import.meta.url)), "main.js");
  // The URL stays with this process: the runner never gets it.
  const env: NodeJS.ProcessEnv = { ...process.env, LGTMOOSE_VERIFY_APP_DIR: appDir };
  delete env.LGTMOOSE_VERIFY_URLS;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [main, input, result], { stdio: "inherit", env });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const urls = process.env.LGTMOOSE_VERIFY_URLS ?? "";
  delete process.env.LGTMOOSE_VERIFY_URLS;
  const part = process.env.LGTMOOSE_VERIFY_PART;
  // A stop signal reaches the runner too (tini sends it to the process group): it writes a
  // stopped result, which this process still uploads.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});
  const log = (line: string) => process.stderr.write(`verify-runner ${part ?? "task"}: ${line}\n`);
  const deps: TaskDeps = { fetch, extract, runRunner, paths: TASK_PATHS, log };
  const parts = { fetch: runFetch, executor: runExecutor };
  const run =
    part === "fetch" || part === "executor"
      ? parts[part](deps, urls)
      : Promise.reject(new Error("LGTMOOSE_VERIFY_PART is fetch or executor."));
  run.then(
    (code) => process.exit(code),
    (error: unknown) => {
      // The kind only: a URL's signature mustn't reach the log.
      log(`failed (${error instanceof Error ? error.name : "unknown error"})`);
      process.exit(1);
    },
  );
}
