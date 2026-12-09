import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTask, type TaskDeps } from "./task.js";

const URLS = {
  checkout: "https://bucket.s3.example/runs/r/checkout.tar.gz?X-Amz-Signature=a",
  input: "https://bucket.s3.example/runs/r/verify-input.json?X-Amz-Signature=b",
  result: "https://bucket.s3.example/runs/r/verify-result.json?X-Amz-Signature=c",
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "verify-task-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SECRET = "lgtmoose/verify/acme/web/staging";
const VALUES = { API_KEY: "test-key-123", BASE: "https://api.staging.example.com" };

function harness(
  options: { checkoutStatus?: number; writeResult?: boolean; secret?: () => Promise<string> } = {},
) {
  const secretsRead: string[] = [];
  const requests: { method: string; url: string; body?: string }[] = [];
  const extracted: string[] = [];
  const ran: { input: string }[] = [];
  const paths = {
    checkout: join(dir, "checkout"),
    archive: join(dir, "checkout.tar.gz"),
    input: join(dir, "in", "input.json"),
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
      if (url === URLS.input) return new Response('{"version":1}');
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
    runRunner: async (input, result) => {
      ran.push({ input: await readFile(input, "utf8") });
      if (options.writeResult !== false) await writeFile(result, '{"status":"blocked"}\n');
      return 0;
    },
    paths,
    log: () => undefined,
  };
  return { deps, requests, extracted, ran, paths, secretsRead };
}

describe("runTask: the checkout and input in through presigned GETs, the result out through a PUT", () => {
  it("unpacks the checkout, runs on the input and uploads the result", async () => {
    const h = harness();
    await expect(runTask(h.deps, JSON.stringify(URLS), SECRET)).resolves.toBe(0);
    expect(h.extracted).toEqual(["archive bytes"]);
    // The environment's values go into the input's `env`, which the runner redacts.
    expect(h.secretsRead).toEqual([SECRET]);
    expect(h.ran.map(({ input }) => JSON.parse(input))).toEqual([{ version: 1, env: VALUES }]);
    expect(h.requests).toEqual([
      { method: "GET", url: URLS.input },
      { method: "GET", url: URLS.checkout },
      { method: "PUT", url: URLS.result, body: '{"status":"blocked"}\n' },
    ]);
    // The archive doesn't stay beside the app.
    await expect(stat(h.paths.archive)).rejects.toThrow();
  });

  it("still runs and uploads when the checkout can't be fetched: the runner blocks the run", async () => {
    const h = harness({ checkoutStatus: 403 });
    await expect(runTask(h.deps, JSON.stringify(URLS), SECRET)).resolves.toBe(0);
    expect(h.extracted).toEqual([]);
    expect(h.ran).toHaveLength(1);
    expect(h.requests.at(-1)).toMatchObject({ method: "PUT", url: URLS.result });
  });

  it("uploads nothing and fails when the runner wrote no result", async () => {
    const h = harness({ writeResult: false });
    await expect(runTask(h.deps, JSON.stringify(URLS), SECRET)).resolves.toBe(1);
    expect(h.requests.map((request) => request.method)).toEqual(["GET", "GET"]);
  });

  it("refuses URLs that aren't the three it needs, before fetching anything", async () => {
    const h = harness();
    await expect(
      runTask(h.deps, JSON.stringify({ ...URLS, extra: URLS.input }), SECRET),
    ).rejects.toThrow();
    await expect(
      runTask(h.deps, JSON.stringify({ checkout: URLS.checkout }), SECRET),
    ).rejects.toThrow();
    expect(h.requests).toEqual([]);
    expect(h.secretsRead).toEqual([]);
  });
});

describe("runTask: the environment's secret", () => {
  const blockedUpload = (h: ReturnType<typeof harness>) => {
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
    await expect(runTask(h.deps, JSON.stringify(URLS), SECRET)).resolves.toBe(0);
    const result = blockedUpload(h);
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
      const h = harness({ secret: async () => value });
      await expect(runTask(h.deps, JSON.stringify(URLS), SECRET)).resolves.toBe(0);
      const result = blockedUpload(h);
      expect(result.blocked.message).toBe(`The environment's secret couldn't be read: ${why}.`);
      expect(h.requests[0]?.body).not.toContain("test-key-123");
      expect(h.requests[0]?.body).not.toContain("123456");
    }
  });
});
