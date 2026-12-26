import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createPersonData } from "../privacy/person-data.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { readWriteRows, WRITES_ROW_LIMIT, type WriteRow } from "./writes.js";

/** The Writes tab's reads against a real Postgres (NIC-1901). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

/** Far ahead of the real clock, which `forget` uses: the writes held here must not have expired. */
const NOW = new Date("2100-01-08T00:00:00.000Z");
const WEEK_AGO = new Date(NOW.getTime() - 7 * 86_400_000);
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

interface Held {
  readonly state: string;
  readonly createdAt: Date;
  readonly expiresAt?: Date;
  readonly userId?: string;
  readonly personId?: string;
  readonly tool?: string;
  readonly decidedBy?: string | null;
  readonly claimedAt?: Date | null;
  readonly finishedAt?: Date | null;
  readonly failure?: string | null;
}

describe.skipIf(adminUrl === undefined)("the Writes tab's reads (NIC-1901)", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_pending_actions, coworker_write_tombstones");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  async function held(write: Held): Promise<string> {
    const id = randomUUID();
    const tool = write.tool ?? "linear__save_issue";
    const personId = write.personId ?? "p-ana";
    const decided = ["approved", "denied", "done", "failed"].includes(write.state);
    let decidedBy = write.decidedBy;
    if (decidedBy === undefined) decidedBy = decided ? personId : null;
    await pool.query(
      `insert into coworker_pending_actions (id, run_id, person_id, platform, workspace_id, user_id,
         tool, args, args_key, summary, approvers, state, created_at, expires_at, decided_by,
         decided_at, claimed_at, finished_at, failure)
       values ($1, $2, $3, 'slack', 'T1', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
         $17)`,
      [
        id,
        randomUUID(),
        personId,
        write.userId ?? "U0ANA",
        tool,
        { secret: "an argument" },
        `{"secret":"an argument","n":"${id}"}`,
        {
          title: `Run ${tool}`,
          rows: [],
          consequences: ["Sends secret: an argument"],
          destructive: true,
        },
        [personId],
        write.state,
        write.createdAt,
        write.expiresAt ?? new Date(write.createdAt.getTime() + 3_600_000),
        decidedBy,
        decided ? new Date(write.createdAt.getTime() + 60_000) : null,
        write.claimedAt ?? null,
        write.finishedAt ?? null,
        write.failure ?? null,
      ],
    );
    return id;
  }

  const outcomes = (rows: readonly WriteRow[]) => rows.map((row) => row.outcome);

  it("reads each outcome, newest first, with the card's title and never the arguments", async () => {
    await held({ state: "pending", createdAt: at(-10), expiresAt: at(50) });
    await held({ state: "pending", createdAt: at(-20), expiresAt: at(-1) });
    await held({ state: "denied", createdAt: at(-30) });
    await held({ state: "approved", createdAt: at(-40) });
    await held({ state: "approved", createdAt: at(-50), claimedAt: at(-5) });
    await held({ state: "done", createdAt: at(-60), claimedAt: at(-6), finishedAt: at(-6) });
    await held({ state: "failed", createdAt: at(-70), failure: "writes-off", finishedAt: at(-7) });
    await held({ state: "expired", createdAt: at(-80) });

    const { rows, truncated } = await readWriteRows(pool, WEEK_AGO, NOW, {});
    expect(truncated).toBe(false);
    expect(outcomes(rows)).toEqual([
      "pending",
      "expired",
      "denied",
      "approved",
      "running",
      "done",
      "failed",
      "expired",
    ]);
    expect(rows[6]).toMatchObject({
      platform: "slack",
      askerId: "U0ANA",
      tool: "linear__save_issue",
      source: "linear",
      title: "Run linear__save_issue",
      failure: "writes-off",
      decidedBy: "asker",
      finishedAt: at(-7),
    });
    expect(rows[0]).toMatchObject({ failure: null, decidedBy: null, decidedAt: null });
    expect(JSON.stringify(rows)).not.toContain("an argument");
  });

  it("names a decider who isn't the asker by their person id", async () => {
    await held({ state: "approved", createdAt: at(-1), decidedBy: "p-ben" });
    const { rows } = await readWriteRows(pool, WEEK_AGO, NOW, {});
    expect(rows[0]?.decidedBy).toBe("p-ben");
  });

  it("reads only the last week", async () => {
    await held({ state: "done", createdAt: new Date(WEEK_AGO.getTime() - 1) });
    const inWeek = await held({ state: "done", createdAt: WEEK_AGO });
    const { rows } = await readWriteRows(pool, WEEK_AGO, NOW, {});
    expect(rows.map((row) => row.id)).toEqual([inWeek]);
  });

  it("filters by the Slack user who asked and by the tool's source", async () => {
    const ana = await held({ state: "done", createdAt: at(-1) });
    const ben = await held({
      state: "done",
      createdAt: at(-2),
      userId: "U0BEN",
      personId: "p-ben",
    });
    const github = await held({ state: "done", createdAt: at(-3), tool: "github__create_issue" });
    // A source whose name starts another's isn't matched by it.
    await held({ state: "done", createdAt: at(-4), tool: "githubx__create_issue" });

    const byAna = await readWriteRows(pool, WEEK_AGO, NOW, { person: "U0ANA" });
    expect(byAna.rows.map((row) => row.id)).not.toContain(ben);
    expect(byAna.rows.map((row) => row.id)).toContain(ana);
    const byGithub = await readWriteRows(pool, WEEK_AGO, NOW, { source: "github" });
    expect(byGithub.rows.map((row) => row.id)).toEqual([github]);
    const both = await readWriteRows(pool, WEEK_AGO, NOW, { person: "U0BEN", source: "linear" });
    expect(both.rows.map((row) => row.id)).toEqual([ben]);
  });

  it("reads at most the limit, and says there were more", async () => {
    for (let i = 0; i <= WRITES_ROW_LIMIT; i++) {
      await held({ state: "done", createdAt: at(-1 - i) });
    }
    const { rows, truncated } = await readWriteRows(pool, WEEK_AGO, NOW, {});
    expect(rows).toHaveLength(WRITES_ROW_LIMIT);
    expect(truncated).toBe(true);
    expect(rows[0]?.heldAt).toEqual(at(-1));
  });

  it("shows a forgotten person's writes from their tombstones, by source but never by person (NIC-1902)", async () => {
    await held({ state: "failed", createdAt: at(-2), userId: "U0GIL", failure: "source-failed" });
    await held({
      state: "pending",
      createdAt: at(-4),
      userId: "U0GIL",
      tool: "github__create_issue",
    });
    const ana = await held({ state: "done", createdAt: at(-3) });
    // Forget runs now, so the pending write it deletes hadn't ended.
    await createPersonData(pool).forget("U0GIL", undefined);

    const { rows } = await readWriteRows(pool, WEEK_AGO, NOW, {});
    expect(rows.map((row) => [row.askerId, row.outcome, row.failure, row.tool])).toEqual([
      [null, "failed", "source-failed", "linear__save_issue"],
      ["U0ANA", "done", null, "linear__save_issue"],
      [null, "forgotten", null, "github__create_issue"],
    ]);
    expect(rows[0]).toMatchObject({
      platform: "slack",
      source: "linear",
      title: "",
      decidedBy: null,
      decidedAt: null,
      finishedAt: null,
      heldAt: at(-2),
    });
    expect(JSON.stringify(rows)).not.toContain("an argument");
    const byGithub = await readWriteRows(pool, WEEK_AGO, NOW, { source: "github" });
    expect(byGithub.rows.map((row) => row.outcome)).toEqual(["forgotten"]);
    const byPerson = await readWriteRows(pool, WEEK_AGO, NOW, { person: "U0GIL" });
    expect(byPerson.rows).toEqual([]);
    const byAna = await readWriteRows(pool, WEEK_AGO, NOW, { person: "U0ANA" });
    expect(byAna.rows.map((row) => row.id)).toEqual([ana]);
    // Older than the tab's week, a tombstone isn't read.
    expect((await readWriteRows(pool, at(-1), NOW, {})).rows).toEqual([]);
  });
});
