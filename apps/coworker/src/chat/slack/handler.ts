import type { ApprovalClick, UndoClick } from "../../approvals/index.js";
import type { TurnJob } from "../../contracts/index.js";
import { readSlackEvent } from "./events.js";
import { readSlackInteraction } from "./interactions.js";
import { signedBySlack, type SignedRequest } from "./verify.js";
import { SlackApiError } from "./web.js";

export interface SlackHandlerDeps {
  readonly signingSecret: string;
  readonly now: () => Date;
  /**
   * Puts a job on the turn queue (NIC-1419), which drops a second job with the same `eventId`.
   * It must return within Slack's three seconds. With `lastTry`, Slack sends the event no more, so
   * a question that can't be queued now is lost: `enqueue` tells its asker then (NIC-2625).
   */
  readonly enqueue: (job: TurnJob, eventId: string, lastTry: boolean) => Promise<void>;
  /**
   * Ends what a deactivated Slack account set up: deletes its sign-ins to custom sources
   * (NIC-1504, NIC-1871), each revoked at its source where it can be (NIC-1919), pauses the
   * routines it created (NIC-1969), and expires the writes it asked for that are still held
   * (NIC-1970).
   * It must return within Slack's three seconds, and do nothing more when called again for the
   * same account.
   */
  readonly deactivated: (userId: string) => Promise<void>;
  /**
   * Publishes the App Home of the Slack user who opened it (NIC-1887), built only from settings and
   * that user's own rows. Undefined when the coworker can't publish one (no bot token). A failure
   * is logged and the event still acknowledged: Slack shows the Home it had.
   */
  readonly homeOpened?: ((account: HomeOpener) => Promise<void>) | undefined;
  /**
   * Decides a held write from a click on its approval card, and answers at the click's
   * `responseUrl` (NIC-1891). It must return within Slack's three seconds. Undefined when the
   * endpoint has no store of held writes: a click is then acknowledged and nothing changes.
   */
  readonly decideClick?: ((click: ApprovalClick, responseUrl: string) => Promise<void>) | undefined;
  /**
   * Undoes a done write from a click on its Undo button, and answers at the click's `responseUrl`
   * (NIC-1912). It must return within Slack's three seconds. Undefined when the endpoint has no
   * store of held writes: a click is then acknowledged and nothing changes.
   */
  readonly undoClick?: ((click: UndoClick, responseUrl: string) => Promise<void>) | undefined;
}

/** Who opened the App Home: their Slack user id, in the workspace the event came from. */
export interface HomeOpener {
  readonly workspaceId: string;
  readonly userId: string;
}

/** Slack sends an event that failed up to three times more: at once, a minute later and five minutes later. */
const LAST_RETRY = "3";

export interface SlackResponse {
  readonly status: number;
  readonly body: string;
  /** The body's content type; `text/plain` when unset. */
  readonly contentType?: string | undefined;
}

/**
 * The Slack Events API endpoint (NIC-1418): verify, then enqueue or answer, then acknowledge. A
 * request that fails verification gets 401 and nothing else happens. A retry of an event is
 * enqueued again; the queue drops it by its event id. An account Slack says was deactivated has
 * its sign-ins deleted, its routines paused and its held writes expired (`deactivated`). Opening the app's Home tab publishes the opener's App Home
 * (`homeOpened`); a failure there is only logged, and the event acknowledged. If `enqueue` or `deactivated` fails, the error is thrown:
 * the caller answers with a server error, and Slack retries the event.
 */
export async function handleSlackEvents(
  request: SignedRequest,
  deps: SlackHandlerDeps,
): Promise<SlackResponse> {
  const now = deps.now();
  if (!signedBySlack(request, deps.signingSecret, now)) {
    return { status: 401, body: "" };
  }
  const action = readSlackEvent(request.rawBody, now);
  switch (action.kind) {
    case "challenge":
      return { status: 200, body: action.challenge };
    case "turn":
      await deps.enqueue(action.job, action.eventId, request.retry === LAST_RETRY);
      return { status: 200, body: "" };
    case "deactivated":
      await deps.deactivated(action.userId);
      return { status: 200, body: "" };
    case "home":
      try {
        await deps.homeOpened?.({ workspaceId: action.workspaceId, userId: action.userId });
      } catch (error) {
        // Slack's error code, or the error's kind: never its message, which could quote an answer.
        console.warn("coworker: couldn't publish a person's App Home", {
          error: error instanceof SlackApiError ? error.code : errorKind(error),
        });
      }
      return { status: 200, body: "" };
    case "ignore":
      return { status: 200, body: "" };
  }
}

function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The Slack interactivity endpoint (NIC-1418): verify, then enqueue a stop click, decide an
 * approval click (`decideClick`, NIC-1891) or undo a write (`undoClick`, NIC-1912), then
 * acknowledge. A request that fails verification gets 401 and nothing else happens. Slack doesn't
 * retry a click: if `enqueue`, `decideClick` or `undoClick` fails, the error is thrown, and Slack
 * shows the person that the click failed.
 */
export async function handleSlackInteractions(
  request: SignedRequest,
  deps: SlackHandlerDeps,
): Promise<SlackResponse> {
  const now = deps.now();
  if (!signedBySlack(request, deps.signingSecret, now)) {
    return { status: 401, body: "" };
  }
  const action = readSlackInteraction(request.rawBody, now);
  if (action.kind === "stop") {
    await deps.enqueue(action.job, action.eventId, false);
  } else if (action.kind === "decide") {
    await deps.decideClick?.(action.click, action.responseUrl);
  } else if (action.kind === "undo") {
    await deps.undoClick?.(action.click, action.responseUrl);
  }
  return { status: 200, body: "" };
}
