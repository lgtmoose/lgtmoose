import type { TurnJob } from "../contracts/index.js";
import { threadKey } from "./keys.js";

/**
 * A job that runs: a turn, or a scheduled routine's run (NIC-1959). The queue runs both the same
 * way; a stop only stops one.
 */
export type RunJob = Extract<TurnJob, { kind: "turn" | "routine" }>;

/** Whether the job runs, rather than stops a run. */
export function isRunJob(job: TurnJob): job is RunJob {
  return job.kind !== "stop";
}

/** A job waiting on the queue, in the order it was enqueued. */
export interface QueuedJob {
  readonly id: string;
  readonly job: TurnJob;
  /** Waiting out a retry's backoff, so it can't start yet. */
  readonly notDue?: boolean;
  /** It started before, and its worker crashed or failed. */
  readonly retry?: boolean;
}

type QueuedRun = QueuedJob & { readonly job: RunJob };

/** A turn, or a routine's run, that is running now. */
export interface RunningTurn {
  readonly id: string;
  readonly job: RunJob;
}

export type Step =
  /** Start this queued turn. */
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
  /**
   * Leave this queued turn for later: another person's turn runs or goes first in its thread, it may
   * not replace its asker's running turn, its workspace is at its cap, or it isn't due yet.
   */
  | { readonly kind: "wait"; readonly id: string };

export type InterruptReason = "stop-pressed" | "newer-message";
/**
 * - `stopped`: a stop job did its work, or stopped a turn before it started.
 * - `stale-stop`: a stop for a turn that isn't queued or running.
 * - `not-asker`: a stop pressed by someone other than the person who asked. It changes nothing.
 * - `superseded`: a turn older than its asker's newer message in the thread.
 */
export type DropReason = "stopped" | "stale-stop" | "not-asker" | "superseded";

export interface PlanLimits {
  /** At most this many turns run at once in one workspace. */
  readonly maxRunningPerWorkspace: number;
}

/**
 * Whether this turn may stop its asker's running turn to start in its place (NIC-2322). A turn that
 * would be refused waits for the running one to end.
 */
export type MayReplace = (job: RunJob) => boolean;

/**
 * What the queue does next (NIC-1419), from what is queued and what is running. Plain code, the
 * same answer for the same inputs. Per thread:
 * - A routine's run is a turn here: its `messageId` is its header message, and its asker is the
 *   routine's creator (NIC-1959).
 * - A stop interrupts the running turn it names, or drops that turn while it is still queued.
 *   A stop for any other turn is stale and dropped: it can't stop a newer turn. Only the person
 *   who asked may stop a turn, and only a routine's creator its run: a stop from another account
 *   is dropped and changes nothing (NIC-1942).
 * - Of one person's turns in a thread that no stop names, only the newest, by when its message was
 *   written, can start. As the turn job contract says, a newer message stops the same person's
 *   older turn: theirs still queued are dropped, and one running is interrupted. A queued turn
 *   older than their running one is dropped and never starts. One that `mayReplace` refuses
 *   interrupts nothing: it waits for the running turn to end (NIC-2322).
 * - A thread runs one turn at a time. Different people's turns there take their order from when
 *   they were written, and wait for the running one to end (NIC-2251). A retry goes after the
 *   others, so a turn that keeps crashing its worker doesn't hold them up.
 * - A turn that would start in a workspace at its cap waits. Replacing a thread's running turn
 *   takes no new place.
 * - A free place goes to the asker with the fewest turns running in the workspace, then to the
 *   thread queued first (NIC-2570). All its routines count as one asker, so neither a person's
 *   many DMs nor the runs due at 9 am take every place that frees up while someone else waits. A
 *   thread counts as its least busy asker, since a turn there may wait behind another person's.
 * - A turn waiting out a retry's backoff waits and takes no place, so it can't hold up another
 *   thread (NIC-2207).
 */
