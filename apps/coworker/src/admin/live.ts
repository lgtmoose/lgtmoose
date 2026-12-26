import type pg from "pg";

/**
 * What the admin page's Live tab shows (NIC-1867): the turns queued and running, the
 * finished ones queued today, their tool calls and spend, the pauses and today's totals. It is read from the tables the
 * coworker already keeps, and holds no message text: the queue keeps none (`TurnJobSchema`), the
 * audit log keeps tool and argument names but no values, and the reader selects only ids, states,
 * times and amounts.
 */

/** A turn's caps (`coworker.caps`), to show each turn's use against them. */
export interface LiveCaps {
  readonly maxToolCalls: number;
  readonly maxTokens: number;
  readonly maxSeconds: number;
  readonly maxCostUsd: number;
}

export interface LiveOptions {
  readonly caps: LiveCaps;
  /** Starts per turn (`TURN_QUEUE_OPTIONS.maxAttempts`). */
  readonly maxAttempts: number;
}

/** At most this many turns are read: open ones first, then today's newest. */
export const LIVE_TURN_LIMIT = 500;
/** At most this many spend rows and run records are read. */
export const LIVE_ROW_LIMIT = 1000;
/** At most this many tool calls are read. */
export const LIVE_CALL_LIMIT = 2000;
/** At most this many channels of each kind (paused, turned on) are read. */
export const LIVE_CHANNEL_LIMIT = 200;

/** A row of `coworker_turn_jobs`, without the job's other fields. */
export interface JobRow {
  readonly id: string;
  /** `queued`, `running`, `interrupted`, `done`, `dropped` or `failed`. */
  readonly state: string;
  readonly attempts: number;
  readonly dropReason: string | null;
  readonly interruptReason: string | null;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string;
  /** When its message came in. `enqueuedAt` can be an older message's (`coworker_turn_jobs`). */
  readonly receivedAt: Date;
  readonly enqueuedAt: Date;
  readonly runAfter: Date;
  /** Until when a worker holds a `running` or `interrupted` turn; null otherwise. */
  readonly leaseUntil: Date | null;
}

/** A row of `coworker_spend`: one per start of a turn that passed the checks before it. */
export interface SpendRow {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly userId: string | null;
  readonly reservedUsd: number;
  readonly costUsd: number | null;
  readonly createdAt: Date;
  readonly settledAt: Date | null;
}

/** A row of `coworker_runs`: the gateway's record of one start of a turn. */
export interface RunRow {
  readonly runId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly createdAt: Date;
}

/** A row of `coworker_tool_audit`: names only, never values. */
export interface CallRow {
  readonly runId: string;
  readonly tool: string;
  readonly outcome: string;
  readonly at: Date;
  readonly resultBytes: number | null;
}

export interface ChannelRow {
  readonly channelId: string;
  readonly pausedAt: Date | null;
  readonly enabledAt: Date | null;
  readonly enabledBy: string | null;
}

export interface LiveRows {
  readonly jobs: readonly JobRow[];
  readonly spend: readonly SpendRow[];
  readonly runs: readonly RunRow[];
  readonly calls: readonly CallRow[];
  readonly channels: readonly ChannelRow[];
}

/**
 * A turn's state, from its queue state:
 * - `queued`: `queued`, never started.
 * - `retrying`: `queued` again after a start that crashed or failed, waiting out its backoff.
 * - `running`: `running`.
 * - `stopping`: `interrupted`, asked to stop by its stop button or a newer message.
 * - `done`: `done`. This includes a turn refused before it started work (paused, not admitted,
 *   not an allowed asker, over the cap), which the queue doesn't tell apart; `spentNothing` marks a
 *   finished turn with no start matched to it: one refused before it reserved its cost, or one whose
 *   start was matched to another turn of the same asker in the same channel, or whose asker was
 *   forgotten since, which blanks the id on the spend it is matched by (NIC-2268).
 * - `dropped`: `dropped`, with its reason: stopped, superseded by a newer message, or interrupted.
 * - `failed`: `failed`, out of attempts.
 * - `stalled`: `running` or `interrupted` past its lease: its worker stopped without settling it,
 *   and the queue takes it back on its next pass.
 */
export type LiveState =
  "queued" | "retrying" | "running" | "stopping" | "stalled" | "done" | "dropped" | "failed";

const OPEN_STATES: ReadonlySet<LiveState> = new Set([
  "queued",
  "retrying",
  "running",
  "stopping",
  "stalled",
]);

