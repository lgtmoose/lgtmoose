import type pg from "pg";

import type { WritesOff } from "../pause/index.js";

/**
 * What the admin page's Writes tab shows (NIC-1901): each write the gateway held in the last
 * `WRITES_TAB_DAYS` days, who asked, who decided and how it ended, and whether writes are off. It
 * reads `coworker_pending_actions` and selects the card's title, never the call's arguments, and
 * the tombstones `/coworker forget` leaves of a forgotten person's writes (NIC-1902).
 */

/** How many days back the tab reads. */
export const WRITES_TAB_DAYS = 7;
/** At most this many writes are read, newest first. */
export const WRITES_ROW_LIMIT = 500;

/** A Slack user id, as `coworker.admins` and `writes.allow` take it. */
const SLACK_USER_ID = /^[UW][A-Z0-9]{2,}$/;

/**
 * How a write ended, or where it is now:
 *
 * - `pending`: waiting for the asker to decide.
 * - `expired`: no one decided in time. Nothing ran.
 * - `denied`: the asker denied it. Nothing ran.
 * - `approved`: approved, waiting for a worker to run it.
 * - `running`: a worker took it to run, and hasn't recorded how it ended.
 * - `done`: it ran, and the source answered.
 * - `failed`: it didn't run, or the source failed; `failure` says why.
 * - `forgotten`: the asker was forgotten before it ended. Forgetting deleted it, so it never ran,
 *   unless a worker had already taken it.
 */
export type WriteOutcome =
  "pending" | "expired" | "denied" | "approved" | "running" | "done" | "failed" | "forgotten";

/** The outcomes a tombstone can hold, as `/coworker forget` writes them. */
const TOMBSTONE_OUTCOMES: ReadonlySet<string> = new Set<WriteOutcome>([
  "expired",
  "denied",
  "done",
  "failed",
  "forgotten",
]);

export interface WriteRow {
  readonly id: string;
  readonly heldAt: Date;
  /** The asker's chat platform and user id; the id is null for a forgotten person's write. */
  readonly platform: string;
  readonly askerId: string | null;
  /** The tool's gateway name, `<source>__<tool>`, and its source. */
  readonly tool: string;
  readonly source: string;
  /** The card's title, empty for a forgotten person's write. The model's text: show it as plain text. */
  readonly title: string;
  readonly outcome: WriteOutcome;
  /** One of `ACTION_FAILURES`, when `failed`. */
  readonly failure: string | null;
  /** `asker` when the person who asked decided, else the person id who did; null until decided. */
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly finishedAt: Date | null;
}

/** A source's name, as the config takes it (`customSourceSchema` in packages/config). */
const SOURCE_NAME = /^[a-z]{2,32}$/;

/** Whose writes, and which source's, the tab shows. Unset shows all. */
export interface WritesFilter {
  readonly person?: string | undefined;
  readonly source?: string | undefined;
}

export interface WritesView {
  readonly asOf: Date;
  readonly since: Date;
  readonly rows: readonly WriteRow[];
  /** Whether there were more writes than `WRITES_ROW_LIMIT`. */
  readonly truncated: boolean;
  readonly off: WritesOff;
  /** The configured sources, to filter by. The menu also offers those of `rows`. */
  readonly sources: readonly string[];
  readonly filter: WritesFilter;
  /** The filter values the tab didn't take, as the request gave them. */
  readonly refused: readonly ("person" | "source")[];
}

/**
 * Reads the filter from the page's query: `person`, a Slack user id, and `source`, a source's name.
 * The source needn't be configured any more: its writes stay listed after it is removed (NIC-2531).
 * A value that isn't one is left out and named in `refused`; an empty one is unset.
 */
