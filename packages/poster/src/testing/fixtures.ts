import type { Finding } from "@lgtmoose/core";
import { parsePatch, type FileDiff } from "@lgtmoose/git";

export const PATCH = `diff --git a/src/total.ts b/src/total.ts
--- a/src/total.ts
+++ b/src/total.ts
@@ -8,7 +8,8 @@ export function total(items: Item[]): number {
   let sum = 0;
-  for (let i = 0; i < items.length; i++) {
+  for (let i = 0; i < items.length - 1; i++) {
     sum += items[i].price;
   }
+  // a comment
   return sum;
 }
`;

export function fileDiff(patch = PATCH): FileDiff {
  const [parsed] = parsePatch(patch);
  return {
    path: parsed?.newPath ?? "src/total.ts",
    status: "modified",
    oldBlob: "1".repeat(40),
    newBlob: "2".repeat(40),
    submodule: false,
    moved: false,
    mechanical: false,
    binary: false,
    hunks: parsed?.hunks ?? [],
  };
}

export function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    rule_category: "correctness",
    severity: "blocking",
    path: "src/total.ts",
    line: 9,
    side: "RIGHT",
    title: "Off by one",
    body: "The loop skips the last item.",
    evidence: "for (let i = 0; i < items.length - 1; i++) {",
    ...overrides,
  };
}

function urlOf(url: string | URL | Request): string {
  if (typeof url === "string") return url;
  return url instanceof URL ? url.href : url.url;
}

/** A fetch that answers from a queue and records each request. */
export function fakeFetch(responses: { status: number; body?: unknown }[]): {
  fetch: typeof fetch;
  calls: { method: string; url: string; body: unknown; auth: string }[];
} {
  const calls: { method: string; url: string; body: unknown; auth: string }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      url: urlOf(url),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      auth: headers.get("authorization") ?? "",
    });
    const next = responses.shift() ?? { status: 200, body: {} };
    return new Response(next.status === 204 ? null : JSON.stringify(next.body ?? {}), {
      status: next.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

/** A check run as the fake check-runs API keeps it. */
export interface FakeCheckRun {
  id: number;
  name: string;
  head_sha: string;
  external_id: string | null;
  status: string;
  conclusion: string | null;
  completed_at?: string | undefined;
  html_url?: string;
  check_suite?: { id: number };
  output: { title?: string; summary?: string; text?: string; annotations_count: number };
}

/**
 * GitHub's check-runs endpoints, with state: create, update and list a commit's runs. What a
 * sequence of calls leaves on a commit can be read back from `runs`. `stored`: the completion time
 * it keeps of one it's sent.
 */
export function fakeCheckRunsApi(stored: (sent: string) => string | undefined = (sent) => sent): {
  fetch: typeof fetch;
  runs: FakeCheckRun[];
} {
  const runs: FakeCheckRun[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const apply = (run: FakeCheckRun, body: Record<string, unknown>) => {
    const output = body.output as
      { title?: string; summary?: string; text?: string; annotations?: unknown[] } | undefined;
    if (typeof body.status === "string") run.status = body.status;
    if (typeof body.conclusion === "string") {
      run.conclusion = body.conclusion;
      run.status = "completed";
    }
    // GitHub's docs don't say what completing a run without `completed_at` does to the time it
    // had, so the fake drops it: a caller that needs the time must send it.
    if (body.status !== undefined || body.conclusion !== undefined) {
      run.completed_at =
        typeof body.completed_at === "string" ? stored(body.completed_at) : undefined;
    }
    if (run.status !== "completed") run.conclusion = null;
    if (typeof body.external_id === "string") run.external_id = body.external_id;
    if (output !== undefined) {
      run.output = {
        ...run.output,
        ...(output.title === undefined ? {} : { title: output.title }),
        ...(output.summary === undefined ? {} : { summary: output.summary }),
        ...(output.text === undefined ? {} : { text: output.text }),
        annotations_count: run.output.annotations_count + (output.annotations?.length ?? 0),
      };
    }
  };
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(urlOf(url));
    const method = init?.method ?? "GET";
    const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as Record<
      string,
      unknown
    >;
    const listed = /\/commits\/([^/]+)\/check-runs$/.exec(parsed.pathname);
    if (method === "GET" && listed !== null) {
      const page = Number(parsed.searchParams.get("page") ?? "1");
      const name = parsed.searchParams.get("check_name");
      const onHead = runs.filter(
        (run) => run.head_sha === listed[1] && (name === null || run.name === name),
      );
      return json({ check_runs: page === 1 ? onHead : [] });
    }
    if (method === "POST" && parsed.pathname.endsWith("/check-runs")) {
      const run: FakeCheckRun = {
        id: runs.length + 1,
        name: String(body.name),
        head_sha: String(body.head_sha),
        external_id: null,
        status: "queued",
        conclusion: null,
        output: { annotations_count: 0 },
      };
      apply(run, body);
      runs.push(run);
      return json(run, 201);
    }
    const updated = /\/check-runs\/(\d+)$/.exec(parsed.pathname);
    const run = runs.find((candidate) => candidate.id === Number(updated?.[1]));
    if (method === "PATCH" && run !== undefined) {
      apply(run, body);
      return json(run);
    }
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  return { fetch: fetchFn, runs };
}
