import { describe, expect, it } from "vitest";
import {
  attemptOutcome,
  batchInputSchema,
  batchOutputSchema,
  batchRunId,
  batchTranscriptKeys,
  batchUrlsSchema,
  parseAttempt,
  runKeys,
  wantsFallback,
} from "./workflow.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";

describe("runKeys", () => {
  it("keeps a run's objects under its own prefix", () => {
    const keys = runKeys(RUN);
    expect(keys.prepared).toBe(`runs/${RUN}/prepared.json`);
    expect(keys.checkout).toBe(`runs/${RUN}/checkout.tar.gz`);
    expect(keys.batchInput(3)).toBe(`runs/${RUN}/batches/3/input.json`);
    expect(keys.batchOutput(3)).toBe(`runs/${RUN}/batches/3/output.json`);
    expect(keys.batchTranscript(3, "transcripts/x/1.jsonl")).toBe(
      `runs/${RUN}/batches/3/transcripts/x/1.jsonl`,
    );
  });

  it.each(["../other", "", "abc", `${RUN}/../x`])("refuses a run ID like %j", (id) => {
    expect(() => runKeys(id)).toThrow("Not a run ID");
  });

  it("refuses a negative or fractional batch index", () => {
    expect(() => runKeys(RUN).batchInput(-1)).toThrow();
    expect(() => runKeys(RUN).batchInput(1.5)).toThrow();
  });
});

describe("batch transcripts", () => {
  it("names one key per attempt, under the batch's harness run ID", () => {
    expect(batchRunId(RUN, 2)).toBe(`${RUN}-batch-2`);
    expect(batchTranscriptKeys(RUN, 2)).toEqual([
      `transcripts/${RUN}-batch-2/1.jsonl`,
      `transcripts/${RUN}-batch-2/2.jsonl`,
      `transcripts/${RUN}-batch-2/3.jsonl`,
    ]);
  });
});

describe("the figures about requests in a usage (NIC-2612)", () => {
  const before = { inputTokens: 5, outputTokens: 1, cacheReadTokens: 9, costUsd: 0.1 };
  const now = { ...before, modelCalls: 3, firstRequestTokens: 7, largestContextTokens: 14 };

  it.each([
    ["without them, as written before", before],
    ["with them", now],
  ])("reads an output and an attempt's record %s", (_, usage) => {
    const output = { version: 1, index: 0, transcriptKeys: [], findings: [], usage };
    expect(batchOutputSchema.parse(output).usage).toEqual(usage);
    const attempt = {
      position: 1,
      credential: { kind: "provider", providerId: "claude" },
      outcome: "fell_back",
      reason: "shallow",
      usage,
      at: "2026-12-26T00:00:00.000Z",
    };
    expect(parseAttempt(JSON.stringify(attempt))).toEqual(attempt);
  });
});