export function writesFilter(query: URLSearchParams): {
  readonly filter: WritesFilter;
  readonly refused: readonly ("person" | "source")[];
} {
  const refused: ("person" | "source")[] = [];
  const person = query.get("person")?.trim() || undefined;
  const source = query.get("source")?.trim() || undefined;
  const okPerson = person === undefined || SLACK_USER_ID.test(person);
  const okSource = source === undefined || SOURCE_NAME.test(source);
  if (!okPerson) refused.push("person");
  if (!okSource) refused.push("source");
  return {
    filter: { person: okPerson ? person : undefined, source: okSource ? source : undefined },
    refused,
  };
}

interface WriteDbRow {
  id: string;
  person_id: string | null;
  platform: string;
  user_id: string | null;
  tool: string;
  title: string | null;
  state: string;
  created_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  claimed_at: Date | null;
  finished_at: Date | null;
  failure: string | null;
  /** A tombstone, whose `state` is the outcome forget recorded. */
  forgotten: boolean;
}

/**
 * The writes held since `since`, newest first, at most `WRITES_ROW_LIMIT`, with the tombstones of
 * forgotten people's writes. `person` matches the Slack user who asked, so it leaves tombstones
 * out; `source` matches the start of the tool's name.
 */
export async function readWriteRows(
  pool: pg.Pool,
  since: Date,
  now: Date,
  filter: WritesFilter,
): Promise<{ readonly rows: readonly WriteRow[]; readonly truncated: boolean }> {
  const { rows } = await pool.query<WriteDbRow>(
    `select id::text as id, person_id, platform, user_id, tool, summary->>'title' as title, state,
            created_at, expires_at, decided_by, decided_at, claimed_at, finished_at, failure,
            false as forgotten
       from coworker_pending_actions
       where created_at >= $1
         and ($2::text is null or (platform = 'slack' and user_id = $2))
         and ($3::text is null or split_part(tool, '__', 1) = $3)
     union all
     select id::text, null, platform, null, tool, null, outcome, held_at, expires_at, null, null,
            null, null, failure, true
       from coworker_write_tombstones
       where held_at >= $1
         and $2::text is null
         and ($3::text is null or split_part(tool, '__', 1) = $3)
     order by created_at desc, id desc
     limit $4`,
    [since, filter.person ?? null, filter.source ?? null, WRITES_ROW_LIMIT + 1],
  );
  const truncated = rows.length > WRITES_ROW_LIMIT;
  return { rows: rows.slice(0, WRITES_ROW_LIMIT).map((row) => toRow(row, now)), truncated };
}

function toRow(row: WriteDbRow, now: Date): WriteRow {
  const at = row.tool.indexOf("__");
  return {
    id: row.id,
    heldAt: row.created_at,
    platform: row.platform,
    askerId: row.user_id,
    tool: row.tool,
    source: at > 0 ? row.tool.slice(0, at) : "",
    title: row.title ?? "",
    outcome: outcomeOf(row, now),
    failure: row.state === "failed" ? row.failure : null,
    decidedBy: deciderOf(row),
    decidedAt: row.decided_at,
    finishedAt: row.finished_at,
  };
}

/** `asker` when the person who asked decided, else the decider's person id; null if undecided. */
function deciderOf(row: WriteDbRow): string | null {
  if (row.decided_by === null) return null;
  return row.decided_by === row.person_id ? "asker" : row.decided_by;
}

/** A pending write past its expiry is expired, as the approvals read it, whatever its row says. */
function outcomeOf(row: WriteDbRow, now: Date): WriteOutcome {
  if (row.forgotten) {
    // An outcome this version doesn't know shows as failed, so it never reads as harmless.
    return TOMBSTONE_OUTCOMES.has(row.state) ? (row.state as WriteOutcome) : "failed";
  }
  switch (row.state) {
    case "pending":
      return row.expires_at.getTime() <= now.getTime() ? "expired" : "pending";
    case "approved":
      return row.claimed_at === null ? "approved" : "running";
    case "denied":
    case "expired":
    case "done":
    case "failed":
      return row.state;
    default:
      // A state this version doesn't know shows as failed, so it never reads as harmless.
      return "failed";
  }
}
