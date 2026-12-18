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
    outcome: { readonly state: ThreadOutcome },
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
    });
    return "posted";
  };
}

/**
 * Tells the asker by DM (`tellAsker`), then posts in the thread (`postInThread`). A DM that fails
 * is thrown, and nothing goes to the thread, whose failure line points to the DM. A thread post
 * that fails is logged by kind, and the DM stands.
 */
export function tellAskerThenThread<Outcome extends { readonly state: ThreadOutcome }>(
  tellAsker: (action: PendingAction, outcome: Outcome) => Promise<void>,
  postInThread: (action: PendingAction, outcome: Outcome) => Promise<unknown>,
  log: (message: string, detail: Readonly<Record<string, unknown>>) => void = (message, detail) =>
    console.warn(message, detail),
) {
  return async (action: PendingAction, outcome: Outcome): Promise<void> => {
    await tellAsker(action, outcome);
    try {
      await postInThread(action, outcome);
    } catch (error) {
      log("coworker: couldn't post an approved write's outcome in its thread", {
        actionId: action.id,
        outcome: outcome.state,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };
}