describe("batchOutputSchema", () => {
  it("takes findings or an error, not both or neither", () => {
    const base = { version: 1, index: 0, transcriptKeys: [] };
    expect(batchOutputSchema.safeParse({ ...base, findings: [] }).success).toBe(true);
    expect(batchOutputSchema.safeParse({ ...base, error: "timeout" }).success).toBe(true);
    expect(batchOutputSchema.safeParse(base).success).toBe(false);
    expect(batchOutputSchema.safeParse({ ...base, findings: [], error: "x" }).success).toBe(false);
  });

  it("replaces what Postgres can't store in any output's text, and nothing else (NIC-2374)", () => {
    const parse = (output: object) =>
      batchOutputSchema.parse({ version: 1, index: 0, transcriptKeys: [], ...output });
    const raised = {
      rule_category: "correctness",
      severity: "nit",
      path: "src/a.ts",
      line: 1,
      side: "RIGHT",
      // At the title's limit: replacing one character with one keeps it valid when read again.
      title: `\u0000${"x".repeat(199)}`,
      body: "Half \ud83d of \u{1f600}.",
      evidence: 'if (a === "\f\u001b") {\t\r\n',
    };
    const once = parse({ findings: [raised], notes: ["a\u0000b"] });
    expect(once.findings).toEqual([
      { ...raised, title: `\ufffd${"x".repeat(199)}`, body: "Half \ufffd of \u{1f600}." },
    ]);
    expect(once.notes).toEqual(["a\ufffdb"]);
    expect(parse(once)).toEqual(once);

    const bad = "a\u0000\udc00b";
    const good = "a\ufffd\ufffdb";
    const verdict = { id: "f1", confirmed: true, reason: bad };
    expect(parse({ verdicts: [verdict] }).verdicts).toMatchObject([{ reason: good }]);
    expect(parse({ judgement: { kind: "question", text: bad } }).judgement?.text).toBe(good);
    expect(parse({ error: bad }).error).toBe(good);
    const walkthrough = { summary: bad, groups: [{ area: bad, files: [bad], change: bad }] };
    expect(parse({ walkthrough }).walkthrough).toMatchObject({
      summary: good,
      groups: [{ area: good, files: [good], change: good }],
    });
  });

  it("takes a reply judge's judgement instead, and only a valid one", () => {
    const base = { version: 1, index: 3, transcriptKeys: [] };
    expect(
      batchOutputSchema.safeParse({ ...base, judgement: { kind: "question", text: "Because." } })
        .success,
    ).toBe(true);
    expect(
      batchOutputSchema.safeParse({ ...base, judgement: { kind: "question" }, findings: [] })
        .success,
    ).toBe(false);
    // The judge can't pick an action of its own.
    expect(batchOutputSchema.safeParse({ ...base, judgement: { kind: "approve" } }).success).toBe(
      false,
    );
    expect(
      batchOutputSchema.safeParse({ ...base, judgement: { kind: "other", resolve: true } }).success,
    ).toBe(false);
  });

  it("takes a walkthrough batch's walkthrough, and only a valid one, alone (NIC-1641)", () => {
    const base = { version: 1, index: 6, transcriptKeys: [] };
    const walkthrough = {
      summary: "Fixes the total.",
      groups: [{ area: "Math", files: ["src/total.ts"], change: "Fixes the total." }],
    };
    expect(batchOutputSchema.safeParse({ ...base, walkthrough }).success).toBe(true);
    expect(batchOutputSchema.safeParse({ ...base, walkthrough, findings: [] }).success).toBe(false);
    expect(
      batchOutputSchema.safeParse({ ...base, walkthrough: { ...walkthrough, groups: [] } }).success,
    ).toBe(false);
  });

  it("takes a named-check batch's results, and only valid ones (NIC-1241)", () => {
    const base = { version: 1, index: 5, transcriptKeys: [] };
    const checks = {
      results: [{ name: "migration-rollback", result: "inconclusive", reason: "No migration." }],
    };
    expect(batchOutputSchema.safeParse({ ...base, checks }).success).toBe(true);
    expect(batchOutputSchema.safeParse({ ...base, checks, findings: [] }).success).toBe(false);
    expect(
      batchOutputSchema.safeParse({
        ...base,
        checks: { results: [{ ...checks.results[0], result: "approved" }] },
      }).success,
    ).toBe(false);
  });

  it("takes a ticket checker's coverage instead, and only a valid one", () => {
    const base = { version: 1, index: 4, transcriptKeys: [] };
    const coverage = { requirements: [{ text: "Round to cents", core: true, status: "met" }] };
    expect(batchOutputSchema.safeParse({ ...base, coverage }).success).toBe(true);
    expect(batchOutputSchema.safeParse({ ...base, coverage, findings: [] }).success).toBe(false);
    // The checker can't set a severity or a decision.
    expect(
      batchOutputSchema.safeParse({
        ...base,
        coverage: { requirements: [{ ...coverage.requirements[0], severity: "blocking" }] },
      }).success,
    ).toBe(false);
    expect(
      batchOutputSchema.safeParse({ ...base, coverage: { ...coverage, approve: true } }).success,
    ).toBe(false);
  });

  it("refuses unknown fields", () => {
    expect(
      batchOutputSchema.safeParse({ version: 1, index: 0, transcriptKeys: [], findings: [], x: 1 })
        .success,
    ).toBe(false);
  });
});

describe("batchUrlsSchema", () => {
  it("takes only https URLs", () => {
    const ok = {
      checkout: "https://b.s3.amazonaws.com/c",
      input: "https://b.s3.amazonaws.com/i",
      output: "https://b.s3.amazonaws.com/o",
      transcripts: {},
    };
    expect(batchUrlsSchema.safeParse(ok).success).toBe(true);
    expect(batchUrlsSchema.safeParse({ ...ok, input: "http://b/i" }).success).toBe(false);
    expect(batchUrlsSchema.safeParse({ ...ok, input: "file:///etc/passwd" }).success).toBe(false);
  });
});

describe("batch notes", () => {
  const base = { version: 1, index: 0, findings: [], transcriptKeys: [] };

  it("accepts notes within the soft limits, only with findings", () => {
    expect(batchOutputSchema.safeParse({ ...base, notes: ["exports total()"] }).success).toBe(true);
    expect(batchOutputSchema.safeParse({ ...base, notes: ["x".repeat(501)] }).success).toBe(false);
    expect(
      batchOutputSchema.safeParse({ ...base, notes: Array.from({ length: 31 }, (_, i) => `n${i}`) })
        .success,
    ).toBe(false);
    const failed = { version: 1, index: 0, error: "timeout: x", transcriptKeys: [] };
    expect(batchOutputSchema.safeParse({ ...failed, notes: ["n"] }).success).toBe(false);
  });
});

