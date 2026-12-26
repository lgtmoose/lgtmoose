import type pg from "pg";
import { describe, expect, it } from "vitest";

import { liveHtml } from "./live-page.js";
import {
  assembleLive,
  liveState,
  LIVE_CHANNEL_LIMIT,
  LIVE_FINISHED_SHOWN,
  LIVE_TURN_LIMIT,
  mergeJobRows,
  readLiveRows,
  startOfDay,
  UNOFFERED_TOOL,
  type JobRow,
  type LiveRows,
  type SpendRow,
} from "./live.js";

const NOW = new Date("2026-12-16T12:00:00Z");
const OPTIONS = {
  caps: { maxToolCalls: 20, maxTokens: 400_000, maxSeconds: 120, maxCostUsd: 1 },
  maxAttempts: 3,
};

function at(time: string, day = "2026-12-16"): Date {
  return new Date(`${day}T${time}Z`);
}

function job(id: string, fields: Partial<JobRow>): JobRow {
  return {
    id,
    state: "done",
    attempts: 1,
    dropReason: null,
    interruptReason: null,
    workspaceId: "T1",
    channelId: "C1",
    userId: "U1",
    receivedAt: fields.enqueuedAt ?? at("10:00:00"),
    enqueuedAt: at("10:00:00"),
    runAfter: at("10:00:00"),
    leaseUntil: null,
    ...fields,
  };
}

function spend(fields: Partial<SpendRow>): SpendRow {
  return {
    workspaceId: "T1",
    channelId: "C1",
    userId: "U1",
    reservedUsd: 1,
    costUsd: null,
    createdAt: at("10:00:00"),
    settledAt: null,
    ...fields,
  };
}

/** A day with a turn in every state, two tool calls on the running one, and one from yesterday. */
const ROWS: LiveRows = {
  jobs: [
    job("1", { state: "queued", attempts: 0, enqueuedAt: at("11:59:50") }),
    job("2", { state: "running", channelId: "C2", userId: "U2", enqueuedAt: at("11:59:00") }),
    job("3", { userId: "U3", enqueuedAt: at("10:00:00") }),
    job("4", { enqueuedAt: at("09:00:00") }),
    job("5", { state: "queued", channelId: "C3", userId: "U4", enqueuedAt: at("11:00:00") }),
    job("6", { state: "dropped", attempts: 0, dropReason: "superseded" }),
    job("7", { state: "failed", attempts: 3, userId: "U5" }),
    job("8", { enqueuedAt: at("10:00:00", "2026-12-15"), userId: "U6" }),
  ],
  spend: [
    spend({ channelId: "C2", userId: "U2", createdAt: at("11:59:02") }),
    spend({ userId: "U3", createdAt: at("10:00:01"), costUsd: 0.25, settledAt: at("10:00:31") }),
    spend({
      channelId: "C3",
      userId: "U4",
      createdAt: at("11:00:01"),
      costUsd: 1,
      settledAt: at("11:00:20"),
    }),
    spend({
      userId: "U6",
      createdAt: at("10:00:01", "2026-12-15"),
      costUsd: 0.5,
      settledAt: at("10:00:09", "2026-12-15"),
    }),
  ],
  runs: [
    { runId: "run-2", workspaceId: "T1", userId: "U2", createdAt: at("11:59:03") },
    { runId: "run-3", workspaceId: "T1", userId: "U3", createdAt: at("10:00:02") },
  ],
  calls: [
    {
      runId: "run-2",
      tool: "linear__get_issue",
      outcome: "ok",
      at: at("11:59:20"),
      resultBytes: 9,
    },
    { runId: "run-2", tool: "github__search", outcome: "ok", at: at("11:59:10"), resultBytes: 40 },
    {
      runId: "run-3",
      tool: "sentry__issues",
      outcome: "tool-failed",
      at: at("10:00:05"),
      resultBytes: null,
    },
  ],
  channels: [
    { channelId: "C1", pausedAt: null, enabledAt: at("08:00:00"), enabledBy: "U0ADMIN" },
    { channelId: "C9", pausedAt: at("09:30:00"), enabledAt: at("08:00:00"), enabledBy: null },
  ],
};

