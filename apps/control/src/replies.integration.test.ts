import { randomBytes } from "node:crypto";
import { findings, pendingReplies, pullRequests, reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER, runMigrations } from "@lgtmoose/db/migrate";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleReplyStore } from "./replies-aws.js";
import type { PendingReply } from "./replies.js";

/**
 * Two runs taking a PR's replies at once (NIC-1210) on real Postgres, with a connection each,
 * which PGlite (one connection) can't show. Set LGTMOOSE_TEST_DATABASE_URL as for packages/db's
 * integration tests; unset, this is skipped.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;

/** The teardown's forced drop terminates open connections (57P01): expected, ignored. */
function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

describe.skipIf(adminUrl === undefined)("taking replies on real Postgres", () => {
  const database = `lgtmoose_replies_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;

  const url = () => {
    const parsed = new URL(adminUrl ?? "");
    parsed.pathname = `/${database}`;
    return parsed.toString();
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`create database ${database}`);
    } finally {
      await admin.end();
    }
    await runMigrations({ connectionString: url(), migrationsFolder: MIGRATIONS_FOLDER });
    pool = new pg.Pool({ connectionString: url(), max: 8 });
    pool.on("error", onError);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`drop database if exists ${database} with (force)`);
    } finally {
      await admin.end();
    }
  });

  /** A PR with `count` findings, a reply and an explain on each, and two running runs. */
  async function seed(number: number, count: number) {
    const db = drizzle({ client: pool });
    const [pr] = await db
      .insert(pullRequests)
      .values({
        installationId: 1,
        repo: "acme/shop",
        number,
        author: "dev",
        headSha: "h",
        baseSha: "b",
      })
      .returning({ id: pullRequests.id });
    if (pr === undefined) throw new Error("no pull request");
    const store = drizzleReplyStore(db);
    for (let i = 0; i < count; i += 1) {
      const [row] = await db
        .insert(findings)
        .values({
          pullRequestId: pr.id,
          fingerprint: `f${number}-${i}`,
          ruleCategory: "correctness",
          severity: "should_fix",
          path: "src/a.ts",
          line: i + 1,
          side: "RIGHT",
          title: "Off by one",
          body: "The loop skips the last item.",
          raisedAtSha: "h",
          source: "self",
        })
        .returning({ id: findings.id });
      if (row === undefined) throw new Error("no finding");
      const base = { repo: "acme/shop", prNumber: number, author: "dev", findingId: row.id };
      await store.add({ ...base, commentId: number * 1000 + i, body: "fixed" });
      await store.add({
        ...base,
        commentId: number * 1000 + 500 + i,
        body: "@lgtmoose explain",
        kind: "explain",
      });
    }
    const runs = await db
      .insert(reviewRuns)
      .values([
        { pullRequestId: pr.id, headSha: "h", kind: "comments", status: "running" },
        { pullRequestId: pr.id, headSha: "h", kind: "incremental", status: "running" },
      ])
      .returning({ id: reviewRuns.id });
    return { pullRequestId: pr.id, runs: runs.map((run) => run.id) };
  }

  it("answers each reply and explain once between two runs that take together", async () => {
    const { pullRequestId, runs } = await seed(1, 20);
    // Each run on its own connection, as two prepare steps are.
    const take = (runId: string, what: "reply" | "explain") =>
      drizzleReplyStore(drizzle({ client: pool })).take({ pullRequestId, runId }, 100, what);
    const taken = await Promise.all(
      runs.flatMap((runId) => [take(runId, "reply"), take(runId, "explain")]),
    );
    const ids = taken.flat().map((reply) => reply.id);
    expect(ids).toHaveLength(40);
    expect(new Set(ids).size).toBe(40);
  });

  it("never lets a take beside another claim a newer reply on a finding that one took", async () => {
    // C takes R0 on a finding; R2 arrives on it while C's take is still open; B takes.
    const { pullRequestId, runs } = await seed(3, 1);
    const [c, b] = runs;
    if (c === undefined || b === undefined) throw new Error("no runs");
    const db = drizzle({ client: pool });
    const [r0] = await db
      .select({ findingId: pendingReplies.findingId })
      .from(pendingReplies)
      .where(
        and(eq(pendingReplies.pullRequestId, pullRequestId), eq(pendingReplies.kind, "reply")),
      );
    if (r0 === undefined) throw new Error("no reply");
    const pausing = new PausingPool({ connectionString: url(), max: 2 });
    pausing.on("error", onError);
    let theirs: Promise<PendingReply[]> | undefined;
    pausing.hook = async () => {
      await drizzleReplyStore(db).add({
        repo: "acme/shop",
        prNumber: 3,
        findingId: r0.findingId,
        commentId: 3999,
        author: "dev",
        body: "and again",
      });
      theirs = drizzleReplyStore(db).take({ pullRequestId, runId: b }, 100);
      await waitForLock(pool);
    };
    try {
      const mine = await drizzleReplyStore(drizzle({ client: pausing })).take(
        { pullRequestId, runId: c },
        100,
      );
      expect(mine.map((reply) => reply.commentId)).toEqual([3000]);
      // B waited for C's take, saw its claim, and left the finding to C.
      expect(await theirs).toEqual([]);
    } finally {
      await pausing.end();
    }
    const [r2] = await db
      .select({ claimedBy: pendingReplies.claimedBy, status: pendingReplies.status })
      .from(pendingReplies)
      .where(eq(pendingReplies.githubCommentId, 3999));
    expect(r2).toEqual({ claimedBy: null, status: "pending" });
  });

  it("leaves rows a run is claiming in an open transaction to it", async () => {
    const { pullRequestId, runs } = await seed(2, 3);
    const [first, second] = runs;
    if (first === undefined || second === undefined) throw new Error("no runs");
    const pausing = new PausingPool({ connectionString: url(), max: 2 });
    pausing.on("error", onError);
    let theirs: Promise<PendingReply[]> | undefined;
    // The second run's take starts while the first's is open: it waits, then finds them claimed.
    pausing.hook = async () => {
      theirs = drizzleReplyStore(drizzle({ client: pool })).take(
        { pullRequestId, runId: second },
        100,
      );
      await waitForLock(pool);
    };
    try {
      const mine = await drizzleReplyStore(drizzle({ client: pausing })).take(
        { pullRequestId, runId: first },
        100,
      );
      expect(mine).toHaveLength(3);
      expect(await theirs).toEqual([]);
    } finally {
      await pausing.end();
    }
    const db = drizzle({ client: pool });
    const rows = await db
      .select({ claimedBy: pendingReplies.claimedBy })
      .from(pendingReplies)
      .where(eq(pendingReplies.pullRequestId, pullRequestId));
    expect(rows.filter((row) => row.claimedBy === first)).toHaveLength(3);
    expect(rows.filter((row) => row.claimedBy === second)).toHaveLength(0);
  });
});

/**
 * A pool whose connections run `hook` once, right after the claim's update (before its
 * transaction commits): a way to act while a take is under way.
 */
class PausingPool extends pg.Pool {
  hook: (() => Promise<void>) | undefined;

  override async connect(): Promise<pg.PoolClient>;
  override connect(
    callback: (
      err: Error | undefined,
      client: pg.PoolClient | undefined,
      done: (release?: unknown) => void,
    ) => void,
  ): void;
  override async connect(...args: unknown[]): Promise<pg.PoolClient> {
    if (args.length > 0) throw new Error("callbacks aren't used here");
    const client = await super.connect();
    const query = client.query.bind(client) as (...params: unknown[]) => Promise<unknown>;
    (client as { query: (...params: unknown[]) => Promise<unknown> }).query = async (
      ...params: unknown[]
    ) => {
      const result = await query(...params);
      const first = params[0];
      const text = typeof first === "string" ? first : (first as { text?: string }).text;
      const hook = this.hook;
      if (hook !== undefined && text?.startsWith('update "pending_replies" set "claimed_by"')) {
        this.hook = undefined;
        await hook();
      }
      return result;
    };
    return client;
  }
}

/** Until a query in the database waits on a lock, so the test knows the take is blocked. */
async function waitForLock(pool: pg.Pool): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await pool.query<{ waiting: number }>(
      "select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if ((rows[0]?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the second take never waited on the first");
}
