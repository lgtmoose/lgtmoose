import { randomUUID } from "node:crypto";
import type pg from "pg";

import type { ActionSummary, ChatAccount, PendingAction } from "../contracts/index.js";
import type { WriteAllowance } from "../gateway/index.js";
import { UNSENT_FAILURES, type ActionFailure } from "./runs.js";
import { ACTION_COLUMNS, fromRow, type ActionRow } from "./store.js";

/** A click on a done write's Undo button, as the chat platform signed it (NIC-1911). */
export interface UndoRequest {
  /** The write to undo. */
  readonly actionId: string;
  /** The account that clicked. */
  readonly by: ChatAccount;
  /**
   * The tool that undoes a write of `tool`, as `coworker.writes.allow` names it now, or undefined
   * when its entry names none (NIC-1909).
   */
  readonly undoTool: (tool: string) => string | undefined;
  /** `coworker.writes.undoMinutes` as deployed now: how long after a write ran it may be undone. */
  readonly undoMinutes: number;
  readonly now: Date;
}

export type UndoResult =
  /** This click stored the undo, approved, or approved one again that failed unsent. */
  | { readonly kind: "held"; readonly undo: PendingAction }
  /** The write's undo was stored before, by this click's twin or another; nothing changed. */
  | {
      readonly kind: "already-held";
      readonly undo: PendingAction;
      /** Why it failed, when it did. */
      readonly failure?: ActionFailure;
    }
  /** No action has this id. */
  | { readonly kind: "not-found" }
  /** The account that clicked isn't the write's asker's. */
  | { readonly kind: "not-asker" }
  /** The write didn't run, or is itself an undo, or its entry names no undo tool now. */
  | { readonly kind: "not-undoable"; readonly action: PendingAction }
  /** The write ran `undoMinutes` ago or longer. */
  | { readonly kind: "too-late"; readonly action: PendingAction };

/** An Undo button to offer: the write it undoes, and until when. */
export interface UndoOffer {
  readonly writeId: string;
  readonly until: Date;
}

export interface ActionUndos {
  undo(request: UndoRequest): Promise<UndoResult>;
  /**
   * What the asker of an action that ended may undo (NIC-1912): the write itself, until
   * `undoMinutes` after it finished; or, for an undo that failed unsent, the write it was for
   * (NIC-2261). By the same rules `undo` checks, except the time, which the caller compares:
   * undefined when `undo` would never store an undo for it, as when it isn't stored, isn't `done`,
   * is an undo that may have been sent, or its entry names no undo tool.
   */
  offer(
    actionId: string,
    undoTool: UndoRequest["undoTool"],
    undoMinutes: number,
  ): Promise<UndoOffer | undefined>;
}