describe("wantsFallback", () => {
  const output = (fields: Record<string, unknown>) =>
    JSON.stringify({ version: 1, index: 0, transcriptKeys: [], ...fields });

  it("moves on after a limit, an auth failure, a prompt too large or a shallow answer", () => {
    for (const kind of ["rate_limit", "plan_limit", "auth", "input_too_large", "shallow"]) {
      expect(wantsFallback(output({ error: `${kind}: stopped` }))).toEqual({
        fallback: true,
        reason: kind,
      });
    }
  });

  it("stops when the batch was reviewed, or failed in a way another provider would too", () => {
    expect(wantsFallback(output({ findings: [] })).fallback).toBe(false);
    expect(wantsFallback(output({ error: "timeout: too slow" })).fallback).toBe(false);
    expect(wantsFallback(output({ error: "invalid_output: bad JSON" })).fallback).toBe(false);
    // Only the error's kind counts, not text further on.
    expect(wantsFallback(output({ error: "timeout: hit rate_limit: maybe" })).fallback).toBe(false);
  });

  it("fails a shallow batch on the last credential, so it never counts as reviewed", () => {
    const shallow = output({ error: "shallow: answered without touching a changed file" });
    expect(attemptOutcome(shallow, true)).toEqual({
      fallback: true,
      outcome: "fell_back",
      reason: "shallow",
    });
    expect(attemptOutcome(shallow, false)).toEqual({
      fallback: false,
      outcome: "failed",
      reason: "shallow",
    });
  });

  it("moves on when there's no usable output", () => {
    expect(wantsFallback(undefined).fallback).toBe(true);
    expect(wantsFallback("not json").fallback).toBe(true);
    expect(wantsFallback(output({ findings: [], error: "both" })).fallback).toBe(true);
  });
});

describe("batchInputSchema", () => {
  it("carries a reviewer batch's files to touch", () => {
    const input = {
      version: 1,
      runId: RUN,
      index: 0,
      prompt: "Review",
      model: "",
      timeoutMs: 60_000,
    };
    expect(batchInputSchema.parse({ ...input, mustRead: ["src/a.ts"] }).mustRead).toEqual([
      "src/a.ts",
    ]);
    expect(batchInputSchema.parse(input).mustRead).toBeUndefined();
    expect(() => batchInputSchema.parse({ ...input, mustRead: [""] })).toThrow();
  });

  it("carries a plan batch's sign-in variable names, and only such names (NIC-1874)", () => {
    const input = { version: 1, runId: RUN, index: 4, prompt: "Plan", model: "", timeoutMs: 1 };
    const plan = { ...input, role: "plan", loginNames: ["VERIFY_LOGIN_EMAIL"] };
    expect(batchInputSchema.parse(plan).loginNames).toEqual(["VERIFY_LOGIN_EMAIL"]);
    expect(() => batchInputSchema.parse({ ...plan, loginNames: ["DATABASE_URL"] })).toThrow();
  });

  it("carries a plan batch's sign-in names for each app, and only such names and apps (NIC-1885)", () => {
    const input = { version: 1, runId: RUN, index: 4, prompt: "Plan", model: "", timeoutMs: 1 };
    const plan = {
      ...input,
      role: "plan",
      appLoginNames: { web: ["VERIFY_LOGIN_EMAIL"], api: ["VERIFY_LOGIN_TOKEN"] },
    };
    expect(batchInputSchema.parse(plan).appLoginNames).toEqual(plan.appLoginNames);
    expect(batchInputSchema.parse({ ...input, role: "plan" }).appLoginNames).toBeUndefined();
    const refused = [
      { web: ["DATABASE_URL"] },
      { Web: ["VERIFY_LOGIN_EMAIL"] },
      { "": ["VERIFY_LOGIN_EMAIL"] },
      { web: "VERIFY_LOGIN_EMAIL" },
      { web: Array.from({ length: 101 }, (_, i) => `VERIFY_LOGIN_N${i}`) },
      Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`app-${i}`, []])),
      [["VERIFY_LOGIN_EMAIL"]],
    ];
    for (const appLoginNames of refused) {
      expect(batchInputSchema.safeParse({ ...plan, appLoginNames }).success).toBe(false);
    }
    // As read from the input's JSON, __proto__ is a key of its own: it's never carried, and
    // never sets the record's prototype.
    const proto = JSON.parse(
      JSON.stringify({ ...plan, appLoginNames: {} }).replace(
        '"appLoginNames":{}',
        '"appLoginNames":{"__proto__":["VERIFY_LOGIN_EMAIL"]}',
      ),
    ) as unknown;
    const carried = batchInputSchema.parse(proto).appLoginNames ?? {};
    expect(Object.keys(carried)).toEqual([]);
    expect(Object.getPrototypeOf(carried)).toBe(Object.prototype);
    const ten = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `app-${i}`,
        Array.from({ length: 100 }, (_, j) => `VERIFY_LOGIN_N${j}`),
      ]),
    );
    expect(batchInputSchema.safeParse({ ...plan, appLoginNames: ten }).success).toBe(true);
  });

  it("names the walkthrough's role (NIC-1641)", () => {
    const input = { version: 1, runId: RUN, index: 4, prompt: "Walk", model: "", timeoutMs: 1 };
    expect(batchInputSchema.parse({ ...input, role: "walkthrough" }).role).toBe("walkthrough");
  });
});
