import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runExecutor, runFetch, type TaskDeps } from "./task.js";

const URLS = {
  checkout: "https://bucket.s3.example/runs/r/checkout.tar.gz?X-Amz-Signature=a",
  input: "https://bucket.s3.example/runs/r/verify-input.json?X-Amz-Signature=b",
  result: "https://bucket.s3.example/runs/r/verify-result.json?X-Amz-Signature=c",
  work: "https://bucket.s3.example/runs/r/verify-work.tar.gz?X-Amz-Signature=d",
};
const FETCH_URLS = JSON.stringify({ checkout: URLS.checkout, input: URLS.input });
const EXECUTOR_URLS = JSON.stringify({ result: URLS.result });

const INPUT = {
  version: 1,
  checkoutDir: "/work/checkout",
  app: { setup: ["pnpm install"], start: "pnpm dev", baseUrl: "http://127.0.0.1:3000" },
  ready: { port: 3000, timeoutMs: 60_000 },
  // Prepare put the environment's values and the run's nonce in it.
  env: { API_KEY: "test-key-123", BASE: "https://api.staging.example.com" },
  nonce: "nonce-1",
  scenarios: { version: 1, scenarios: [] },
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "verify-task-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function harness(
  options: {
    checkoutStatus?: number;
    writeResult?: boolean;
    input?: string;
  } = {},
) {
  const requests: { method: string; url: string; body?: string }[] = [];
  const extracted: string[] = [];
  const extractedTo: string[] = [];
  const ran: { input: string; appDir: string }[] = [];
  const paths = {
    work: dir,
    checkout: join(dir, "checkout"),
    home: join(dir, "home"),
    archive: join(dir, "checkout.tar.gz"),
    input: join(dir, "in", "input.json"),
    app: join(dir, "run"),
    result: join(dir, "out", "result.json"),
  };
  const deps: TaskDeps = {
    fetch: (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push({
        method,
        url,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      if (url === URLS.input) return new Response(options.input ?? JSON.stringify(INPUT));
      if (url === URLS.checkout || url === URLS.work) {
        return new Response("archive bytes", { status: options.checkoutStatus ?? 200 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch,
    extract: async (archive, to) => {
      extracted.push(await readFile(archive, "utf8"));
      extractedTo.push(to);
    },
    runRunner: async (input, result, appDir) => {
      ran.push({ input: await readFile(input, "utf8"), appDir });
      if (options.writeResult !== false) await writeFile(result, '{"status":"blocked"}\n');
      return 0;
    },
    paths,
    log: () => undefined,
  };
  return { deps, requests, extracted, extractedTo, ran, paths };
}

describe("runFetch: the input and checkout in, and the app's script", () => {
  it("writes the input as it came, unpacks the checkout and writes the start script", async () => {
    const h = harness();
    await expect(runFetch(h.deps, FETCH_URLS)).resolves.toBe(0);
    expect(h.extracted).toEqual(["archive bytes"]);
    expect(h.ran).toEqual([]);
    expect(h.requests).toEqual([
      { method: "GET", url: URLS.input },
      { method: "GET", url: URLS.checkout },
    ]);
    // The environment's values stay in the input's `env`, which the runner redacts.
    expect(JSON.parse(await readFile(h.paths.input, "utf8"))).toEqual(INPUT);
    const script = await readFile(join(h.paths.app, "start.sh"), "utf8");
    expect(script).toContain("export API_KEY='test-key-123'\n");
    expect(script).toContain("/bin/sh -c 'pnpm install'\n");
    expect(script).toContain("exec /bin/sh -c 'pnpm dev'\n");
    // The script holds the values: for its owner only.
    expect((await stat(join(h.paths.app, "start.sh"))).mode & 0o777).toBe(0o600);
    // The archive doesn't stay beside the app.
    await expect(stat(h.paths.archive)).rejects.toThrow();
    expect(h.extractedTo).toEqual([h.paths.checkout]);
    // The app's home, which a run without setup has none of yet.
    expect((await stat(h.paths.home)).mode & 0o777).toBe(0o700);
  });

  it("unpacks the setup task's /work in place of the checkout, then writes the script (NIC-1382)", async () => {
    const h = harness();
    const urls = JSON.stringify({ work: URLS.work, input: URLS.input });
    await expect(runFetch(h.deps, urls)).resolves.toBe(0);
    expect(h.requests).toEqual([
      { method: "GET", url: URLS.input },
      { method: "GET", url: URLS.work },
    ]);
    // Into /work: the packed /work holds checkout and home.
    expect(h.extractedTo).toEqual([h.paths.work]);
    await expect(stat(join(h.paths.app, "start.sh"))).resolves.toBeDefined();
    await expect(stat(h.paths.archive)).rejects.toThrow();
    // Not both, and never only one.
    for (const bad of [
      { checkout: URLS.checkout, work: URLS.work, input: URLS.input },
      { work: URLS.work },
    ]) {
      await expect(runFetch(h.deps, JSON.stringify(bad))).rejects.toThrow();
    }
  });

  it("removes the checkout when the setup task's /work can't be fetched: the executor blocks the run", async () => {
    const h = harness({ checkoutStatus: 404 });
    const urls = JSON.stringify({ work: URLS.work, input: URLS.input });
    await expect(runFetch(h.deps, urls)).resolves.toBe(0);
    expect(h.extracted).toEqual([]);
    await expect(stat(h.paths.checkout)).rejects.toThrow();
  });

  it("still succeeds when the checkout can't be fetched: the executor blocks the run", async () => {
    const h = harness({ checkoutStatus: 403 });
    await expect(runFetch(h.deps, FETCH_URLS)).resolves.toBe(0);
    expect(h.extracted).toEqual([]);
    await expect(stat(join(h.paths.app, "start.sh"))).resolves.toBeDefined();
  });

  it("writes no script for an input the runner refuses, and still succeeds", async () => {
    const h = harness({ input: '{"version":1}' });
    await expect(runFetch(h.deps, FETCH_URLS)).resolves.toBe(0);
    expect(JSON.parse(await readFile(h.paths.input, "utf8"))).toEqual({ version: 1 });
    await expect(stat(join(h.paths.app, "start.sh"))).rejects.toThrow();
  });

  it("refuses URLs that aren't the two it needs, the result's included, before fetching", async () => {
    const h = harness();
    await expect(runFetch(h.deps, JSON.stringify(URLS))).rejects.toThrow();
    await expect(runFetch(h.deps, JSON.stringify({ input: URLS.input }))).rejects.toThrow();
    expect(h.requests).toEqual([]);
  });
});

describe("runExecutor: the run on fetch's input, and the result out through a PUT", () => {
  it("runs on the input, watching the app's directory, and uploads the result with its nonce", async () => {
    const h = harness();
    await runFetch(h.deps, FETCH_URLS);
    h.requests.length = 0;
    await expect(runExecutor(h.deps, EXECUTOR_URLS)).resolves.toBe(0);
    expect(h.ran.map(({ input, appDir }) => ({ input: JSON.parse(input), appDir }))).toEqual([
      { input: INPUT, appDir: h.paths.app },
    ]);
    expect(h.requests.map(({ method, url }) => [method, url])).toEqual([["PUT", URLS.result]]);
    expect(JSON.parse(h.requests[0]?.body ?? "")).toEqual({ status: "blocked", nonce: "nonce-1" });
  });

  it("uploads the result as the runner wrote it when the input has no nonce", async () => {
    const h = harness({ input: JSON.stringify({ ...INPUT, nonce: undefined }) });
    await runFetch(h.deps, FETCH_URLS);
    h.requests.length = 0;
    await expect(runExecutor(h.deps, EXECUTOR_URLS)).resolves.toBe(0);
    expect(h.requests).toEqual([
      { method: "PUT", url: URLS.result, body: '{"status":"blocked"}\n' },
    ]);
  });

  it("uploads nothing and fails when the runner wrote no result", async () => {
    const h = harness({ writeResult: false });
    await runFetch(h.deps, FETCH_URLS);
    h.requests.length = 0;
    await expect(runExecutor(h.deps, EXECUTOR_URLS)).resolves.toBe(1);
    expect(h.requests).toEqual([]);
  });

  it("refuses anything but the result's URL, before running", async () => {
    const h = harness();
    await expect(runExecutor(h.deps, JSON.stringify(URLS))).rejects.toThrow();
    await expect(runExecutor(h.deps, FETCH_URLS)).rejects.toThrow();
    expect(h.ran).toEqual([]);
  });
});
