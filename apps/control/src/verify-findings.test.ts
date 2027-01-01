import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  DEFAULT_TENANT_ID,
  findingEvents,
  findings,
  pullRequests,
  verifyRuns,
  withTenant,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleFindingStore } from "./aws.js";
import { drizzleConversationStore } from "./conversation-aws.js";
import {
  recordVerifyFindings,
  verifyFingerprint,
  verifyOutcome,
  type OpenVerifyFinding,
  type VerifyFinding,
  type VerifyFindingStore,
} from "./verify-findings.js";
import {
  finishVerifyRun,
  readVerifyResult,
  verifyRunKeys,
  type VerifyRunResult,
} from "./verify-run-task.js";
import { drizzleVerifyFindingStore, drizzleVerifyRunStore } from "./verify-runs-aws.js";

/**
 * Verify findings (NIC-1323), from a stored result: the runner's result is read as untrusted
 * evidence, each failed scenario becomes one open `verify` finding, and a later run that passes
 * the same scenario ID closes it. The line-based paths never see one.
 */

const HEAD = "a".repeat(40);
const LATER = "b".repeat(40);

/** A failed scenario as the runner writes it, with what must never reach a finding. */
function failed(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Scenario ${id}`,
    verdict: "fail",
    message: "Step 2 failed: the heading wasn't there.",
    durationMs: 1200,
    steps: [
      {
        index: 0,
        action: "goto",
        step: { action: "goto", path: "/cart" },
        status: "pass",
        durationMs: 300,
      },
      {
        index: 1,
        action: "expect_visible",
        step: { action: "expect_visible", target: { role: "heading", name: "Cart" } },
        status: "fail",
        durationMs: 900,
        message: "Not visible within 5 s.",
        detail: "locator resolved to 0 elements",
      },
    ],
    screenshots: [{ name: "after", path: "shots/secret-screen.png", mayShowEnvValues: true }],
    evidence: {
      untrusted: true,
      consoleErrors: [
        { text: "TypeError: cart is undefined", url: "http://127.0.0.1:3000/app.js" },
      ],
      failedRequests: [
        { method: "GET", url: "http://127.0.0.1:3000/api/cart", status: 500 },
        { method: "POST", url: "http://127.0.0.1:3000/api/pay", error: "net::ERR_FAILED" },
      ],
      refusedOrigins: [],
      dropped: { consoleErrors: 0, failedRequests: 0, refusedOrigins: 0 },
    },
    ...overrides,
  };
}

function passed(id: string) {
  return {
    ...failed(id),
    verdict: "pass",
    message: undefined,
    steps: [],
    evidence: { ...failed(id).evidence, consoleErrors: [], failedRequests: [] },
  };
}

/** A stored result, as the runner writes it (apps/verify-runner `VerifyResult`). */
function stored(scenarios: unknown[]): string {
  return JSON.stringify({
    version: 1,
    status: "completed",
    summary: { pass: 0, fail: 0, blocked: 0 },
    scenarios,
    appOutput: { untrusted: true, text: "APP_OUTPUT_MARKER", bytes: 17, truncated: false },
    timing: { startedAt: "2026-12-09T00:00:00.000Z", totalMs: 5000 },
  });
}

function read(scenarios: unknown[]): VerifyRunResult {
  const result = readVerifyResult(stored(scenarios));
  if (result === undefined) throw new Error("unreadable");
  return result;
}

describe("verifyOutcome", () => {
  it("makes one finding of each failed scenario, with its steps and the page's errors", () => {
    const { failed: raised, passed: ok } = verifyOutcome(
      read([failed("checkout"), passed("login"), { id: "3", verdict: "blocked" }]),
    );
    expect(ok).toEqual(new Set(["login"]));
    expect(raised).toHaveLength(1);
    const [finding] = raised as [VerifyFinding];
    expect(finding.scenarioId).toBe("checkout");
    expect(finding.title).toBe("Verify scenario failed: Scenario checkout");
    for (const part of [
      "Step 2 failed: the heading wasn't there.",
      "expect_visible",
      "Not visible within 5 s.",
      "locator resolved to 0 elements",
      "TypeError: cart is undefined",
      "GET http://127.0.0.1:3000/api/cart: 500",
      "POST http://127.0.0.1:3000/api/pay: net::ERR_FAILED",
    ]) {
      expect(finding.body).toContain(part);
    }
  });

  it("carries no screenshot and none of the app's output, which may show environment values", () => {
    const [finding] = verifyOutcome(read([failed("checkout")])).failed as [VerifyFinding];
    expect(JSON.stringify(finding)).not.toContain("secret-screen");
    expect(JSON.stringify(finding)).not.toContain("APP_OUTPUT_MARKER");
  });

  it("keeps the page's text to single, capped lines", () => {
    const long = "x".repeat(2000);
    const [finding] = verifyOutcome(
      read([failed("checkout", { message: `line one\n\n## heading\n${long}` })]),
    ).failed as [VerifyFinding];
    expect(finding.body).toContain("line one ## heading x");
    expect(finding.body).not.toContain(long);
  });

  it("counts a repeated ID that both fails and passes as failed, once", () => {
    const outcome = verifyOutcome(
      read([failed("checkout"), passed("checkout"), failed("checkout")]),
    );
    expect(outcome.failed.map((finding) => finding.scenarioId)).toEqual(["checkout"]);
    expect(outcome.passed.size).toBe(0);
  });

  it("keys and titles a finding by the run's app, and the single app as before (NIC-1873)", () => {
    const [single] = verifyOutcome(read([failed("checkout")])).failed as [VerifyFinding];
    expect(single.fingerprint).toBe("verify:checkout");
    expect(single.title).toBe("Verify scenario failed: Scenario checkout");
    expect(single.body).toMatch(/^Verify scenario `checkout` failed\.\n/);
    const [web] = verifyOutcome(read([failed("checkout")]), "web").failed as [VerifyFinding];
    expect(web.fingerprint).toBe("verify:web:checkout");
    expect(web.title).toBe("Verify scenario failed in web: Scenario checkout");
    expect(web.body).toMatch(/^Verify scenario `checkout` failed in app `web`\.\n/);
    expect(verifyFingerprint("", "checkout")).toBe("verify:checkout");
    expect(verifyFingerprint("api", "checkout")).toBe("verify:api:checkout");
  });
});

