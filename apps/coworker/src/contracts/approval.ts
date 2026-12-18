import type { RunPlace } from "./gateway.js";
import type { Principal } from "./principal.js";

/**
 * Where a pending action is in its life (NIC-1437). It starts `pending`, and leaves it once:
 *
 * - `approved`: an approver approved this revision; the action is queued to run.
 * - `denied`: an approver denied it. Nothing runs.
 * - `expired`: no one decided before `expiresAt`. Nothing runs.
 * - `done` or `failed`: it ran once, after approval, and the source answered or failed.
 */
export type PendingActionState = "pending" | "approved" | "denied" | "expired" | "done" | "failed";

/** One line of what an action changes: the field, its value now and its value after. */
export interface ChangeRow {
  readonly label: string;
  /**
   * Undefined only for a field the action creates. When the server can't read a field's current
   * value, it builds no card, so an overwrite never shows as an addition.
   */
  readonly before?: string;
  /** Undefined for a field the action removes. */
  readonly after?: string;
}

/**
 * What an approval card shows, built by the server from the stored call, never from the card's
 * own text. Its strings can carry untrusted text: the call's arguments are the model's, and a
 * row's `before` is the source's current value, which an outsider may have written. So every
 * string here (the title, each row's label and values, and each consequence), and every other
 * string on the card such as the tool's name, is shown as plain text: no mentions, links or
 * formatting. Who may see these values on the card is decided where the card is posted
 * (NIC-1891).
 */
export interface ActionSummary {
  /** One line: "Create a Linear issue in team ENG". */
  readonly title: string;
  readonly rows: readonly ChangeRow[];
  /** What else follows, such as "Subscribers are notified". */
  readonly consequences: readonly string[];
  /**
   * The write sink's `destructive`, so the card and the policy agree: the card warns, in a danger
   * style.
   */
  readonly destructive: boolean;
}

/**
 * A write tool call the gateway held instead of running (NIC-1437). It runs once, as stored, after
 * one of `approvers` approves revision `revision` before `expiresAt`. An edited proposal is a new
 * revision, and a click on an older one is refused.
 */
export interface PendingAction {
  /** Unguessable (a random UUID). Also the idempotency key the call runs with. */
  readonly id: string;
  /** The turn that proposed it, and the run its token named. */
  readonly runId: string;
  /**
   * Who asked. The write is made by the coworker's bot account and records the approver
   * (NIC-1437); who may approve it, so that the bot writes only where that person may, is the
   * write rule's (NIC-1890).
   */
  readonly principal: Principal;
  /** The tool's gateway name, `<source>__<tool>`. */
  readonly tool: string;
  /** The arguments as checked against the tool's schema. */
  readonly args: Readonly<Record<string, unknown>>;
  readonly summary: ActionSummary;
  /** Starts at 1, and goes up by one each time the proposal is edited. */
  readonly revision: number;
  /** Person ids who may approve or deny it, as the write rule decided (NIC-1890). */
  readonly approvers: readonly string[];
  readonly state: PendingActionState;
  /** ISO-8601. */
  readonly createdAt: string;
  /**
   * ISO-8601. An action still `pending` past this is expired, whatever its stored state says. An
   * action approved before it still runs after it.
   */
  readonly expiresAt: string;
  /** Who approved or denied it, once someone did. */
  readonly decidedBy?: string;
  /** ISO-8601, once decided. */
  readonly decidedAt?: string;
  /**
   * The chat thread the write was asked in, from its run (NIC-1896); an undo has its write's.
   * Unset for an action held before places were stored, or by a run issued without one.
   */
  readonly place?: RunPlace;
}
