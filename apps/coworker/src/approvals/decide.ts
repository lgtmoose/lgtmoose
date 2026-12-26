import type pg from "pg";

import type { ChatAccount, PendingAction } from "../contracts/index.js";
import type { ActionFailure } from "./runs.js";
import { ACTION_COLUMNS, fromRow, type ActionRow } from "./store.js";

/** A click on an approval card, as the chat platform signed it. */
export interface DecisionRequest {
  readonly actionId: string;
  /** The revision the card showed. */
  readonly revision: number;
  readonly decision: "approved" | "denied";
  /** The account that clicked. */
  readonly by: ChatAccount;
  readonly now: Date;
}

export type DecisionResult =
  /** This click moved the action from `pending` to `decision`. */
  | { readonly kind: "decided"; readonly action: PendingAction }
  /** No action has this id. */
  | { readonly kind: "not-found" }
  /** The account that clicked isn't the asker's, or the asker isn't one of its approvers. */
  | { readonly kind: "not-approver" }
  /** The action was decided before, by this click's twin or another; nothing changed. */
  | {
      readonly kind: "already-decided";
      readonly action: PendingAction;
      /** Why its run failed, when it has. */
      readonly failure?: ActionFailure;
    }
  /** The card shows an older revision than the one stored; nothing changed. */
  | { readonly kind: "stale"; readonly action: PendingAction }
  /** The action is still `pending`, but past `expiresAt`; nothing changed. */
  | { readonly kind: "expired"; readonly action: PendingAction };

export interface ActionDecisions {
  decide(request: DecisionRequest): Promise<DecisionResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Approves or denies a held write once (NIC-1891). One `update` moves it from `pending` only when
 * all hold: the click names its current revision, it hasn't expired, the account that clicked is
 * the one that asked, and the asker's person is one of its approvers. When the update changes no
 * row, the action is read again to say why.
 *
 * Only the asker can decide: the write rule (NIC-1890) names no other approver, and the click is
 * matched on the asker's own chat account, so no profile lookup runs within Slack's three seconds.
 * An action decided this way is not run here (NIC-1892).
 */
export function createActionDecisions(pool: pg.Pool): ActionDecisions {
  return {
    async decide(request) {
      const { actionId, revision, decision, by, now } = request;
      if (!UUID.test(actionId)) return { kind: "not-found" };
      if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
      const updated = await pool.query<ActionRow>(
        `update coworker_pending_actions
         set state = $1, decided_by = person_id, decided_at = $2
         where id = $3 and state = 'pending' and revision = $4 and expires_at > $2
           and platform = $5 and workspace_id = $6 and user_id = $7
           and person_id = any(approvers)
         returning ${ACTION_COLUMNS}`,
        [decision, now, actionId, revision, by.platform, by.workspaceId, by.userId],
      );
      const row = updated.rows[0];
      if (row !== undefined) return { kind: "decided", action: fromRow(row) };
      const read = await pool.query<ActionRow & { failure: ActionFailure | null }>(
        `select ${ACTION_COLUMNS}, failure from coworker_pending_actions where id = $1`,
        [actionId],
      );
      const stored = read.rows[0];
      if (stored === undefined) return { kind: "not-found" };
      const action = fromRow(stored);
      const chat = action.principal.chat;
      if (
        chat.platform !== by.platform ||
        chat.workspaceId !== by.workspaceId ||
        chat.userId !== by.userId ||
        !action.approvers.includes(action.principal.personId)
      ) {
        return { kind: "not-approver" };
      }
      if (action.state !== "pending") {
        return {
          kind: "already-decided",
          action,
          ...(stored.failure === null ? {} : { failure: stored.failure }),
        };
      }
      if (action.revision !== revision) return { kind: "stale", action };
      return { kind: "expired", action };
    },
  };
}