describe("recordVerifyFindings with a fake store", () => {
  const RUN = {
    id: "run-2",
    repo: "acme/web",
    prNumber: 4,
    headSha: LATER,
    app: "",
    blocking: false,
  };

  function fake(open: OpenVerifyFinding[] | undefined) {
    const calls: unknown[] = [];
    const store: VerifyFindingStore = {
      openVerifyFindings: async () =>
        open === undefined ? undefined : { pullRequestId: "pr-1", findings: open },
      async raiseVerifyFindings(pullRequestId, verifyRunId, headSha, raised, severity) {
        calls.push([
          "raise",
          pullRequestId,
          verifyRunId,
          headSha,
          raised.map((f) => f.scenarioId),
          severity,
        ]);
      },
      async closeVerifyFindings(ids, headSha) {
        calls.push(["close", [...ids], headSha]);
      },
      releasedBlocking: async () => false,
    };
    return { store, calls };
  }

  it("closes only findings an earlier run raised whose scenario ID this run passed", async () => {
    const { store, calls } = fake([
      { id: "f-login", scenarioId: "login", fingerprint: "verify:login", verifyRunId: "run-1" },
      { id: "f-cart", scenarioId: "cart", fingerprint: "verify:cart", verifyRunId: "run-1" },
      // Raised by this same run: never closed by it.
      { id: "f-same", scenarioId: "search", fingerprint: "verify:search", verifyRunId: "run-2" },
      { id: "f-gone", scenarioId: "renamed", fingerprint: "verify:renamed", verifyRunId: null },
    ]);
    await recordVerifyFindings(
      { verifyFindings: store, log: () => undefined },
      RUN,
      read([passed("login"), failed("cart"), passed("search"), { id: "x", verdict: "blocked" }]),
    );
    expect(calls).toEqual([
      ["raise", "pr-1", "run-2", LATER, ["cart"], "should_fix"],
      ["close", ["f-login"], LATER],
    ]);
  });

  it("closes only the same app's findings when a run of one app passes (NIC-1873)", async () => {
    const { store, calls } = fake([
      { id: "f-single", scenarioId: "login", fingerprint: "verify:login", verifyRunId: "run-1" },
      { id: "f-api", scenarioId: "login", fingerprint: "verify:api:login", verifyRunId: "run-1" },
      { id: "f-web", scenarioId: "login", fingerprint: "verify:web:login", verifyRunId: "run-1" },
    ]);
    await recordVerifyFindings(
      { verifyFindings: store, log: () => undefined },
      { ...RUN, app: "web" },
      read([passed("login")]),
    );
    expect(calls).toEqual([
      ["raise", "pr-1", "run-2", LATER, [], "should_fix"],
      ["close", ["f-web"], LATER],
    ]);
  });

  it("raises them blocking for a run with verify.blocking", async () => {
    const { store, calls } = fake([]);
    await recordVerifyFindings(
      { verifyFindings: store, log: () => undefined },
      { ...RUN, blocking: true },
      read([failed("cart")]),
    );
    expect(calls[0]).toEqual(["raise", "pr-1", "run-2", LATER, ["cart"], "blocking"]);
  });

  it("records nothing for a blocked run, or a PR with no row", async () => {
    const blocked = fake([]);
    await recordVerifyFindings({ verifyFindings: blocked.store, log: () => undefined }, RUN, {
      ...read([failed("cart")]),
      status: "blocked",
    });
    expect(blocked.calls).toEqual([]);
    const missing = fake(undefined);
    const logged: string[] = [];
    await recordVerifyFindings(
      { verifyFindings: missing.store, log: (message) => logged.push(message) },
      RUN,
      read([failed("cart")]),
    );
    expect(missing.calls).toEqual([]);
    expect(logged).toEqual(["verify findings not recorded: the pull request has no row"]);
  });
});