export interface LiveCall {
  readonly tool: string;
  readonly outcome: string;
  /** When the gateway answered it. */
  readonly at: Date;
  readonly resultBytes: number | null;
}

export interface LiveTurn {
  readonly id: string;
  readonly state: LiveState;
  /** The queue's drop or interrupt reason, if any. */
  readonly reason: string | undefined;
  readonly channelId: string;
  readonly userId: string;
  readonly attempts: number;
  readonly enqueuedAt: Date;
  /** When its latest start reserved its cost, or undefined before then. */
  readonly startedAt: Date | undefined;
  /** When its latest start recorded its cost, for a finished turn. */
  readonly endedAt: Date | undefined;
  /** Seconds from being queued to its first start, or to now while it waits. */
  readonly waitedSeconds: number;
  /** Seconds its latest start ran, to now while it runs, or undefined before it started. */
  readonly ranSeconds: number | undefined;
  /** Each start's tool calls, in order. */
  readonly calls: readonly LiveCall[];
  /** Tool calls in its latest start, which the cap counts. */
  readonly latestCalls: number;
  /** What its finished starts cost. */
  readonly costUsd: number;
  /** What a start still running holds of the month's cap, its cost cap, until it ends. */
  readonly heldUsd: number;
  /** A done turn that never reserved its cost: refused, paused or failed before starting work. */
  readonly spentNothing: boolean;
}

export interface LiveTotals {
  readonly turns: number;
  readonly done: number;
  /** Done turns that never reserved their cost: refusals and failures before starting work. */
  readonly spentNothing: number;
  readonly failed: number;
  readonly dropped: number;
  readonly open: number;
  readonly costUsd: number;
  readonly heldUsd: number;
}

export interface LiveView {
  readonly asOf: Date;
  readonly caps: LiveCaps;
  readonly maxAttempts: number;
  /** Queued, retrying, running and stopping turns, oldest first. */
  readonly open: readonly LiveTurn[];
  /** The finished turns that were queued today, newest first. */
  readonly finished: readonly LiveTurn[];
  /** How many turns queued today finished; `finished` holds the newest `LIVE_FINISHED_SHOWN` of them. */
  readonly finishedCount: number;
  readonly today: LiveTotals;
  readonly pausedChannels: readonly { readonly channelId: string; readonly pausedAt: Date }[];
  readonly enabledChannels: readonly {
    readonly channelId: string;
    readonly enabledAt: Date;
    readonly enabledBy: string | null;
  }[];
  /** A read reached its limit, so the lists and totals may be missing rows. */
  readonly truncated: boolean;
}

/** Midnight UTC at the start of `now`'s day: the usage page's days are UTC too. */
export function startOfDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The queue state as the Live tab names it. */
export function liveState(
  state: string,
  attempts: number,
  leaseUntil: Date | null = null,
  now: Date = new Date(),
): LiveState {
  const lapsed = leaseUntil !== null && leaseUntil.getTime() <= now.getTime();
  if ((state === "running" || state === "interrupted") && lapsed) return "stalled";
  switch (state) {
    case "queued":
      return attempts > 0 ? "retrying" : "queued";
    case "running":
      return "running";
    case "interrupted":
      return "stopping";
    case "done":
      return "done";
    case "dropped":
      return "dropped";
    default:
      return "failed";
  }
}

/** A turn job's row as `readLiveRows` selects it. */
interface JobDbRow {
  readonly id: string;
  readonly state: string;
  readonly attempts: number;
  readonly drop_reason: string | null;
  readonly interrupt_reason: string | null;
  readonly workspace_id: string;
  readonly channel_id: string;
  readonly user_id: string;
  readonly received_at: Date;
  readonly enqueued_at: Date;
  readonly run_after: Date;
  readonly lease_until: Date | null;
}

/** The job's ids, states and times, never the job as a whole. */
const JOB_COLUMNS = `id::text, state, attempts, drop_reason, interrupt_reason,
       job->>'workspaceId' as workspace_id, job->>'channelId' as channel_id,
       job->>'userId' as user_id, received_at, enqueued_at, run_after, lease_until`;

/**
 * The open turns, then the others, each once, at most `LIVE_TURN_LIMIT` of them: the rows one read
 * of the turns open now or queued since the start of the day would give.
 */
export function mergeJobRows<T extends { readonly id: string }>(
  open: readonly T[],
  since: readonly T[],
): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const row of [...open, ...since]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged.slice(0, LIVE_TURN_LIMIT);
}

