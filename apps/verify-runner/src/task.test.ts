import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runExecutor, runFetch, type TaskDeps } from "./task.js";

const URLS = {
  checkout: "https://bucket.s3.example/runs/r/checkout.tar.gz?X-Amz-Signature=a",
  input: "https://bucket.s3.example/runs/r/verify-input.json?X-Amz-Signature=b",
  result: "https://bucket.s3.example/runs/r/verify-result.json?X-Amz-Signature=c",
};
const FETCH_URLS = JSON.stringify({ checkout: URLS.checkout, input: URLS.input });
const EXECUTOR_URLS = JSON.stringify({ result: URLS.result });

const INPUT = {
  version: 1,
  checkoutDir: "/work/checkout",
  app: { setup: ["pnpm install"], start: "pnpm dev", baseUrl: "http://127.0.0.1:3000" },
  ready: { port: 3000, timeoutMs: 60_000 },
  env: {},
  scenarios: { version: 1, scenarios: [] },
};

const SECRET = "lgtmoose/verify/acme/web/staging";
const VALUES = { API_KEY: "test-key-123", BASE: "https://api.staging.example.com" };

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
    secret?: () => Promise<string>;
  } = {},
) {
  const secretsRead: string[] = [];
  const requests: { method: string; url: string; body?: string }[] = [];
  const extracted: string[] = [];
  const ran: { input: string; appDir: string }[] = [];
  const paths = {
    checkout: join(dir, "checkout"),
    archive: join(dir, "checkout.tar.gz"),
    input: join(dir, "in", "input.json"),
    blocked: join(dir, "in", "blocked.json"),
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
      if (url === URLS.checkout) {
        return new Response("archive bytes", { status: options.checkoutStatus ?? 200 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch,
    readSecret: async (name) => {
      secretsRead.push(name);
      return options.secret === undefined ? JSON.stringify(VALUES) : options.secret();
    },
    extract: async (archive, to) => {
      extracted.push(await readFile(archive, "utf8"));
      expect(to).toBe(paths.checkout);
    },
    runRunner: async (input, result, appDir) => {
      ran.push({ input: await readFile(input, "utf8"), appDir });
      if (options.writeResult !== false) await writeFile(result, '{"status":"blocked"}\n');
      return 0;
    },
    paths,
    log: () => undefined,
  };
  return { deps, requests, extracted, ran, paths, secretsRead };
}

describe("runFetch: the environment, the input and checkout in, and the app's script", () => {
  it("writes the input with the environment, unpacks the checkout and writes the start script", async () => {
    const h = harness();
    await expect(runFetch(h.deps, FETCH_URLS, SECRET)).resolves.toBe(0);
    expect(h.extracted).toEqual(["archive bytes"]);
    expect(h.ran).toEqual([]);
    expect(h.secretsRead).toEqual([SECRET]);
    expect(h.requests).toEqual([
      { method: "GET", url: URLS.input },
      { method: "GET", url: URLS.checkout },
    ]);
    // The environment's values go into the input's `env`, which the runner redacts.
    expect(JSON.parse(await readFile(h.paths.input, "utf8"))).toEqual({ ...INPUT, env: VALUES });
    const script = await readFile(join(h.paths.app, "start.sh"), "utf8");
    expect(script).toContain("export API_KEY='test-key-123'\n");
    expect(script).toContain("/bin/sh -c 'pnpm install'\n");
    expect(script).toContain("exec /bin/sh -c 'pnpm dev'\n");
    // The script holds the values: for its owner only.
    expect((await stat(join(h.paths.app, "start.sh"))).mode & 0o777).toBe(0o600);
    // The archive doesn't stay beside the app.
    await expect(stat(h.paths.archive)).rejects.toThrow();
    await expect(stat(h.paths.blocked)).rejects.toThrow();
  });

  it("still succeeds when the checkout can't be fetched: the executor blocks the run", async () => {
    const h = harness({ checkoutStatus: 403 });
    await expect(runFetch(h.deps, FETCH_URLS, SECRET)).resolves.toBe(0);
    expect(h.extracted).toEqual([]);
    await expect(stat(join(h.paths.app, "start.sh"))).resolves.toBeDefined();
  });

  it("writes no script for an input the runner refuses, and still succeeds", async () => {
    const h = harness({ input: '{"version":1}' });
    await expect(runFetch(h.deps, FETCH_URLS, SECRET)).resolves.toBe(0);
    expect(JSON.parse(await readFile(h.paths.input, "utf8"))).toEqual({ version: 1, env: VALUES });
    await expect(stat(join(h.paths.app, "start.sh"))).rejects.toThrow();
  });

  it("refuses URLs that aren't the two it needs, the result's included, before fetching", async () => {
    const h = harness();
    await expect(runFetch(h.deps, JSON.stringify(URLS), SECRET)).rejects.toThrow();
    await expect(runFetch(h.deps, JSON.stringify({ input: URLS.input }), SECRET)).rejects.toThrow();
    expect(h.requests).toEqual([]);
    expect(h.secretsRead).toEqual([]);
  });
});

describe("runExecutor: the run on fetch's input, and the result out through a PUT", () => {
  it("runs on the input, watching the app's directory, and uploads the result", async () => {
    const h = harness();
    await runFetch(h.deps, FETCH_URLS, SECRET);
    h.requests.length = 0;
    await expect(runExecutor(h.deps, EXECUTOR_URLS)).resolves.toBe(0);
    expect(h.ran.map(({ input, appDir }) => ({ input: JSON.parse(input), appDir }))).toEqual([
      { input: { ...INPUT, env: VALUES }, appDir: h.paths.app },
    ]);
    expect(h.requests).toEqual([
      { method: "PUT", url: URLS.result, body: '{"status":"blocked"}\n' },
    ]);
  });

  it("uploads nothing and fails when the runner wrote no result", async () => {
    const h = harness({ writeResult: false });
    await runFetch(h.deps, FETCH_URLS, SECRET);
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

describe("the environment's secret", () => {
  // Fetch leaves the blocked result, writes no start script, and the executor uploads it.
  const blockedUpload = async (h: ReturnType<typeof harness>) => {
    await expect(runFetch(h.deps, FETCH_URLS, SECRET)).resolves.toBe(0);
    await expect(stat(join(h.paths.app, "start.sh"))).rejects.toThrow();
    await expect(runExecutor(h.deps, EXECUTOR_URLS)).resolves.toBe(0);
    expect(h.ran).toEqual([]);
    expect(h.requests.map(({ method, url }) => [method, url])).toEqual([["PUT", URLS.result]]);
    return JSON.parse(h.requests[0]?.body ?? "{}") as {
      status: string;
      blocked: { reason: string; message: string };
    };
  };

  it("blocks the run as env_unreadable, naming only the AWS error, when it can't be read", async () => {
    const denied = Object.assign(new Error(`no access to ${SECRET}`), {
      name: "AccessDeniedException",
    });
    const h = harness({ secret: () => Promise.reject(denied) });
    const result = await blockedUpload(h);
    expect(result).toMatchObject({
      version: 1,
      status: "blocked",
      blocked: {
        reason: "env_unreadable",
        message: "The environment's secret couldn't be read: AccessDeniedException.",
      },
    });
  });

  it("blocks a secret that isn't a JSON object of strings, and never quotes it", async () => {
    for (const [value, why] of [
      ["not json test-key-123", "it isn't JSON"],
      ['["test-key-123"]', "it isn't an object of variables"],
      ['{"API_KEY":123456}', "it isn't an object of variables"],
    ] as const) {
      await rm(join(dir, "in"), { recursive: true, force: true });
      const h = harness({ secret: async () => value });
      const result = await blockedUpload(h);
      expect(result.blocked.message).toBe(`The environment's secret couldn't be read: ${why}.`);
      expect(h.requests[0]?.body).not.toContain("test-key-123");
      expect(h.requests[0]?.body).not.toContain("123456");
    }
  });
});