describe("verify findings in Postgres", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client);
  const store = drizzleVerifyFindingStore(db);
  const deps = { verifyFindings: store, log: () => undefined };
  let pullId = "";

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await db.delete(pullRequests);
    await db.delete(verifyRuns);
    const [pull] = await db
      .insert(pullRequests)
      .values({
        installationId: 7,
        repo: "Acme/Web",
        number: 4,
        author: "dev",
        headSha: HEAD,
        baseSha: "c".repeat(40),
      })
      .returning({ id: pullRequests.id });
    pullId = pull?.id ?? "";
  });

  async function verifyRun(headSha: string, blocking = false, app = "") {
    const [row] = await db
      .insert(verifyRuns)
      .values({
        repo: "acme/web",
        prNumber: 4,
        headSha,
        baseRef: "main",
        configSha: "d".repeat(40),
        requestedBy: "maint",
        requestKey: `k-${Math.random()}`,
        environment: "staging",
        app,
        setup: {},
        blocking,
        status: "running",
      })
      .returning({ id: verifyRuns.id });
    return { id: row?.id ?? "", repo: "acme/web", prNumber: 4, headSha, app, blocking };
  }

  const rows = () =>
    db
      .select()
      .from(findings)
      .where(eq(findings.pullRequestId, pullId))
      .orderBy(asc(findings.scenarioId));
  const events = (findingId: string) =>
    db
      .select({ type: findingEvents.type, sha: findingEvents.sha })
      .from(findingEvents)
      .where(eq(findingEvents.findingId, findingId))
      .orderBy(asc(findingEvents.createdAt));

  it("raises a failed scenario as an open verify finding, linked to its run and scenario", async () => {
    const run = await verifyRun(HEAD);
    await recordVerifyFindings(deps, run, read([failed("checkout"), passed("login")]));
    const [row, ...rest] = await rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      source: "verify",
      status: "open",
      verifyRunId: run.id,
      scenarioId: "checkout",
      fingerprint: "verify:checkout",
      raisedAtSha: HEAD,
      runId: null,
      path: null,
      line: null,
    });
    expect(row?.body).toContain("TypeError: cart is undefined");
    expect(await events(row?.id ?? "")).toEqual([{ type: "raised", sha: HEAD }]);
  });

  it("writes one raised event when a retried Finish step records the same run again", async () => {
    const run = await verifyRun(HEAD);
    await recordVerifyFindings(deps, run, read([failed("checkout")]));
    await recordVerifyFindings(deps, run, read([failed("checkout")]));
    const [row, ...rest] = await rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ status: "open", verifyRunId: run.id });
    expect(await events(row?.id ?? "")).toEqual([{ type: "raised", sha: HEAD }]);
  });

  it("closes it when a later run passes the same scenario ID, and opens it again if it fails", async () => {
    await recordVerifyFindings(deps, await verifyRun(HEAD), read([failed("checkout")]));
    // A renamed scenario is another ID: it closes nothing.
    await recordVerifyFindings(deps, await verifyRun(LATER), read([passed("checkout-v2")]));
    expect((await rows()).map((row) => row.status)).toEqual(["open"]);
    const later = await verifyRun(LATER);
    await recordVerifyFindings(deps, later, read([passed("checkout")]));
    const [closed] = await rows();
    expect(closed?.status).toBe("fixed");
    expect(await events(closed?.id ?? "")).toEqual([
      { type: "raised", sha: HEAD },
      { type: "fixed", sha: LATER },
    ]);
    const again = await verifyRun(LATER);
    await recordVerifyFindings(deps, again, read([failed("checkout")]));
    const [reopened, ...rest] = await rows();
    expect(rest).toEqual([]);
    expect(reopened).toMatchObject({ status: "open", verifyRunId: again.id });
  });

  it("leaves one a person declined as it is, whatever later runs say", async () => {
    await recordVerifyFindings(deps, await verifyRun(HEAD), read([failed("checkout")]));
    const [row] = await rows();
    const declined = (await withTenant(db, DEFAULT_TENANT_ID, (tx) =>
      tx.execute(
        sql`select lgtmoose_decline_finding(${row?.id ?? ""}::uuid, 'maint', 'flaky page', false) as done`,
      ),
    )) as unknown as { rows: { done: unknown }[] };
    expect(declined.rows[0]?.done).toBe(true);
    await recordVerifyFindings(deps, await verifyRun(LATER), read([failed("checkout")]));
    await recordVerifyFindings(deps, await verifyRun(LATER), read([passed("checkout")]));
    const [kept] = await rows();
    expect(kept?.status).toBe("declined");
  });

  it("is never read by line-based tracking, the recheck's fix claims, or the closed list", async () => {
    await recordVerifyFindings(deps, await verifyRun(HEAD), read([failed("checkout")]));
    // A declined one too, for the closed list.
    await recordVerifyFindings(deps, await verifyRun(HEAD), read([failed("search")]));
    const search = (await rows()).find((row) => row.scenarioId === "search");
    const declinedSearch = (await withTenant(db, DEFAULT_TENANT_ID, (tx) =>
      tx.execute(
        sql`select lgtmoose_decline_finding(${search?.id ?? ""}::uuid, 'maint', 'not a bug', false) as done`,
      ),
    )) as unknown as { rows: { done: unknown }[] };
    expect(declinedSearch.rows[0]?.done).toBe(true);
    // Our own line-based finding beside them, so the reads aren't just empty.
    await db.insert(findings).values({
      pullRequestId: pullId,
      fingerprint: "self-1",
      ruleCategory: "correctness",
      severity: "should_fix",
      path: "src/cart.ts",
      line: 4,
      side: "RIGHT",
      title: "A bug",
      body: "Body.",
      raisedAtSha: HEAD,
    });
    const tracked = drizzleFindingStore(db);
    // What post's `standing()`, the recheck and prepare follow.
    expect((await tracked.trackedFindings(pullId)).map((row) => row.fingerprint)).toEqual([
      "self-1",
    ]);
    expect(await tracked.closedFindings(pullId)).toEqual([]);
    // A fix claim on a verify finding never asks for a recheck either.
    const [checkout] = await rows();
    await db
      .update(findings)
      .set({ fixClaimedAt: new Date(), fixClaimedBy: "maint" })
      .where(eq(findings.id, checkout?.id ?? ""));
    const conversation = drizzleConversationStore(db);
    expect(await conversation.pendingFixClaims?.("acme/web", 4, LATER, true)).toBe(false);
  });

  it("counts only open verify findings a blocking run raised, for the review's decision", async () => {
    const tracked = drizzleFindingStore(db);
    await recordVerifyFindings(deps, await verifyRun(HEAD), read([failed("search")]));
    expect(await tracked.openVerifyBlocking?.(pullId)).toBe(0);
    await recordVerifyFindings(
      deps,
      await verifyRun(HEAD, true),
      read([failed("checkout"), failed("login")]),
    );
    expect((await rows()).map((row) => [row.scenarioId, row.severity])).toEqual([
      ["checkout", "blocking"],
      ["login", "blocking"],
      ["search", "should_fix"],
    ]);
    expect(await tracked.openVerifyBlocking?.(pullId)).toBe(2);
    // Passed later: closed, so it no longer counts. Failed again by a run without blocking: it
    // takes that run's severity.
    await recordVerifyFindings(deps, await verifyRun(LATER, true), read([passed("checkout")]));
    await recordVerifyFindings(deps, await verifyRun(LATER), read([failed("login")]));
    expect(await tracked.openVerifyBlocking?.(pullId)).toBe(0);
  });

  it("keeps each app's findings apart: a pass in one app never closes another's (NIC-1873)", async () => {
    const tracked = drizzleFindingStore(db);
    await recordVerifyFindings(
      deps,
      await verifyRun(HEAD, true, "web"),
      read([failed("checkout")]),
    );
    await recordVerifyFindings(
      deps,
      await verifyRun(HEAD, true, "api"),
      read([failed("checkout")]),
    );
    await recordVerifyFindings(deps, await verifyRun(HEAD, true), read([failed("checkout")]));
    const keyed = async () =>
      (await rows())
        .map((row) => [row.fingerprint, row.status, row.title])
        .sort(([a], [b]) => String(a).localeCompare(String(b)));
    expect(await keyed()).toEqual([
      ["verify:api:checkout", "open", "Verify scenario failed in api: Scenario checkout"],
      ["verify:checkout", "open", "Verify scenario failed: Scenario checkout"],
      ["verify:web:checkout", "open", "Verify scenario failed in web: Scenario checkout"],
    ]);
    // The decision counts every app's open blocking findings.
    expect(await tracked.openVerifyBlocking?.(pullId)).toBe(3);
    // A pass in web closes web's only; a fail in api leaves web's closed and doesn't touch it.
    await recordVerifyFindings(
      deps,
      await verifyRun(LATER, true, "web"),
      read([passed("checkout")]),
    );
    await recordVerifyFindings(
      deps,
      await verifyRun(LATER, true, "api"),
      read([failed("checkout")]),
    );
    expect((await keyed()).map(([key, status]) => [key, status])).toEqual([
      ["verify:api:checkout", "open"],
      ["verify:checkout", "open"],
      ["verify:web:checkout", "fixed"],
    ]);
    expect(await tracked.openVerifyBlocking?.(pullId)).toBe(2);
    // The single app's pass closes the single app's only.
    await recordVerifyFindings(deps, await verifyRun(LATER, true), read([passed("checkout")]));
    expect((await keyed()).map(([key, status]) => [key, status])).toEqual([
      ["verify:api:checkout", "open"],
      ["verify:checkout", "fixed"],
      ["verify:web:checkout", "fixed"],
    ]);
    expect(await tracked.openVerifyBlocking?.(pullId)).toBe(1);
  });

  it("records a completed run's findings when it finishes, settles the run, and posts once", async () => {
    const objects = new Map<string, string>();
    const posted: { installationId: number; number: number; body: string }[] = [];
    const runs = drizzleVerifyRunStore(db);
    // Prepare records the nonce; the executor copies it into the result.
    const finish = async (id: string, scenarios: unknown[], nonce = `nonce-${id}`) => {
      await runs.begin(id, `nonce-${id}`);
      objects.set(
        verifyRunKeys(id).result,
        JSON.stringify({ ...JSON.parse(stored(scenarios)), nonce }),
      );
      return finishVerifyRun(
        {
          store: {
            getText: async (key: string) => objects.get(key),
            delete: async (key: string) => void objects.delete(key),
          } as never,
          log: () => undefined,
          github: (async (installationId: number) => ({
            conversation: {
              comment: async (target: { number: number }, body: string) => {
                posted.push({ installationId, number: target.number, body });
              },
            },
          })) as never,
          verifyRuns: runs,
          verifyFindings: store,
          verifyCompute: { hourlyUsd: async () => 1, taskTimes: async () => undefined },
        },
        id,
      );
    };
    const status = async (id: string) =>
      (await db.select().from(verifyRuns).where(eq(verifyRuns.id, id)))[0]?.status;
    // A result that isn't this run's: blocked, and no finding is raised.
    const forged = await verifyRun(HEAD);
    await finish(forged.id, [failed("checkout")], "nonce-other");
    expect(await status(forged.id)).toBe("blocked");
    // What says whether prepare checks a run again (NIC-1987).
    expect((await runs.get(forged.id))?.requestKey).toMatch(/^k-/);
    expect(await rows()).toEqual([]);
    posted.length = 0;
    const first = await verifyRun(HEAD);
    await finish(first.id, [failed("checkout"), passed("login")]);
    expect(await status(first.id)).toBe("failed");
    expect((await rows()).map((row) => [row.scenarioId, row.status])).toEqual([
      ["checkout", "open"],
    ]);
    const second = await verifyRun(LATER);
    await finish(second.id, [passed("checkout"), passed("login")]);
    expect(await status(second.id)).toBe("passed");
    expect((await rows()).map((row) => [row.scenarioId, row.status])).toEqual([
      ["checkout", "fixed"],
    ]);
    // As the installation the PR's row records, once per run: a repeated finish posts nothing.
    await finish(second.id, [passed("checkout"), passed("login")]);
    expect(posted.map(({ installationId, number }) => [installationId, number])).toEqual([
      [7, 4],
      [7, 4],
    ]);
    expect(posted[0]?.body).toContain("### LGTMoose verify run failed");
    expect(posted[1]?.body).toContain("### LGTMoose verify run passed");
  });

  it("asks for the decision when a run without verify.blocking closed or lowered a blocking finding, a retry too (NIC-1616, NIC-2105)", async () => {
    const objects = new Map<string, string>();
    const sent: string[] = [];
    const comments: string[] = [];
    const runs = drizzleVerifyRunStore(db);
    /** Finishes the run; `dies` stops it once its findings are recorded, before it asks. */
    const finish = async (id: string, scenarios: unknown[], dies = false) => {
      objects.set(
        verifyRunKeys(id).result,
        JSON.stringify({ ...JSON.parse(stored(scenarios)), nonce: `nonce-${id}` }),
      );
      const verifyFindings = !dies
        ? store
        : {
            ...store,
            releasedBlocking: async () => {
              throw new Error("the task died");
            },
          };
      await finishVerifyRun(
        {
          store: {
            getText: async (key: string) => objects.get(key),
            delete: async () => undefined,
          } as never,
          log: () => undefined,
          github: (async () => ({
            conversation: { comment: async (_: unknown, body: string) => void comments.push(body) },
            reader: { pull: async () => ({ headSha: LATER, state: "open", author: "dev" }) },
          })) as never,
          verifyRuns: runs,
          verifyFindings,
          verifyCompute: { hourlyUsd: async () => 1, taskTimes: async () => undefined },
          reviewQueue: { send: async (job) => void sent.push(job.deliveryId) },
        },
        id,
      );
    };
    const started = async (blocking = false) => {
      const run = await verifyRun(LATER, blocking);
      await runs.begin(run.id, `nonce-${run.id}`);
      return run.id;
    };
    await recordVerifyFindings(deps, await verifyRun(HEAD, true), read([failed("checkout")]));
    await recordVerifyFindings(deps, await verifyRun(HEAD), read([failed("search")]));

    // Closing a should-fix finding asks for nothing.
    await finish(await started(), [passed("search")]);
    expect(sent).toEqual([]);

    // The first attempt closes the finding and dies before asking; its retry asks.
    const closing = await started();
    await expect(finish(closing, [passed("checkout")], true)).rejects.toThrow("the task died");
    expect((await rows()).map((row) => [row.scenarioId, row.status])).toEqual([
      ["checkout", "fixed"],
      ["search", "fixed"],
    ]);
    expect(sent).toEqual([]);
    await finish(closing, [passed("checkout")]);
    expect(sent).toEqual([`verify-${closing}`]);

    // A finish of the settled run asks nothing more, nor does a later run that closes nothing.
    await finish(closing, [passed("checkout")]);
    await finish(await started(), [passed("checkout")]);
    expect(sent).toEqual([`verify-${closing}`]);

    // Failing a closed one again lowers nothing: no decision counted it.
    await finish(await started(), [failed("checkout")]);
    expect(sent).toEqual([`verify-${closing}`]);
    expect(comments.at(-1)).toContain("This run's findings don't change the review's decision");

    // An open blocking finding a run raises again as should-fix (NIC-2105): the attempt that
    // lowered it dies, and its retry asks, even when another run raised it again in between.
    await finish(await started(true), [failed("checkout")]);
    sent.length = 0;
    const lowering = await started();
    await expect(finish(lowering, [failed("checkout")], true)).rejects.toThrow("the task died");
    expect((await rows())[0]).toMatchObject({ severity: "should_fix", status: "open" });
    expect(sent).toEqual([]);
    await finish(await started(), [failed("checkout")]);
    expect(sent).toEqual([]);
    await finish(lowering, [failed("checkout")]);
    expect(sent).toEqual([`verify-${lowering}`]);
    expect(comments.at(-1)).toContain("raised it again as should-fix");

    // A blocking finding of another scenario, untouched by the run, asks for nothing.
    await finish(await started(true), [failed("cart")]);
    sent.length = 0;
    await finish(await started(), [failed("checkout")]);
    expect(sent).toEqual([]);
  });

  it("finds the PR by its name in any case, and says when it has no row", async () => {
    expect(await store.openVerifyFindings("ACME/web", 4)).toEqual({
      pullRequestId: pullId,
      findings: [],
    });
    expect(await store.openVerifyFindings("acme/web", 5)).toBeUndefined();
  });

  it("reads the reviewed record of a PR that has two (NIC-2132)", async () => {
    const row = { installationId: 7, number: 6, author: "dev", headSha: HEAD, baseSha: HEAD };
    const [, record] = await db
      .insert(pullRequests)
      .values([
        { ...row, repo: "Acme/Web" },
        { ...row, repo: "acme/web", lastReviewedSha: HEAD },
      ])
      .returning({ id: pullRequests.id });
    expect((await store.openVerifyFindings("acme/web", 6))?.pullRequestId).toBe(record?.id);
  });
});