describe("liveState", () => {
  it("names each queue state, and a turn queued again after a start as retrying", () => {
    expect(liveState("queued", 0)).toBe("queued");
    expect(liveState("queued", 1)).toBe("retrying");
    expect(liveState("running", 1)).toBe("running");
    expect(liveState("interrupted", 1)).toBe("stopping");
    expect(liveState("done", 1)).toBe("done");
    expect(liveState("dropped", 0)).toBe("dropped");
    expect(liveState("failed", 3)).toBe("failed");
    expect(liveState("running", 1, at("11:59:00"), NOW)).toBe("stalled");
    expect(liveState("interrupted", 1, at("11:59:00"), NOW)).toBe("stalled");
    expect(liveState("running", 1, at("12:01:00"), NOW)).toBe("running");
  });
});

describe("assembleLive (NIC-1867)", () => {
  const view = assembleLive(ROWS, NOW, OPTIONS);
  const turn = (id: string) => [...view.open, ...view.finished].find((t) => t.id === id)!;

  it("lists open turns oldest first and today's finished turns newest first", () => {
    expect(view.open.map((t) => t.id)).toEqual(["5", "2", "1"]);
    expect(view.finished.map((t) => t.id)).toEqual(["3", "6", "7", "4"]);
    expect(view.finished.some((t) => t.id === "8")).toBe(false);
  });

  it("times how long a turn waited and ran", () => {
    expect(turn("1")).toMatchObject({ state: "queued", waitedSeconds: 10, ranSeconds: undefined });
    expect(turn("2")).toMatchObject({ state: "running", waitedSeconds: 2, ranSeconds: 58 });
    expect(turn("3")).toMatchObject({
      state: "done",
      waitedSeconds: 1,
      ranSeconds: 30,
      endedAt: at("10:00:31"),
    });
    expect(turn("5")).toMatchObject({ state: "retrying", waitedSeconds: 1, costUsd: 1 });
  });

  it("puts each start's tool calls, in order, and spend on its turn", () => {
    expect(turn("2").calls.map((c) => c.tool)).toEqual(["github__search", "linear__get_issue"]);
    expect(turn("2")).toMatchObject({ latestCalls: 2, costUsd: 0, heldUsd: 1 });
    expect(turn("3").calls).toEqual([
      { tool: UNOFFERED_TOOL, outcome: "tool-failed", at: at("10:00:05"), resultBytes: null },
    ]);
    expect(turn("3")).toMatchObject({ costUsd: 0.25, heldUsd: 0, spentNothing: false });
    expect(turn("6")).toMatchObject({ state: "dropped", reason: "superseded" });
  });

  it("marks a done turn with no start matched to it", () => {
    expect(turn("4")).toMatchObject({ state: "done", spentNothing: true, ranSeconds: undefined });
    expect(turn("7")).toMatchObject({ state: "failed", spentNothing: false });
  });

  it("totals today's turns and spend, leaving out yesterday's", () => {
    expect(view.today).toEqual({
      turns: 7,
      done: 2,
      spentNothing: 1,
      failed: 1,
      dropped: 1,
      open: 3,
      costUsd: 1.25,
      heldUsd: 1,
    });
    expect(view.truncated).toBe(false);
  });

  it("lists paused channels and channels turned on", () => {
    expect(view.pausedChannels).toEqual([{ channelId: "C9", pausedAt: at("09:30:00") }]);
    expect(view.enabledChannels.map((c) => c.channelId)).toEqual(["C1", "C9"]);
  });

  it("says when a read reached its limit", () => {
    const many = Array.from({ length: LIVE_TURN_LIMIT }, (_, i) => job(String(i), {}));
    expect(assembleLive({ ...ROWS, jobs: many }, NOW, OPTIONS).truncated).toBe(true);
  });

  it("shows the newest finished turns and says how many finished", () => {
    const many = Array.from({ length: LIVE_FINISHED_SHOWN + 5 }, (_, i) =>
      job(String(i), { state: "done", enqueuedAt: new Date(at("01:00:00").getTime() + i * 1000) }),
    );
    const view = assembleLive({ ...ROWS, jobs: many }, NOW, OPTIONS);
    expect(view.finished).toHaveLength(LIVE_FINISHED_SHOWN);
    expect(view.finished[0]!.id).toBe(String(LIVE_FINISHED_SHOWN + 4));
    expect(view.finishedCount).toBe(LIVE_FINISHED_SHOWN + 5);
    expect(liveHtml(view, undefined, new Map())).toContain(
      `The newest ${LIVE_FINISHED_SHOWN} of ${LIVE_FINISHED_SHOWN + 5} finished turns that were queued today.`,
    );
  });

  it("starts the day at midnight UTC", () => {
    expect(startOfDay(new Date("2026-12-16T23:59:59.999Z"))).toEqual(at("00:00:00"));
  });
});