/** The undo tool each write names in `writes.allow` (NIC-1909), for `UndoRequest.undoTool`. */
export function undoToolOf(allow: readonly WriteAllowance[]): (tool: string) => string | undefined {
  return (tool) => allow.find((entry) => entry.tool === tool)?.undo;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The longest `undoMinutes`, as the config allows it (NIC-1909). */
const MAX_UNDO_MINUTES = 60;

type WriteRow = ActionRow & { finished_at: Date | null; undo_of: string | null };

/**
 * Undoes a done write once (NIC-1911): stores a call of its undo tool with the write's own
 * arguments as a new action, already `approved` by its asker, which the next worker runs as it
 * runs any approved write (`runApprovedActions`), checking the write rule again first. Nothing is
 * stored unless all hold, now:
 *
 * - the account that clicked is the write's asker's;
 * - the write is `done`, and isn't itself an undo;
 * - its `writes.allow` entry names an undo tool (`undoTool`);
 * - it finished less than `undoMinutes` ago.
 *
 * The undo keeps the write's run, asker and arguments; its summary is the write's titled "Undo: ",
 * with each row's values swapped, and the write's consequences, which list the arguments both
 * send, and `destructive`. A write has one undo at most, by a unique index on `undo_of`, so two
 * clicks racing get the same one. An undo that failed before anything was sent is approved again by
 * a new click, while the write's time lasts (NIC-2261); one that may have been sent never is.
 *
 * Only the asker can undo: as with an approval (`createActionDecisions`), the click is matched on
 * the asker's own chat account, so no profile lookup runs within Slack's three seconds.
 *
 * Not covered: whether the undo tool, called with the write's arguments, really reverses it. The
 * team that names it vouches for that (NIC-1909).
 */
export function createActionUndos(pool: pg.Pool): ActionUndos {
  return {
    async undo(request) {
      const { actionId, by, now, undoMinutes } = request;
      if (!UUID.test(actionId)) return { kind: "not-found" };
      if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
      assertUndoMinutes(undoMinutes);
      const read = await pool.query<WriteRow>(
        `select ${ACTION_COLUMNS}, finished_at, undo_of from coworker_pending_actions
         where id = $1`,
        [actionId],
      );
      const row = read.rows[0];
      if (row === undefined) return { kind: "not-found" };
      const write = fromRow(row);
      const chat = write.principal.chat;
      if (
        chat.platform !== by.platform ||
        chat.workspaceId !== by.workspaceId ||
        chat.userId !== by.userId
      ) {
        return { kind: "not-asker" };
      }
      const undoTool =
        write.state === "done" && row.undo_of === null ? request.undoTool(write.tool) : undefined;
      if (undoTool === undefined || row.finished_at === null) {
        return { kind: "not-undoable", action: write };
      }
      if (now.getTime() - row.finished_at.getTime() >= undoMinutes * 60_000) {
        return { kind: "too-late", action: write };
      }

      // The click shows that the asker had the write's result, so it isn't sent again (NIC-2624).
      const inserted = await pool.query<ActionRow>(
        `with seen as (
           update coworker_pending_actions set result_due = null where id = $5
         )
         insert into coworker_pending_actions
           (id, run_id, person_id, platform, workspace_id, user_id, tool, args, args_key, summary,
            revision, approvers, state, created_at, expires_at, decided_by, decided_at, undo_of,
            channel_id, thread_id)
         select $1, run_id, person_id, platform, workspace_id, user_id, $2, args, args_key,
                $3::jsonb, 1, array[person_id], 'approved', $4, $4, person_id, $4, id,
                channel_id, thread_id
         from coworker_pending_actions
         where id = $5 and state = 'done' and undo_of is null
         on conflict (undo_of) where undo_of is not null do nothing
         returning ${ACTION_COLUMNS}`,
        [randomUUID(), undoTool, JSON.stringify(undoSummary(write.summary)), now, actionId],
      );
      const held = inserted.rows[0];
      if (held !== undefined) return { kind: "held", undo: fromRow(held) };
      const again = await pool.query<ActionRow>(
        `update coworker_pending_actions
         set state = 'approved', tool = $2, decided_at = $3, expires_at = $3,
             claimed_at = null, finished_at = null, failure = null, result_due = null
         where undo_of = $1 and state = 'failed' and failure = any($4::text[])
         returning ${ACTION_COLUMNS}`,
        [actionId, undoTool, now, UNSENT_FAILURES],
      );
      const approved = again.rows[0];
      if (approved !== undefined) return { kind: "held", undo: fromRow(approved) };
      const existing = await pool.query<ActionRow & { failure: ActionFailure | null }>(
        `select ${ACTION_COLUMNS}, failure from coworker_pending_actions where undo_of = $1`,
        [actionId],
      );
      const undo = existing.rows[0];
      // The write was deleted between the read and the insert, as by `/coworker forget`.
      if (undo === undefined) return { kind: "not-found" };
      return {
        kind: "already-held",
        undo: fromRow(undo),
        ...(undo.failure === null ? {} : { failure: undo.failure }),
      };
    },

    async offer(actionId, undoTool, undoMinutes) {
      assertUndoMinutes(undoMinutes);
      if (!UUID.test(actionId)) return undefined;
      const read = await pool.query<{ id: string; tool: string; finished_at: Date | null }>(
        `select write.id, write.tool, write.finished_at
         from coworker_pending_actions ended
         join coworker_pending_actions write on write.id = coalesce(ended.undo_of, ended.id)
         where ended.id = $1 and write.state = 'done' and write.undo_of is null
           and (ended.undo_of is null
                or (ended.state = 'failed' and ended.failure = any($2::text[])))`,
        [actionId, UNSENT_FAILURES],
      );
      const write = read.rows[0];
      if (write === undefined || write.finished_at === null) return undefined;
      if (undoTool(write.tool) === undefined) return undefined;
      return {
        writeId: write.id,
        until: new Date(write.finished_at.getTime() + undoMinutes * 60_000),
      };
    },
  };
}

function assertUndoMinutes(undoMinutes: number): void {
  if (!(Number.isInteger(undoMinutes) && undoMinutes >= 1 && undoMinutes <= MAX_UNDO_MINUTES)) {
    throw new RangeError(`undoMinutes must be a whole number from 1 to ${MAX_UNDO_MINUTES}`);
  }
}

/**
 * The write's summary, for its undo: what it changed, the other way round, and the arguments, which
 * the undo sends too, so its card says what it undoes (NIC-2262).
 */
export function undoSummary(summary: ActionSummary): ActionSummary {
  return {
    title: `Undo: ${summary.title}`,
    rows: summary.rows.map((row) => ({
      label: row.label,
      ...(row.after === undefined ? {} : { before: row.after }),
      ...(row.before === undefined ? {} : { after: row.before }),
    })),
    consequences: summary.consequences,
    destructive: summary.destructive,
  };
}
