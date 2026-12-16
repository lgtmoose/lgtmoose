import type { TurnJob } from "../../contracts/index.js";
import { readSlackEvent } from "./events.js";
import { readSlackInteraction } from "./interactions.js";
import { verifySlackRequest, type SignedRequest } from "./verify.js";

export interface SlackHandlerDeps {
  readonly signingSecret: string;
  readonly now: () => Date;
  /**
   * Puts a job on the turn queue (NIC-1419), which drops a second job with the same `eventId`.
   * It must return within Slack's three seconds.
   */
  readonly enqueue: (job: TurnJob, eventId: string) => Promise<void>;
  /**
   * Deletes what the coworker keeps for a Slack account that was deactivated: its sign-ins to
   * custom sources (NIC-1504, NIC-1871). It must return within Slack's three seconds, and do
   * nothing more when called again for the same account.
   */
  readonly deactivated: (userId: string) => Promise<void>;
}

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
 * its sign-ins deleted (`deactivated`). If `enqueue` or `deactivated` fails, the error is thrown:
 * the caller answers with a server error, and Slack retries the event.
 */
export async function handleSlackEvents(
  request: SignedRequest,
  deps: SlackHandlerDeps,
): Promise<SlackResponse> {
  const now = deps.now();
  if (!verifySlackRequest(request, deps.signingSecret, now).ok) {
    return { status: 401, body: "" };
  }
  const action = readSlackEvent(request.rawBody, now);
  switch (action.kind) {
    case "challenge":
      return { status: 200, body: action.challenge };
    case "turn":
      await deps.enqueue(action.job, action.eventId);
      return { status: 200, body: "" };
    case "deactivated":
      await deps.deactivated(action.userId);
      return { status: 200, body: "" };
    case "ignore":
      return { status: 200, body: "" };
  }
}

/**
 * The Slack interactivity endpoint (NIC-1418): verify, then enqueue a stop click, then acknowledge.
 * A request that fails verification gets 401 and nothing else happens. Slack doesn't retry a click:
 * if `enqueue` fails, the error is thrown, and Slack shows the person that the click failed.
 */
export async function handleSlackInteractions(
  request: SignedRequest,
  deps: SlackHandlerDeps,
): Promise<SlackResponse> {
  const now = deps.now();
  if (!verifySlackRequest(request, deps.signingSecret, now).ok) {
    return { status: 401, body: "" };
  }
  const action = readSlackInteraction(request.rawBody, now);
  if (action.kind === "stop") {
    await deps.enqueue(action.job, action.eventId);
  }
  return { status: 200, body: "" };
}