describe("liveHtml (NIC-1867)", () => {
  it("shows turns, their calls against the caps, the pauses and the totals", () => {
    const html = liveHtml(
      assembleLive(ROWS, NOW, OPTIONS),
      {
        pausedBy: "U0ADMIN",
        pausedAt: at("11:00:00"),
      },
      new Map(),
    );
    expect(html).toContain('<span class="pill warn">retrying</span>');
    expect(html).toContain("<h2>Queued today and finished</h2>");
    // An error notice's turn is often stored as done, so the tab says so (NIC-2578).
    expect(html).toContain("Out of attempts");
    expect(html).toContain("so the failed count isn't all of them");
    expect(html).toContain("58s / 120s");
    expect(html).toContain("2 / 20");
    expect(html).toContain("$0.00 + $1.00 held");
    expect(html).toContain("<code>github__search</code>");
    expect(html).toContain("Paused everywhere</strong> by <code>U0ADMIN</code>");
    expect(html).toContain(
      "7 turns: 2 done, 3 queued or running, 1 dropped, 1 failed (out of attempts).",
    );
    expect(html).toContain("1 done with no start matched");
    expect(html).toContain("or its asker was forgotten today (see below)");
    expect(html).toContain("takes their id off their spend");
    expect(html).not.toContain("finished turns that were queued today.</p>");
    expect(html).toContain("$1.25 spent by finished turns, $1.00 held");
  });

  it("escapes every id and name from the database", () => {
    const rows: LiveRows = {
      ...ROWS,
      jobs: [
        job("<1>", {
          state: "running",
          channelId: "C<script>",
          userId: "U\"'&",
          enqueuedAt: at("11:59:00"),
        }),
      ],
      spend: [spend({ channelId: "C<script>", userId: "U\"'&", createdAt: at("11:59:01") })],
      runs: [{ runId: "r", workspaceId: "T1", userId: "U\"'&", createdAt: at("11:59:02") }],
      calls: [
        { runId: "r", tool: "<img src=x>", outcome: "ok", at: at("11:59:03"), resultBytes: 1 },
        { runId: "r", tool: "x", outcome: "<b>", at: at("11:59:04"), resultBytes: 1 },
      ],
      channels: [{ channelId: "C<i>", pausedAt: at("09:00:00"), enabledAt: null, enabledBy: null }],
    };
    const html = liveHtml(
      assembleLive(rows, NOW, OPTIONS),
      {
        pausedBy: "<u>",
        pausedAt: at("11:00:00"),
      },
      new Map(),
    );
    for (const raw of ["<script>", "<img", "<b>", "<i>", "<u>", "<1>", "U\"'&"]) {
      expect(html).not.toContain(raw);
    }
    expect(html).toContain("C&lt;script&gt;");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("U&quot;&#39;&amp;");
  });

  it("gives each start to its own turn when a newer one took an older one's place (NIC-2571)", () => {
    const enqueuedAt = at("10:00:00");
    const view = assembleLive(
      {
        ...ROWS,
        jobs: [
          job("1", { state: "dropped", dropReason: "superseded", enqueuedAt }),
          job("2", { enqueuedAt, receivedAt: at("10:02:00") }),
        ],
        spend: [
          spend({ costUsd: 0.1, createdAt: at("10:00:01"), settledAt: at("10:00:09") }),
          spend({ costUsd: 0.5, createdAt: at("10:03:00"), settledAt: at("10:03:20") }),
        ],
        runs: [],
        calls: [],
      },
      NOW,
      OPTIONS,
    );
    expect(Object.fromEntries(view.finished.map((turn) => [turn.id, turn.costUsd]))).toEqual({
      "1": 0.1,
      "2": 0.5,
    });
  });

  it("holds no message text: a turn's view has only ids, states, times and amounts", () => {
    const view = assembleLive(ROWS, NOW, OPTIONS);
    for (const turn of [...view.open, ...view.finished]) {
      expect(Object.keys(turn).sort()).toEqual(
        [
          "attempts",
          "calls",
          "channelId",
          "costUsd",
          "endedAt",
          "enqueuedAt",
          "heldUsd",
          "id",
          "latestCalls",
          "ranSeconds",
          "reason",
          "spentNothing",
          "startedAt",
          "state",
          "userId",
          "waitedSeconds",
        ].sort(),
      );
      for (const call of turn.calls) {
        expect(Object.keys(call).sort()).toEqual(["at", "outcome", "resultBytes", "tool"]);
      }
    }
  });
});

