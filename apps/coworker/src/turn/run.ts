import type Anthropic from "@anthropic-ai/sdk";

import type {
  AudienceMember,
  ChatAccount,
  Decide,
  Label,
  RunToken,
  ToolGateway,
  TurnJob,
} from "../contracts/index.js";
import type { SlackReply } from "../links/index.js";
import { resolveAudience, type AudienceSource } from "../audience/index.js";
import { resolvePrincipal, type IdentitySource } from "../identity/index.js";
import {
  runTurn,
  statusNotice,
  type ModelPort,
  type Pricing,
  type TurnCaps,
  type TurnStatus,
} from "../loop/index.js";
import {
  noticeReply,
  planReply,
  ReplyStream,
  workingMessage,
  type ReplyPlan,
  type WorkingMessage,
} from "../reply/index.js";

type TurnRequest = Extract<TurnJob, { kind: "turn" }>;

/** Where a message goes in chat: a thread, by its channel and the thread's first message. */
export interface ThreadRef {
  readonly channelId: string;
  readonly threadId: string;
}

/** What a turn posts, behind the chat adapter (Slack's `chat.postMessage` and `chat.update`). */
export interface ChatPoster {
  /** Posts in the thread and resolves with the new message's id. */
  post(thread: ThreadRef, message: SlackReply | WorkingMessage): Promise<string>;
  /**
   * Replaces a message the coworker posted. The adapter sends updates to one message one at a
   * time, in the order they were called: a call is sent only once every earlier call to that
   * message has settled. Each call's time limit starts when its own request is sent, not while it
   * waits. So a slow preview lands before the finished reply, not on top of it.
   *
   * Not covered: a request the adapter gave up on that Slack still applies later, after the next
   * update. That preview holds only what the thread could read when the turn started.
   */
  update(channelId: string, messageId: string, message: SlackReply | WorkingMessage): Promise<void>;
  /** Sends messages to the account by DM, in order. */
  dm(account: ChatAccount, messages: readonly SlackReply[]): Promise<void>;
}

/**
 * The thread as the model sees it (the chat adapter reads it by id, so the queue holds no text).
 * Ends with the asker's message `job.messageId`.
 */
export interface ThreadReader {
  read(job: TurnRequest): Promise<readonly Anthropic.MessageParam[]>;
}

/** Issues the run token for a turn and writes the gateway's record of it (NIC-1425). */
export interface RunIssuer {
  issue(principal: RunToken["principal"], expiresAt: Date): Promise<RunToken>;
}

export interface TurnDeps {
  readonly identity: IdentitySource;
  readonly audience: AudienceSource;
  readonly thread: ThreadReader;
  readonly poster: ChatPoster;
  readonly runs: RunIssuer;
  readonly gateway: ToolGateway;
  readonly model: ModelPort;
  readonly decide: Decide;
  readonly system: string;
  readonly caps: TurnCaps;
  readonly pricing: Pricing;
  readonly maxToolResultChars: number;
  /** The least time between two streamed previews, in milliseconds. */
  readonly previewIntervalMs: number;
  /** How long the finished reply waits for a preview still being posted, in milliseconds. */
  readonly previewSettleMs: number;
  readonly now?: () => number;
}

export type TurnResult =
  | { readonly kind: "refused-asker"; readonly reason: string }
  | { readonly kind: "answered"; readonly status: TurnStatus; readonly delivery: ReplyPlan["kind"] }
  /** Something failed outside the model loop: the working message says so. */
  | { readonly kind: "failed"; readonly stage: Stage };

/** Where a turn failed: reading the thread, starting the run, the loop, or posting the reply. */
type Stage = "thread" | "start" | "run" | "deliver";

const FAILED_NOTICE = "_Something went wrong, so I stopped. Try again in a moment._";

/**
 * Runs one chat turn from its job to its reply (NIC-1423):
 *
 * 1. Finds who asked (`resolvePrincipal`). Anyone it refuses gets its reply in the thread, and
 *    nothing is read.
 * 2. Posts the working message with its stop button.
 * 3. Reads the thread, issues the run token and runs the loop, streaming the reply into the
 *    working message while `ReplyStream` allows it.
 * 4. Reads who can see the thread again, now, and posts the finished reply where `planReply`
 *    says: the thread, a DM with a notice in the thread, or only a refusal. A turn that stopped
 *    early says why after its text. If the audience can't be read, the thread isn't used.
 *
 * `interrupt` aborts when a newer message or the stop button stops the turn.
 */