export function plan(
  queued: readonly QueuedJob[],
  running: readonly RunningTurn[],
  limits: PlanLimits,
  mayReplace: MayReplace = () => true,
): Step[] {
  const steps: Step[] = [];
  const runningByThread = new Map(running.map((turn) => [threadKey(turn.job), turn]));
  /** Running turns by workspace, and by asker in it. */
  const counts = new Map<string, number>();
  const countOf = (key: string): number => counts.get(key) ?? 0;
  const count = (job: RunJob, change: 1 | -1): void => {
    for (const key of [workspaceKey(job), askerKey(job)]) counts.set(key, countOf(key) + change);
  };
  for (const turn of running) count(turn.job, 1);
  /** Each thread's next turn that needs a free place, in the order the threads were queued. */
  const needPlace: { readonly next: QueuedRun; readonly due: readonly QueuedRun[] }[] = [];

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
        (job) => job !== undefined && isRunJob(job) && job.messageId === target,
      );
      if (asked !== undefined && asked.userId !== stop.job.userId) {
        steps.push({ kind: "drop", id: stop.id, reason: "not-asker" });
        continue;
      }
      if (current?.job.messageId === target) {
        steps.push({
          kind: "interrupt",
          id: current.id,
          messageId: target,
          reason: "stop-pressed",
        });
        steps.push({ kind: "drop", id: stop.id, reason: "stopped" });
        count(current.job, -1);
        current = undefined;
      } else if (entries.some((entry) => isRunJob(entry.job) && entry.job.messageId === target)) {
        stopped.add(target);
        steps.push({ kind: "drop", id: stop.id, reason: "stopped" });
      } else {
        steps.push({ kind: "drop", id: stop.id, reason: "stale-stop" });
      }
    }

    const turns = entries.filter((entry): entry is QueuedRun => isRunJob(entry.job));
    const live = turns.filter((entry) => !stopped.has(entry.job.messageId));
    for (const entry of turns.filter((turn) => stopped.has(turn.job.messageId))) {
      steps.push({ kind: "drop", id: entry.id, reason: "stopped" });
    }
    // Each person's newest turn; on a tie, the one enqueued later.
    const newest = new Map<string, QueuedJob>();
    for (const entry of live) {
      const best = newest.get(entry.job.userId);
      if (best === undefined || !newer(best.job, entry.job)) newest.set(entry.job.userId, entry);
    }
    const asked: QueuedRun[] = [];
    for (const entry of live) {
      const running = current?.job.userId === entry.job.userId ? current.job : undefined;
      const replaced = running !== undefined && !newer(entry.job, running);
      if (replaced || entry !== newest.get(entry.job.userId)) {
        steps.push({ kind: "drop", id: entry.id, reason: "superseded" });
      } else {
        asked.push(entry);
      }
    }

    const due = asked.filter((entry) => entry.notDue !== true);
    // The running turn's asker, or with none running, whoever asked first and hasn't started.
    const next =
      current === undefined
        ? due.reduce<QueuedRun | undefined>(
            (first, entry) => (first === undefined || goesFirst(entry, first) ? entry : first),
            undefined,
          )
        : due.find((entry) => entry.job.userId === current?.job.userId);
    for (const entry of asked) {
      if (entry !== next) steps.push({ kind: "wait", id: entry.id });
    }
    if (next === undefined) continue;
    if (current === undefined) {
      needPlace.push({ next, due });
      continue;
    }
    if (!mayReplace(next.job)) {
      steps.push({ kind: "wait", id: next.id });
      continue;
    }
    steps.push({
      kind: "interrupt",
      id: current.id,
      messageId: current.job.messageId,
      reason: "newer-message",
    });
    steps.push({ kind: "start", id: next.id });
    count(current.job, -1);
    count(next.job, 1);
  }

  while (needPlace.length > 0) {
    const busy = needPlace.map(({ due }) =>
      Math.min(...due.map(({ job }) => countOf(askerKey(job)))),
    );
    for (const { next } of needPlace.splice(busy.indexOf(Math.min(...busy)), 1)) {
      const { id, job } = next;
      const full = countOf(workspaceKey(job)) >= limits.maxRunningPerWorkspace;
      steps.push({ kind: full ? "wait" : "start", id });
      if (!full) count(job, 1);
    }
  }
  return steps;
}

/** Whether `a` starts before `b`, another person's turn in the thread. */
function goesFirst(a: QueuedJob, b: QueuedJob): boolean {
  if ((a.retry === true) !== (b.retry === true)) return b.retry === true;
  return newer(b.job, a.job);
}

/**
 * Whether `a`'s message was written after `b`'s. A Slack message's id is the time it was written, so
 * one delivered late still counts as older (NIC-2066). So does an old message edited to mention the
 * coworker. Otherwise, by when each was received.
 */
export function newer(a: TurnJob, b: TurnJob): boolean {
  if (a.platform === "slack") {
    const [atA, atB] = [Number(a.messageId), Number(b.messageId)];
    if (Number.isFinite(atA) && Number.isFinite(atB) && atA !== atB) return atA > atB;
  }
  return Date.parse(a.receivedAt) > Date.parse(b.receivedAt);
}

function workspaceKey(job: TurnJob): string {
  return `${job.platform}:${job.workspaceId}`;
}

/** Who a turn's place counts for: its asker, or all of the workspace's routines as one. */
function askerKey(job: RunJob): string {
  return `${workspaceKey(job)}:${job.kind === "routine" ? "routines" : job.userId}`;
}