/**
 * Reads the rows the Live tab shows. Every read is bounded: the turns open now or queued since
 * `since`, the spend and run records since the oldest of them, but no more than a day before
 * `since`, and the tool calls of those runs, each with a LIMIT. Only the job's ids are read from
 * the queue, never the job as a whole.
 */
export async function readLiveRows(pool: pg.Pool, since: Date): Promise<LiveRows> {
  // Two reads, so each can use its index: the open turns match `coworker_turn_jobs_open`'s
  // predicate exactly, and the finished ones read `coworker_turn_jobs_enqueued_at`. Together they
  // are the turns open now or queued since `since`: open ones first, oldest first, then the rest,
  // newest first. The open read runs first and the other waits for it: a turn never reopens, so a
  // turn that finishes between them is in both, and kept once, rather than in neither.
  const openJobs = await pool.query<JobDbRow>(
    `select ${JOB_COLUMNS} from coworker_turn_jobs
       where kind <> 'stop' and state in ('queued', 'running', 'interrupted')
       order by id asc limit $1`,
    [LIVE_TURN_LIMIT],
  );
  const sinceJobs = await pool.query<JobDbRow>(
    `select ${JOB_COLUMNS} from coworker_turn_jobs
       where kind <> 'stop' and enqueued_at >= $1
         and state not in ('queued', 'running', 'interrupted')
       order by id desc limit $2`,
    [since, LIVE_TURN_LIMIT],
  );
  const jobs = { rows: mergeJobRows(openJobs.rows, sinceJobs.rows) };
  const oldest = jobs.rows.reduce(
    (at, row) => Math.min(at, row.enqueued_at.getTime()),
    since.getTime(),
  );
  const from = new Date(Math.max(oldest, since.getTime() - 86_400_000));
  const [spend, runs, channels] = await Promise.all([
    pool.query<{
      workspace_id: string;
      channel_id: string;
      user_id: string | null;
      reserved_usd: number;
      cost_usd: number | null;
      created_at: Date;
      settled_at: Date | null;
    }>(
      `select workspace_id, channel_id, user_id, reserved_usd, cost_usd, created_at, settled_at
       from coworker_spend where created_at >= $1 order by id desc limit $2`,
      [from, LIVE_ROW_LIMIT],
    ),
    pool.query<{ run_id: string; workspace_id: string; user_id: string; created_at: Date }>(
      `select run_id::text, workspace_id, user_id, created_at
       from coworker_runs where created_at >= $1 order by created_at desc limit $2`,
      [from, LIVE_ROW_LIMIT],
    ),
    pool.query<{
      channel_id: string;
      paused_at: Date | null;
      enabled_at: Date | null;
      enabled_by: string | null;
    }>(
      `(select channel_id, paused_at, enabled_at, enabled_by from coworker_channel_states
        where paused_at is not null order by paused_at desc limit $1)
       union
       (select channel_id, paused_at, enabled_at, enabled_by from coworker_channel_states
        where enabled_at is not null order by enabled_at desc limit $1)`,
      // One more of each kind than is shown, to tell when a list is cut off.
      [LIVE_CHANNEL_LIMIT + 1],
    ),
  ]);
  const runIds = runs.rows.map((row) => row.run_id);
  const calls =
    runIds.length === 0
      ? { rows: [] }
      : await pool.query<{
          run_id: string;
          tool: string;
          outcome: string;
          at: Date;
          result_bytes: number | null;
        }>(
          `select run_id, tool, outcome, at, result_bytes from coworker_tool_audit
           where at >= $1 and run_id = any($2::text[]) order by id desc limit $3`,
          [from, runIds, LIVE_CALL_LIMIT],
        );
  return {
    jobs: jobs.rows.map((row) => ({
      id: row.id,
      state: row.state,
      attempts: row.attempts,
      dropReason: row.drop_reason,
      interruptReason: row.interrupt_reason,
      workspaceId: row.workspace_id,
      channelId: row.channel_id,
      userId: row.user_id,
      receivedAt: row.received_at,
      enqueuedAt: row.enqueued_at,
      runAfter: row.run_after,
      leaseUntil: row.lease_until,
    })),
    spend: spend.rows.map((row) => ({
      workspaceId: row.workspace_id,
      channelId: row.channel_id,
      userId: row.user_id,
      reservedUsd: row.reserved_usd,
      costUsd: row.cost_usd,
      createdAt: row.created_at,
      settledAt: row.settled_at,
    })),
    runs: runs.rows.map((row) => ({
      runId: row.run_id,
      workspaceId: row.workspace_id,
      userId: row.user_id,
      createdAt: row.created_at,
    })),
    calls: calls.rows.map((row) => ({
      runId: row.run_id,
      tool: row.tool,
      outcome: row.outcome,
      at: row.at,
      resultBytes: row.result_bytes,
    })),
    channels: channels.rows.map((row) => ({
      channelId: row.channel_id,
      pausedAt: row.paused_at,
      enabledAt: row.enabled_at,
      enabledBy: row.enabled_by,
    })),
  };
}

