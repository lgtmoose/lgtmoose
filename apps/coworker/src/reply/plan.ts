import type { AudienceMember, Decide, Label, Principal } from "../contracts/index.js";
import { buildReply, type SlackReply } from "../links/index.js";
import { splitReply } from "../loop/index.js";

export interface ReplyInput {
  /** The reply text, with the notice for a turn that stopped early already added. */
  readonly text: string;
  /** The label of every field the turn read (`TurnOutcome.labels`). */
  readonly labels: readonly Label[];
  readonly principal: Principal;
  readonly channelId: string;
  readonly threadId: string;
  /** Who can read the thread, resolved just before posting (`resolveAudience`). */
  readonly audience: readonly AudienceMember[];
  readonly decide: Decide;
}

/** Where each message of a reply goes. */
export type ReplyPlan =
  | { readonly kind: "thread"; readonly messages: readonly SlackReply[] }
  | {
      readonly kind: "dm";
      readonly messages: readonly SlackReply[];
      /** Posted in the thread instead. It carries no data. */
      readonly threadNotice: SlackReply;
    }
  /** Neither sink may carry the data: only this notice goes in the thread. */
  | { readonly kind: "refused"; readonly threadNotice: SlackReply };

export const DM_NOTICE =
  "I've sent you my answer by DM, because someone here may not read all of it.";
export const REFUSED_NOTICE = "I can't share this answer here or by DM.";
const EMPTY_REPLY = "_I have no answer to give._";

/**
 * Where a finished turn's reply goes and what it says (NIC-1423).
 *
 * - The thread, if `decide` runs every label for a reply there with this audience. A turn that read
 *   nothing has no labels: its reply holds only what the model wrote from the thread, which the
 *   thread may read.
 * - Otherwise a DM to the asker, if `decide` runs every label for it, and the thread gets a notice
 *   that holds no data.
 * - Otherwise nowhere: the thread gets a refusal.
 *
 * Every link in the reply must pass `decide` for every label, and for the reply's own text, which is
 * trusted: a link goes out only to an allowed host and only when no untrusted field was read (see
 * `buildReply`). The reply is then split into messages Slack accepts.
 */
export function planReply(input: ReplyInput): ReplyPlan {
  const { labels, principal, decide } = input;
  const runsFor = (sink: Parameters<Decide>[0]): boolean =>
    labels.every((label) => decide(sink, label, principal).outcome === "run");

  const thread = {
    kind: "thread-reply",
    channelId: input.channelId,
    threadId: input.threadId,
    audience: input.audience,
  } as const;
  if (runsFor(thread)) {
    return { kind: "thread", messages: messagesFor(input, "thread-reply") };
  }
  if (runsFor({ kind: "dm", personId: principal.personId })) {
    return {
      kind: "dm",
      messages: messagesFor(input, "dm"),
      threadNotice: plain(DM_NOTICE, input),
    };
  }
  return { kind: "refused", threadNotice: plain(REFUSED_NOTICE, input) };
}

/** The reply's own text: the model wrote it, so it is trusted, and the thread may read it. */
function replyLabel(principal: Principal): Label {
  const { platform, workspaceId } = principal.chat;
  return {
    source: "chat",
    readers: { kind: "workspace", workspace: { platform, workspaceId } },
    trusted: true,
  };
}

function messagesFor(input: ReplyInput, within: "thread-reply" | "dm"): SlackReply[] {
  let text = input.text.trim() === "" ? EMPTY_REPLY : input.text;
  // Each pass keeps a link only if `decide` runs it for that label. Removing a link nested in
  // another's label can complete the outer link after earlier labels' passes, so the passes repeat
  // until a whole round changes nothing: then every link left passed every label.
  const labels = [replyLabel(input.principal), ...input.labels];
  for (let before = ""; text !== before;) {
    before = text;
    for (const label of labels) {
      text = buildReply(text, label, input.principal, within, input.decide).reply.text;
    }
  }
  // A part is a slice of the text, so every link in it is a link of the whole, which passed:
  // building each part again changes nothing and only wraps it as a message.
  return splitReply(text).map(
    (part) =>
      buildReply(part, replyLabel(input.principal), input.principal, within, input.decide).reply,
  );
}

/** A notice with no data and no links. */
function plain(text: string, input: ReplyInput): SlackReply {
  return buildReply(
    text,
    replyLabel(input.principal),
    input.principal,
    "thread-reply",
    input.decide,
  ).reply;
}