export async function runChatTurn(
  job: TurnRequest,
  deps: TurnDeps,
  interrupt: AbortSignal,
): Promise<TurnResult> {
  const now = deps.now ?? Date.now;
  const account: ChatAccount = {
    platform: job.platform,
    workspaceId: job.workspaceId,
    userId: job.userId,
  };
  const where: ThreadRef = { channelId: job.channelId, threadId: job.threadId };
  const workspace = { platform: job.platform, workspaceId: job.workspaceId };

  const asker = await resolvePrincipal(deps.identity, account);
  if (!asker.ok) {
    await deps.poster.post(where, noticeReply(asker.reply));
    return { kind: "refused-asker", reason: asker.reason };
  }
  const principal = asker.principal;
  const workingId = await deps.poster.post(where, workingMessage(job.messageId));
  const fail = async (stage: Stage): Promise<TurnResult> => {
    await deps.poster
      .update(job.channelId, workingId, noticeReply(FAILED_NOTICE))
      .catch(() => undefined);
    return { kind: "failed", stage };
  };

  let messages: readonly Anthropic.MessageParam[];
  let startAudience: AudienceMember[];
  let token: RunToken;
  try {
    messages = await deps.thread.read(job);
  } catch {
    return fail("thread");
  }
  try {
    // Resources aren't known yet: a field labelled for one stops the stream, and the finished
    // reply reads the audience again with its resources.
    startAudience = await resolveAudience(deps.audience, workspace, job.channelId, []);
    token = await deps.runs.issue(principal, new Date(now() + deps.caps.maxMs));
  } catch {
    return fail("start");
  }

  const context = {
    principal,
    channelId: job.channelId,
    threadId: job.threadId,
    decide: deps.decide,
  };
  const stream = new ReplyStream({
    ...context,
    audience: startAudience,
    minIntervalMs: deps.previewIntervalMs,
    now,
    show: (preview) =>
      deps.poster.update(job.channelId, workingId, workingMessage(job.messageId, preview)),
  });

  let outcome;
  try {
    outcome = await runTurn({
      model: deps.model,
      gateway: deps.gateway,
      token,
      system: deps.system,
      messages,
      caps: deps.caps,
      pricing: deps.pricing,
      interrupt,
      onText: (delta, labels) => stream.push(delta, labels),
      maxToolResultChars: deps.maxToolResultChars,
      now,
    });
  } catch {
    await stream.finish(deps.previewSettleMs);
    return fail("run");
  }
  await stream.finish(deps.previewSettleMs);

  let audience: AudienceMember[] = [];
  try {
    audience = await resolveAudience(
      deps.audience,
      workspace,
      job.channelId,
      resourcesOf(outcome.labels),
    );
  } catch {
    // Unknown: `decide` refuses the thread for an empty audience, so the reply goes by DM or not
    // at all. A turn that read nothing has no labels and may still answer in the thread, since
    // its reply holds only what the model wrote from the thread.
    audience = [];
  }

  let plan: ReplyPlan;
  try {
    const notice = statusNotice(outcome.status);
    const text = [outcome.text, notice]
      .filter((part) => part !== undefined && part !== "")
      .join("\n\n");
    plan = planReply({ ...context, text, labels: outcome.labels, audience });
    await deliver(plan, deps.poster, job, workingId, account);
  } catch {
    return fail("deliver");
  }
  return { kind: "answered", status: outcome.status, delivery: plan.kind };
}

async function deliver(
  plan: ReplyPlan,
  poster: ChatPoster,
  job: TurnRequest,
  workingId: string,
  account: ChatAccount,
): Promise<void> {
  switch (plan.kind) {
    case "thread": {
      const [first, ...rest] = plan.messages;
      if (first !== undefined) await poster.update(job.channelId, workingId, first);
      for (const message of rest) {
        await poster.post({ channelId: job.channelId, threadId: job.threadId }, message);
      }
      return;
    }
    case "dm":
      // The notice goes first, so the thread never keeps a preview once the reply has moved.
      await poster.update(job.channelId, workingId, plan.threadNotice);
      await poster.dm(account, plan.messages);
      return;
    case "refused":
      await poster.update(job.channelId, workingId, plan.threadNotice);
      return;
  }
}

/** The resources that source-access labels name, once each. */
function resourcesOf(labels: readonly Label[]): string[] {
  const resources = new Set<string>();
  for (const label of labels) {
    if (label.readers.kind === "source-access") resources.add(label.readers.resource);
  }
  return [...resources];
}