/** How many of today's finished turns the tab lists. The totals count them all. */
export const LIVE_FINISHED_SHOWN = 50;

/**
 * Builds the Live tab from its rows. The tables share no turn id, so a turn's starts are found by
 * place and time:
 *
 * - A spend row belongs to the started turn in its channel, by its asker, that came in most
 *   recently before the row was written. Each start of a turn writes one, before its working message.
 * - A run record belongs to the spend row of its workspace and asker written most recently before
 *   it: the run is issued after the reservation, in the same start.
 * - A tool call belongs to its run.
 *
 * When one person has two turns going at once in the same channel, or in two channels at once,
 * a start can be counted on the wrong one of them. The page says so.
 */
export function assembleLive(rows: LiveRows, now: Date, options: LiveOptions): LiveView {
  const today = startOfDay(now).getTime();
  const started = rows.jobs.filter((job) => job.attempts > 0);
  // Each turn's starts, by spend row, oldest first.
  const starts = new Map<string, SpendRow[]>();
  const turnOf = new Map<SpendRow, string>();
  for (const row of [...rows.spend].sort(byTime((s) => s.createdAt))) {
    const job = latestBefore(
      started.filter((j) => j.channelId === row.channelId && j.userId === row.userId),
      (j) => j.receivedAt,
      row.createdAt,
    );
    if (job === undefined) continue;
    turnOf.set(row, job.id);
    starts.set(job.id, [...(starts.get(job.id) ?? []), row]);
  }
  const callsByRun = new Map<string, CallRow[]>();
  for (const call of [...rows.calls].sort(byTime((c) => c.at))) {
    callsByRun.set(call.runId, [...(callsByRun.get(call.runId) ?? []), call]);
  }
  // Each start's tool calls, by its spend row.
  const callsOf = new Map<SpendRow, CallRow[]>();
  const linked = [...turnOf.keys()];
  for (const run of rows.runs) {
    const row = latestBefore(
      linked.filter((s) => s.workspaceId === run.workspaceId && s.userId === run.userId),
      (s) => s.createdAt,
      run.createdAt,
    );
    if (row === undefined) continue;
    callsOf.set(row, [...(callsOf.get(row) ?? []), ...(callsByRun.get(run.runId) ?? [])]);
  }

  const turns = rows.jobs.map((job) => {
    const own = starts.get(job.id) ?? [];
    return turnView(job, own, callsOf, now);
  });
  const open = turns
    .filter((turn) => OPEN_STATES.has(turn.state))
    .sort(byTime((t) => t.enqueuedAt));
  const finishedToday = turns
    .filter((turn) => !OPEN_STATES.has(turn.state) && turn.enqueuedAt.getTime() >= today)
    .sort((a, b) => b.enqueuedAt.getTime() - a.enqueuedAt.getTime());
  const todaysTurns = turns.filter((turn) => turn.enqueuedAt.getTime() >= today);
  const todaysSpend = rows.spend.filter((row) => row.createdAt.getTime() >= today);
  const pausedChannels = rows.channels
    .flatMap((c) => (c.pausedAt === null ? [] : [{ channelId: c.channelId, pausedAt: c.pausedAt }]))
    .sort((a, b) => b.pausedAt.getTime() - a.pausedAt.getTime());
  const enabledChannels = rows.channels
    .flatMap((c) =>
      c.enabledAt === null
        ? []
        : [{ channelId: c.channelId, enabledAt: c.enabledAt, enabledBy: c.enabledBy }],
    )
    .sort((a, b) => b.enabledAt.getTime() - a.enabledAt.getTime());

  return {
    asOf: now,
    caps: options.caps,
    maxAttempts: options.maxAttempts,
    open,
    finished: finishedToday.slice(0, LIVE_FINISHED_SHOWN),
    finishedCount: finishedToday.length,
    today: {
      turns: todaysTurns.length,
      done: todaysTurns.filter((t) => t.state === "done").length,
      spentNothing: todaysTurns.filter((t) => t.spentNothing).length,
      failed: todaysTurns.filter((t) => t.state === "failed").length,
      dropped: todaysTurns.filter((t) => t.state === "dropped").length,
      open: todaysTurns.filter((t) => OPEN_STATES.has(t.state)).length,
      costUsd: sum(todaysSpend.map((row) => row.costUsd ?? 0)),
      heldUsd: sum(todaysSpend.map((row) => (row.costUsd === null ? row.reservedUsd : 0))),
    },
    pausedChannels: pausedChannels.slice(0, LIVE_CHANNEL_LIMIT),
    enabledChannels: enabledChannels.slice(0, LIVE_CHANNEL_LIMIT),
    truncated:
      pausedChannels.length > LIVE_CHANNEL_LIMIT ||
      enabledChannels.length > LIVE_CHANNEL_LIMIT ||
      rows.jobs.length >= LIVE_TURN_LIMIT ||
      rows.spend.length >= LIVE_ROW_LIMIT ||
      rows.runs.length >= LIVE_ROW_LIMIT ||
      rows.calls.length >= LIVE_CALL_LIMIT,
  };
}

