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

function harness(options: { checkoutStatus?: number; writeResult?: boolean } = {}) {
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
  return { deps, requests, extracted, ran, paths };
}

describe("runTask: the checkout and input in through presigned GETs, the result out through a PUT", () => {
  it("unpacks the checkout, runs on the input and uploads the result", async () => {
    const h = harness();
    await expect(runTask(h.deps, JSON.stringify(URLS))).resolves.toBe(0);
    expect(h.extracted).toEqual(["archive bytes"]);
    expect(h.ran).toEqual([{ input: '{"version":1}' }]);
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
    await expect(runTask(h.deps, JSON.stringify(URLS))).resolves.toBe(0);
    expect(h.extracted).toEqual([]);
    expect(h.ran).toHaveLength(1);
    expect(h.requests.at(-1)).toMatchObject({ method: "PUT", url: URLS.result });
  });

  it("uploads nothing and fails when the runner wrote no result", async () => {
    const h = harness({ writeResult: false });
    await expect(runTask(h.deps, JSON.stringify(URLS))).resolves.toBe(1);
    expect(h.requests.map((request) => request.method)).toEqual(["GET", "GET"]);
  });

  it("refuses URLs that aren't the three it needs, before fetching anything", async () => {
    const h = harness();
    await expect(runTask(h.deps, JSON.stringify({ ...URLS, extra: URLS.input }))).rejects.toThrow();
    await expect(runTask(h.deps, JSON.stringify({ checkout: URLS.checkout }))).rejects.toThrow();
    expect(h.requests).toEqual([]);
  });
});
