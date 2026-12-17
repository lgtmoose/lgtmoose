import type { TurnJob } from "../contracts/index.js";
import { threadKey } from "./keys.js";

/** A job waiting on the queue, in the order it was enqueued. */
export interface QueuedJob {
  readonly id: string;
  readonly job: TurnJob;
}

/** A turn, or an approved action (NIC-1893), that is running now. */
export interface RunningTurn {
  readonly id: string;
  readonly job: Exclude<TurnJob, { kind: "stop" }>;
}

export type Step =
  /** Start this queued turn or approved action. */
  | { readonly kind: "start"; readonly id: string }
  /** Stop the running turn `id`, which answers `messageId`. Done before any start in its thread. */
  | {
      readonly kind: "interrupt";
      readonly id: string;
      readonly messageId: string;
      readonly reason: InterruptReason;
    }
  /** Remove this queued job without running it. */
  | { readonly kind: "drop"; readonly id: string; readonly reason: DropReason }
  /** Leave this queued turn or approved action for later: its workspace is at its cap. */
  | { readonly kind: "wait"; readonly id: string };

export type InterruptReason = "stop-pressed" | "newer-message";
/**
 * - `stopped`: a stop job did its work, or stopped a turn before it started.
 * - `stale-stop`: a stop for a turn that isn't queued or running.
 * - `not-asker`: a stop pressed by someone other than the person who asked. It changes nothing.
 * - `superseded`: a turn older than a newer message in its thread.
 */
export type DropReason = "stopped" | "stale-stop" | "not-asker" | "superseded";

export interface PlanLimits {
  /** At most this many turns run at once in one workspace. */
  readonly maxRunningPerWorkspace: number;
}

/**
 * What the queue does next (NIC-1419), from what is queued and what is running. Plain code, the
 * same answer for the same inputs. Per thread:
 * - A stop interrupts the running turn it names, or drops that turn while it is still queued.
 *   A stop for any other turn is stale and dropped: it can't stop a newer turn. Only the person
 *   who asked may stop a turn: a stop from another account is dropped and changes nothing.
 * - Only the newest turn in a thread that no stop names, by `receivedAt`, can start. As the turn job contract says,
 *   a newer message stops an older turn: older queued turns are dropped, and an older running
 *   turn is interrupted. A queued turn older than the running one is dropped and never starts.
 * - An approved action (NIC-1893) answers no message: no stop names it, and it neither supersedes
 *   a turn nor is superseded. It waits while a turn runs in its thread. Once nothing runs there,
 *   the oldest one starts, before any queued turn; while it runs, a thread's newest turn stays
 *   queued and older ones are dropped as above.
 * - A turn or action that would start in a workspace at its cap waits. Replacing a thread's
 *   running turn takes no new place.
 */
export function plan(
  queued: readonly QueuedJob[],
  running: readonly RunningTurn[],
  limits: PlanLimits,
): Step[] {
  const steps: Step[] = [];
  const runningByThread = new Map(running.map((turn) => [threadKey(turn.job), turn]));
  const runningPerWorkspace = new Map<string, number>();
  for (const turn of running) {
    const workspace = workspaceKey(turn.job);
    runningPerWorkspace.set(workspace, (runningPerWorkspace.get(workspace) ?? 0) + 1);
  }

  const threads = new Map<string, QueuedJob[]>();
  for (const entry of queued) {
    const key = threadKey(entry.job);
    threads.set(key, [...(threads.get(key) ?? []), entry]);
  }

  for (const [key, entries] of threads) {
    let current = runningByThread.get(key);
    const stopped = new Set<string>();

    for (const stop of entries.filter((entry) => entry.job.kind === "stop")) {
      const target = stop.job.messageId;
      const asked = [current?.job, ...entries.map((entry) => entry.job)].find(
        (job) => job?.kind === "turn" && job.messageId === target,
      );
      if (asked !== undefined && asked.userId !== stop.job.userId) {
        steps.push({ kind: "drop", id: stop.id, reason: "not-asker" });
        continue;
      }
      if (current?.job.kind === "turn" && current.job.messageId === target) {
        steps.push({
          kind: "interrupt",
          id: current.id,
          messageId: target,
          reason: "stop-pressed",
        });
        steps.push({ kind: "drop", id: stop.id, reason: "stopped" });
        const workspace = workspaceKey(current.job);
        runningPerWorkspace.set(workspace, (runningPerWorkspace.get(workspace) ?? 1) - 1);
        current = undefined;
      } else if (
        entries.some((entry) => entry.job.kind === "turn" && entry.job.messageId === target)
      ) {
        stopped.add(target);
        steps.push({ kind: "drop", id: stop.id, reason: "stopped" });
      } else {
        steps.push({ kind: "drop", id: stop.id, reason: "stale-stop" });
      }
    }

    const turns = entries.filter((entry) => entry.job.kind === "turn");
    const live = turns.filter((entry) => !stopped.has(entry.job.messageId));
    for (const entry of turns.filter((turn) => stopped.has(turn.job.messageId))) {
      steps.push({ kind: "drop", id: entry.id, reason: "stopped" });
    }
    const newest = live.reduce<QueuedJob | undefined>(
      // On a tie, the one enqueued later.
      (best, entry) => (best === undefined || !newer(best.job, entry.job) ? entry : best),
      undefined,
    );
    for (const entry of live) {
      if (entry !== newest) {
        steps.push({ kind: "drop", id: entry.id, reason: "superseded" });
      }
    }
    const approved = entries
      .filter((entry) => entry.job.kind === "approved")
      .reduce<QueuedJob | undefined>(
        // On a tie, the one enqueued first.
        (oldest, entry) => (oldest === undefined || newer(oldest.job, entry.job) ? entry : oldest),
        undefined,
      );
    if (current === undefined && approved !== undefined) {
      const workspace = workspaceKey(approved.job);
      const count = runningPerWorkspace.get(workspace) ?? 0;
      if (count >= limits.maxRunningPerWorkspace) {
        steps.push({ kind: "wait", id: approved.id });
      } else {
        runningPerWorkspace.set(workspace, count + 1);
        steps.push({ kind: "start", id: approved.id });
      }
      continue;
    }
    if (newest === undefined || current?.job.kind === "approved") {
      continue;
    }
    if (current !== undefined && !newer(newest.job, current.job)) {
      steps.push({ kind: "drop", id: newest.id, reason: "superseded" });
      continue;
    }

    const workspace = workspaceKey(newest.job);
    const count = runningPerWorkspace.get(workspace) ?? 0;
    if (current === undefined && count >= limits.maxRunningPerWorkspace) {
      steps.push({ kind: "wait", id: newest.id });
      continue;
    }
    if (current !== undefined) {
      steps.push({
        kind: "interrupt",
        id: current.id,
        messageId: current.job.messageId,
        reason: "newer-message",
      });
    } else {
      runningPerWorkspace.set(workspace, count + 1);
    }
    steps.push({ kind: "start", id: newest.id });
  }
  return steps;
}

function newer(a: TurnJob, b: TurnJob): boolean {
  return Date.parse(a.receivedAt) > Date.parse(b.receivedAt);
}

function workspaceKey(job: TurnJob): string {
  return `${job.platform}:${job.workspaceId}`;
}
