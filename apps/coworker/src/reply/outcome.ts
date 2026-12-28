import { setTimeout as sleep } from "node:timers/promises";

import type { Decide, Label, PendingAction, RunPlace } from "../contracts/index.js";
import { resolveAudience, type AudienceSource } from "../audience/index.js";

/** How an approved write ended, as the thread is told: no failure reason, which goes by DM. */
export type ThreadOutcome = "done" | "failed";

/** The line posted in the thread: who asked, the tool's gateway name, and how it ended. */
export interface ThreadOutcomeLine {
  readonly place: RunPlace;
  /** The asker's user id on the chat platform. */
  readonly askerUserId: string;
  readonly tool: string;
  readonly outcome: ThreadOutcome;
  /** Set when the thread may have this line already (NIC-2631). */
  readonly again?: boolean;
}

export interface ThreadOutcomeDeps {
  /**
   * Whether the coworker may speak in this channel for this asker now, as a turn there would be
   * admitted: the kill switch is off, the asker is staff of the workspace the coworker is
   * installed in, and the channel is turned on, not paused and not shared with another workspace.
   */
  readonly admitted: (action: PendingAction, place: RunPlace) => Promise<boolean>;
  readonly audience: AudienceSource;
  readonly decide: Decide;
  readonly post: (line: ThreadOutcomeLine) => Promise<void>;
}

/** What `createThreadOutcomePost` did with an action's outcome. */
export type ThreadOutcomeResult = "posted" | "no-place" | "not-admitted" | "asker-only" | "refused";

/**
 * Posts an approved write's outcome in the thread it was asked in (NIC-1896): one line that names
 * the asker, the tool and whether it ran, never its arguments, its summary or why it failed. The
 * arguments are the asker's alone (the gateway labels a write so), and the DM card carries them.
 *
 * The line is coworker-made, about a write the workspace's own coworker made, so it is labelled
 * for the staff of the asker's workspace. It is posted only when the action has a place, a turn
 * would be admitted there now (`admitted`), and `decide` lets everyone who can read the thread
 * read that: no guests and no one from another workspace. Where no one but the asker can read the
 * thread, as in their DM with the coworker, the DM card already told them, and nothing is posted.
 * Otherwise nothing is posted.
 *
 * An error from a check or the post is thrown; the caller logs it, and the DM stands.
 */
export function createThreadOutcomePost(deps: ThreadOutcomeDeps) {
  return async (
    action: PendingAction,
    outcome: { readonly state: ThreadOutcome; readonly again?: boolean },
  ): Promise<ThreadOutcomeResult> => {
    const place = action.place;
    if (place === undefined) return "no-place";
    if (!(await deps.admitted(action, place))) return "not-admitted";
    const { chat } = action.principal;
    const workspace = { platform: chat.platform, workspaceId: chat.workspaceId };
    const audience = await resolveAudience(deps.audience, workspace, place.channelId, []);
    if (audience.every((member) => member.personId === action.principal.personId)) {
      return "asker-only";
    }
    const label: Label = {
      source: "chat",
      readers: { kind: "workspace", workspace },
      trusted: true,
    };
    const sink = {
      kind: "thread-reply",
      channelId: place.channelId,
      threadId: place.threadId,
      audience,
    } as const;
    if (deps.decide(sink, label, action.principal).outcome !== "run") return "refused";
    await deps.post({
      place,
      askerUserId: chat.userId,
      tool: action.tool,
      outcome: outcome.state,
      ...(outcome.again === true ? { again: true } : {}),
    });
    return "posted";
  };
}

/** The longest a thread line may take, its reads included (NIC-1896). */
export const THREAD_POST_MS = 20_000;

/**
 * Time a worker keeps back after a thread line, in milliseconds, so it can still record the next
 * outcome or send a wake-up.
 */
export const THREAD_POST_SPARE_MS = 30_000;

/** Thrown, and logged, when a thread line takes longer than it was given. */
export class ThreadPostTimeoutError extends Error {
  constructor() {
    super("the thread line took too long");
    this.name = "ThreadPostTimeoutError";
  }
}

/** The longest a worker waits for the chat app's rate limit before it sends a result DM again. */
export const RESULT_WAIT_MS = 30_000;

/**
 * `tellAsker`, sent once more when the chat app rate-limits it (NIC-2556), after the wait it asked
 * for. Not when that wait is over `RESULT_WAIT_MS` or would leave less than `THREAD_POST_SPARE_MS`
 * of the worker's time (`remainingMs`): then, as for any other error, which may mean the message
 * was sent, it throws. `rateLimitMs` is the wait an error asks for, or undefined when it isn't a
 * rate limit.
 */
export function tellAskerPatiently<Outcome extends { readonly state: ThreadOutcome }>(
  tellAsker: (action: PendingAction, outcome: Outcome) => Promise<void>,
  rateLimitMs: (error: unknown) => number | undefined,
  remainingMs: () => number,
  wait: (ms: number) => Promise<unknown> = sleep,
) {
  return async (action: PendingAction, outcome: Outcome): Promise<void> => {
    try {
      await tellAsker(action, outcome);
    } catch (error) {
      const waitMs = rateLimitMs(error);
      const most = Math.min(RESULT_WAIT_MS, remainingMs() - THREAD_POST_SPARE_MS);
      if (waitMs === undefined || waitMs > most) throw error;
      await wait(waitMs);
      await tellAsker(action, outcome);
    }
  };
}

/**
 * Tells the asker by DM (`tellAsker`), then posts in the thread (`postInThread`). A DM that fails
 * is thrown, and nothing goes to the thread, whose failure line points to the DM. A thread post
 * that fails is logged by kind, and the DM stands.
 *
 * The thread post may take `THREAD_POST_MS`, and no more than the worker's time left
 * (`remainingMs`) less `THREAD_POST_SPARE_MS`; with less than that, it isn't started. One that runs
 * over is logged and left: the worker goes on, and the line may still be posted if it finishes
 * later. A large channel's audience takes many reads, so a line there may not be posted.
 */
export function tellAskerThenThread<Outcome extends { readonly state: ThreadOutcome }>(
  tellAsker: (action: PendingAction, outcome: Outcome) => Promise<void>,
  postInThread: (action: PendingAction, outcome: Outcome) => Promise<unknown>,
  remainingMs: () => number,
  log: (message: string, detail: Readonly<Record<string, unknown>>) => void = (message, detail) =>
    console.warn(message, detail),
) {
  return async (action: PendingAction, outcome: Outcome): Promise<void> => {
    await tellAsker(action, outcome);
    const budget = Math.min(THREAD_POST_MS, remainingMs() - THREAD_POST_SPARE_MS);
    const detail = { actionId: action.id, outcome: outcome.state };
    if (budget <= 0) {
      log("coworker: no time left to post an approved write's outcome in its thread", detail);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        postInThread(action, outcome),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ThreadPostTimeoutError()), budget);
        }),
      ]);
    } catch (error) {
      log("coworker: couldn't post an approved write's outcome in its thread", {
        ...detail,
        error: error instanceof Error ? error.name : typeof error,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}