function turnView(
  job: JobRow,
  own: readonly SpendRow[],
  callsOf: ReadonlyMap<SpendRow, readonly CallRow[]>,
  now: Date,
): LiveTurn {
  const state = liveState(job.state, job.attempts, job.leaseUntil, now);
  const first = own[0];
  const latest = own.at(-1);
  const open = OPEN_STATES.has(state);
  const waitedUntil = first?.createdAt ?? (open ? now : undefined);
  const endedAt = open ? undefined : (latest?.settledAt ?? undefined);
  // Only a turn the queue has running is still working on its latest start. A start that crashed
  // keeps its reservation unsettled, but it isn't running.
  const working = state === "running" || state === "stopping";
  let ranSeconds: number | undefined;
  if (latest !== undefined) {
    const until = latest.settledAt ?? (working ? now : undefined);
    if (until !== undefined) ranSeconds = seconds(latest.createdAt, until);
  }
  const calls = own.flatMap((row) => callsOf.get(row) ?? []).map(callView);
  return {
    id: job.id,
    state,
    reason: job.dropReason ?? job.interruptReason ?? undefined,
    channelId: job.channelId,
    userId: job.userId,
    attempts: job.attempts,
    enqueuedAt: job.enqueuedAt,
    startedAt: latest?.createdAt,
    endedAt,
    waitedSeconds: waitedUntil === undefined ? 0 : seconds(job.enqueuedAt, waitedUntil),
    ranSeconds,
    calls,
    latestCalls: latest === undefined ? 0 : (callsOf.get(latest)?.length ?? 0),
    costUsd: sum(own.map((row) => row.costUsd ?? 0)),
    heldUsd: sum(own.map((row) => (row.costUsd === null ? row.reservedUsd : 0))),
    spentNothing: state === "done" && own.length === 0,
  };
}

/**
 * The outcomes the gateway records only after it matched the name to a tool offered to the run.
 * Every other outcome can be recorded before that, with the name the model sent.
 */
const MATCHED_TOOL_OUTCOMES = new Set(["ok", "invalid-arguments", "held-for-approval"]);

/** The label for a call whose tool the gateway didn't match: its name is the model's own text. */
export const UNOFFERED_TOOL = "(name not shown: not matched to an offered tool)";

function callView(call: CallRow): LiveCall {
  // The gateway records the name the model sent before checking it, so a refused or failed call's
  // name can hold any text the model wrote. Show it only for a call matched to an offered tool.
  const tool = MATCHED_TOOL_OUTCOMES.has(call.outcome) ? call.tool : UNOFFERED_TOOL;
  return { tool, outcome: call.outcome, at: call.at, resultBytes: call.resultBytes };
}

/** The item with the latest time at or before `at`. */
function latestBefore<T>(items: readonly T[], time: (item: T) => Date, at: Date): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    const t = time(item).getTime();
    if (t > at.getTime()) continue;
    if (best === undefined || t >= time(best).getTime()) best = item;
  }
  return best;
}

function byTime<T>(time: (item: T) => Date): (a: T, b: T) => number {
  return (a, b) => time(a).getTime() - time(b).getTime();
}

function seconds(from: Date, to: Date): number {
  return Math.max(0, (to.getTime() - from.getTime()) / 1000);
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
