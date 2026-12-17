import type pg from "pg";

import type { WritesOff } from "../pause/index.js";

/**
 * What the admin page's Writes tab shows (NIC-1901): each write the gateway held in the last
 * `WRITES_TAB_DAYS` days, who asked, who decided and how it ended, and whether writes are off. It
 * reads `coworker_pending_actions` and selects the card's title, never the call's arguments.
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
 */
export type WriteOutcome =
  "pending" | "expired" | "denied" | "approved" | "running" | "done" | "failed";

export interface WriteRow {
  readonly id: string;
  readonly heldAt: Date;
  /** The asker's chat platform and user id. */
  readonly platform: string;
  readonly askerId: string;
  /** The tool's gateway name, `<source>__<tool>`, and its source. */
  readonly tool: string;
  readonly source: string;
  /** The card's title. The model's text: show it as plain text. */
  readonly title: string;
  readonly outcome: WriteOutcome;
  /** One of `ACTION_FAILURES`, when `failed`. */
  readonly failure: string | null;
  /** `asker` when the person who asked decided, else the person id who did; null until decided. */
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly finishedAt: Date | null;
}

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
  /** The configured sources, to filter by. */
  readonly sources: readonly string[];
  readonly filter: WritesFilter;
  /** The filter values the tab didn't take, as the request gave them. */
  readonly refused: readonly ("person" | "source")[];
}

/**
 * Reads the filter from the page's query: `person`, a Slack user id, and `source`, one of
 * `sources`. A value that isn't one is left out and named in `refused`; an empty one is unset.
 */
export function writesFilter(
  query: URLSearchParams,
  sources: readonly string[],
): { readonly filter: WritesFilter; readonly refused: readonly ("person" | "source")[] } {
  const refused: ("person" | "source")[] = [];
  const person = query.get("person")?.trim() || undefined;
  const source = query.get("source")?.trim() || undefined;
  const okPerson = person === undefined || SLACK_USER_ID.test(person);
  const okSource = source === undefined || sources.includes(source);
  if (!okPerson) refused.push("person");
  if (!okSource) refused.push("source");
  return {
    filter: { person: okPerson ? person : undefined, source: okSource ? source : undefined },
    refused,
  };
}

interface WriteDbRow {
  id: string;
  person_id: string;
  platform: string;
  user_id: string;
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
}

/**
 * The writes held since `since`, newest first, at most `WRITES_ROW_LIMIT`. `person` matches the
 * Slack user who asked; `source` the start of the tool's name.
 */
export async function readWriteRows(
  pool: pg.Pool,
  since: Date,
  now: Date,
  filter: WritesFilter,
): Promise<{ readonly rows: readonly WriteRow[]; readonly truncated: boolean }> {
  const { rows } = await pool.query<WriteDbRow>(
    `select id, person_id, platform, user_id, tool, summary->>'title' as title, state, created_at,
            expires_at, decided_by, decided_at, claimed_at, finished_at, failure
       from coworker_pending_actions
       where created_at >= $1
         and ($2::text is null or (platform = 'slack' and user_id = $2))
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