describe("review round 1 fixes (NIC-1867)", () => {
  it("shows a running turn past its lease as stalled, with no growing Ran", () => {
    const view = assembleLive(
      {
        jobs: [
          job("1", { state: "running", leaseUntil: at("11:50:00"), enqueuedAt: at("11:45:00") }),
        ],
        spend: [spend({ createdAt: at("11:45:01") })],
        runs: [],
        calls: [],
        channels: [],
      },
      NOW,
      OPTIONS,
    );
    expect(view.open[0]).toMatchObject({ state: "stalled", ranSeconds: undefined, heldUsd: 1 });
  });

  const empty: LiveRows = { jobs: [], spend: [], runs: [], calls: [], channels: [] };

  it("doesn't count a crashed start of a retrying turn as running", () => {
    const view = assembleLive(
      {
        ...empty,
        jobs: [job("1", { state: "queued", attempts: 1, enqueuedAt: at("11:00:00") })],
        spend: [spend({ createdAt: at("11:00:01") })],
      },
      NOW,
      OPTIONS,
    );
    const turn = view.open[0]!;
    expect(turn.state).toBe("retrying");
    expect(turn.ranSeconds).toBeUndefined();
    expect(turn.heldUsd).toBe(1);
  });

  it("shows a refused call's tool as not offered, never the name the model sent", () => {
    const rows: LiveRows = {
      ...empty,
      jobs: [job("1", { state: "running", enqueuedAt: at("11:59:00") })],
      spend: [spend({ createdAt: at("11:59:01") })],
      runs: [{ runId: "r1", workspaceId: "T1", userId: "U1", createdAt: at("11:59:02") }],
      calls: [
        {
          runId: "r1",
          tool: "the customer list",
          outcome: "tool-not-allowed",
          at: at("11:59:03"),
          resultBytes: null,
        },
        {
          runId: "r1",
          tool: "anything",
          outcome: "token-invalid",
          at: at("11:59:04"),
          resultBytes: null,
        },
        {
          runId: "r1",
          tool: "linear__made up",
          outcome: "tool-failed",
          at: at("11:59:05"),
          resultBytes: null,
        },
        { runId: "r1", tool: "github__search", outcome: "ok", at: at("11:59:06"), resultBytes: 10 },
        {
          runId: "r1",
          tool: "linear__save_issue",
          outcome: "held-for-approval",
          at: at("11:59:07"),
          resultBytes: null,
        },
      ],
    };
    const view = assembleLive(rows, NOW, OPTIONS);
    expect(view.open[0]!.calls.map((c) => c.tool)).toEqual([
      UNOFFERED_TOOL,
      UNOFFERED_TOOL,
      UNOFFERED_TOOL,
      "github__search",
      "linear__save_issue",
    ]);
    expect(liveHtml(view, undefined, new Map())).not.toContain("the customer list");
    expect(liveHtml(view, undefined, new Map())).not.toContain("made up");
  });

  it("says rows may be missing when a channel list is cut off", () => {
    const channels = Array.from({ length: LIVE_CHANNEL_LIMIT + 1 }, (_, i) => ({
      channelId: `C${i}`,
      pausedAt: null,
      enabledAt: new Date(NOW.getTime() - i * 1000),
      enabledBy: "U1",
    }));
    const view = assembleLive({ ...empty, channels }, NOW, OPTIONS);
    expect(view.enabledChannels).toHaveLength(LIVE_CHANNEL_LIMIT);
    expect(view.enabledChannels[0]!.channelId).toBe("C0");
    expect(view.truncated).toBe(true);
    expect(assembleLive({ ...empty, channels: channels.slice(1) }, NOW, OPTIONS).truncated).toBe(
      false,
    );
  });
});

