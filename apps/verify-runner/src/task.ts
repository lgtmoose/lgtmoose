// The verify runner as a Fargate task (NIC-1357): the verify workflow gives it three presigned
// URLs in LGTMOOSE_VERIFY_URLS and nothing else. It downloads the head commit's checkout and the
// input, runs `main.js` on them, and uploads the result. It never clones and holds no AWS
// credential: its task role has no permissions.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** The presigned URLs, as the presign Lambda's `verify-run` action writes them. */
export const taskUrlsSchema = z.strictObject({
  checkout: z.url({ protocol: /^https?$/ }),
  input: z.url({ protocol: /^https?$/ }),
  result: z.url({ protocol: /^https?$/ }),
});

export type TaskUrls = z.infer<typeof taskUrlsSchema>;

/** Where the task puts things: /work and /tmp are its writable volumes. */
export interface TaskPaths {
  /** The input's `checkoutDir`. */
  checkout: string;
  archive: string;
  input: string;
  result: string;
}

export const TASK_PATHS: TaskPaths = {
  checkout: "/work/checkout",
  archive: "/work/checkout.tar.gz",
  input: "/tmp/verify-run/input.json",
  result: "/tmp/verify-run/out/result.json",
};

/** As main.js refuses a bigger input. */
const MAX_INPUT_BYTES = 4 * 1024 * 1024;

export interface TaskDeps {
  fetch: typeof fetch;
  /** Extracts a gzip tarball into `dir`, which it creates. */
  extract(archive: string, dir: string): Promise<void>;
  /** Runs `main.js <input> <result>` and resolves with its exit code. */
  runRunner(input: string, result: string): Promise<number>;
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
 * One verify run. A checkout that can't be fetched or unpacked isn't fatal: the runner then
 * finds no checkout and writes a `blocked` result (`checkout_missing`), which is uploaded like
 * any other. Returns the runner's exit code, or 1 when there was no result to upload.
 */
export async function runTask(deps: TaskDeps, rawUrls: string): Promise<number> {
  const urls = taskUrlsSchema.parse(JSON.parse(rawUrls));
  const { paths } = deps;
  await mkdir(dirname(paths.input), { recursive: true });
  await mkdir(dirname(paths.result), { recursive: true });

  const input = await get(deps, urls.input);
  const text = await input.text();
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new Error("The input is too large.");
  await writeFile(paths.input, text, { mode: 0o600 });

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

  const code = await deps.runRunner(paths.input, paths.result);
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

function runRunner(input: string, result: string): Promise<number> {
  const main = join(dirname(fileURLToPath(import.meta.url)), "main.js");
  // The URLs stay with this process: the runner, and the app it starts, never get them.
  const env = { ...process.env };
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
  // A stop signal reaches the runner too (tini sends it to the process group): it writes a
  // stopped result, which this process still uploads.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});
  const log = (line: string) => process.stderr.write(`verify-runner task: ${line}\n`);
  runTask({ fetch, extract, runRunner, paths: TASK_PATHS, log }, urls).then(
    (code) => process.exit(code),
    (error: unknown) => {
      // The kind only: a URL's signature mustn't reach the log.
      log(`failed (${error instanceof Error ? error.name : "unknown error"})`);
      process.exit(1);
    },
  );
}