describe("readLiveRows's turn reads (NIC-1886)", () => {
  function dbJob(id: string, state: string, enqueuedAt: Date) {
    return {
      id,
      state,
      attempts: 1,
      drop_reason: null,
      interrupt_reason: null,
      workspace_id: "T1",
      channel_id: "C1",
      user_id: "U1",
      received_at: enqueuedAt,
      enqueued_at: enqueuedAt,
      run_after: enqueuedAt,
      lease_until: null,
    };
  }

  /** A pool that answers the open turns read and the since read, and records every query. */
  function fakePool(open: readonly object[], since: readonly object[]) {
    const queries: { text: string; values: readonly unknown[] }[] = [];
    const pool = {
      query: async (text: string, values: readonly unknown[] = []) => {
        queries.push({ text, values });
        if (text.includes("from coworker_turn_jobs") && text.includes("enqueued_at >= $1")) {
          return { rows: since };
        }
        if (text.includes("from coworker_turn_jobs")) return { rows: open };
        return { rows: [] };
      },
    };
    return { pool: pool as unknown as pg.Pool, queries };
  }

  const squash = (text: string) => text.replace(/\s+/g, " ");

  it("reads open turns by the open index's own predicate, and the rest since the day began", async () => {
    const { pool, queries } = fakePool([], []);
    const since = startOfDay(NOW);
    await readLiveRows(pool, since);
    const jobReads = queries.filter((q) => q.text.includes("from coworker_turn_jobs"));
    expect(jobReads).toHaveLength(2);
    const [open, rest] = jobReads.map((q) => ({ ...q, text: squash(q.text) }));
    // Matches `coworker_turn_jobs_open` exactly, with no `or` that would stop Postgres using it.
    expect(open!.text).toContain(
      "where kind <> 'stop' and state in ('queued', 'running', 'interrupted') order by id asc",
    );
    expect(open!.text).not.toMatch(/\bor\b/);
    expect(open!.values).toEqual([LIVE_TURN_LIMIT]);
    expect(rest!.text).toContain(
      "where kind <> 'stop' and enqueued_at >= $1 and state not in ('queued', 'running', 'interrupted') order by id desc",
    );
    expect(rest!.values).toEqual([since, LIVE_TURN_LIMIT]);
    // Neither read takes the job as a whole: only its ids, states and times.
    for (const read of jobReads) expect(read.text).not.toMatch(/select[^;]*\bjob,/);
  });

  it("starts the since read only once the open read has answered", async () => {
    // A turn never reopens: read the open ones first, so one that finishes between the reads is in
    // both (kept once), never in neither.
    const order: string[] = [];
    let answerOpen: () => void = () => {};
    const pool = {
      query: async (text: string) => {
        if (!text.includes("from coworker_turn_jobs")) return { rows: [] };
        const which = text.includes("enqueued_at >= $1") ? "since" : "open";
        order.push(`${which} asked`);
        if (which === "open") await new Promise<void>((resolve) => (answerOpen = resolve));
        order.push(`${which} answered`);
        return { rows: [] };
      },
    } as unknown as pg.Pool;
    const read = readLiveRows(pool, startOfDay(NOW));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["open asked"]);
    answerOpen();
    await read;
    expect(order).toEqual(["open asked", "open answered", "since asked", "since answered"]);
  });

  it("lists open turns oldest first, then the rest newest first, each once", async () => {
    const { pool } = fakePool(
      [dbJob("3", "queued", at("09:00:00")), dbJob("7", "running", at("11:00:00"))],
      // 7 finished between the two reads, so it is in both.
      [
        dbJob("9", "done", at("11:30:00")),
        dbJob("7", "done", at("11:00:00")),
        dbJob("4", "failed", at("10:00:00")),
      ],
    );
    const rows = await readLiveRows(pool, startOfDay(NOW));
    expect(rows.jobs.map((j) => [j.id, j.state])).toEqual([
      ["3", "queued"],
      ["7", "running"],
      ["9", "done"],
      ["4", "failed"],
    ]);
  });

  it("reads at most the turn limit, open turns first, so the tab still says it was cut off", () => {
    const open = Array.from({ length: LIVE_TURN_LIMIT - 2 }, (_, i) => ({ id: `o${i}` }));
    const since = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}` }));
    const merged = mergeJobRows(open, since);
    expect(merged).toHaveLength(LIVE_TURN_LIMIT);
    expect(merged.slice(-3).map((r) => r.id)).toEqual([`o${LIVE_TURN_LIMIT - 3}`, "s0", "s1"]);
    expect(mergeJobRows([{ id: "1" }], [{ id: "2" }])).toEqual([{ id: "1" }, { id: "2" }]);
    expect(mergeJobRows([], [{ id: "2" }, { id: "2" }])).toEqual([{ id: "2" }]);
  });
});
