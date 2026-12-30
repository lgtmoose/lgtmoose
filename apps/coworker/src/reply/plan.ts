import { answerBlockId, failedBlockId } from "../chat/slack/index.js";
import type { AudienceMember, Decide, Label, Principal, TurnJob } from "../contracts/index.js";
import { buildReply, escapeOtherTokens, type SlackReply } from "../links/index.js";
import { splitReply } from "../loop/index.js";

export interface ReplyInput {
  /** The reply text, with the notice for a turn that stopped early already added. */
  readonly text: string;
  /** The label of every field the turn read (`TurnOutcome.labels`). */
  readonly labels: readonly Label[];
  readonly principal: Principal;
  readonly channelId: string;
  readonly threadId: string;
  /**
   * Who can read the thread, resolved just before posting (`resolveAudience`). Empty when it
   * couldn't be read: the asker is always in it.
   */
  readonly audience: readonly AudienceMember[];
  readonly decide: Decide;
  /** Why the turn stopped early, as fixed text (`statusNotice`), for a thread that isn't given the reply. */
  readonly stopped?: string | undefined;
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
  "I've sent you my answer by DM, because someone here may not read all of it. To follow up on it, reply in its thread there.";
/** `DM_NOTICE` when who can see the thread couldn't be read. */
export const UNREAD_DM_NOTICE =
  "I've sent you my answer by DM, because I couldn't check who can see this thread. To follow up on it, reply in its thread there.";
/** For a turn that stopped early: it has no answer, only what it wrote until then (NIC-2637). */
export const PARTIAL_DM_NOTICE =
  "I've sent you what I had written so far by DM, because someone here may not read all of it. To follow up on it, reply in its thread there.";
/** `PARTIAL_DM_NOTICE` when who can see the thread couldn't be read. */
export const UNREAD_PARTIAL_DM_NOTICE =
  "I've sent you what I had written so far by DM, because I couldn't check who can see this thread. To follow up on it, reply in its thread there.";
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
  if (threadMayRead(input, labels)) {
    return { kind: "thread", messages: messagesFor(input, "thread-reply") };
  }
  if (runsFor(decide, { kind: "dm", personId: principal.personId }, labels, principal)) {
    return {
      kind: "dm",
      messages: messagesFor(input, "dm"),
      threadNotice: plain(dmNotice(input.audience, input.stopped), input),
    };
  }
  return { kind: "refused", threadNotice: plain(REFUSED_NOTICE, input) };
}

/** What the thread is told when the answer goes by DM: for a turn that stopped early, why first. */
export function dmNotice(audience: readonly AudienceMember[], stopped?: string): string {
  if (stopped !== undefined) {
    return `${stopped}\n\n${audience.length === 0 ? UNREAD_PARTIAL_DM_NOTICE : PARTIAL_DM_NOTICE}`;
  }
  return audience.length === 0 ? UNREAD_DM_NOTICE : DM_NOTICE;
}

/** Everything about a reply but its text and labels. */
export type ReplyContext = Omit<ReplyInput, "text" | "labels" | "stopped">;

function runsFor(
  decide: Decide,
  sink: Parameters<Decide>[0],
  labels: readonly Label[],
  principal: Principal,
): boolean {
  return labels.every((label) => decide(sink, label, principal).outcome === "run");
}

/** Whether `decide` runs every label for a reply in the thread, with the thread's audience. */
export function threadMayRead(context: ReplyContext, labels: readonly Label[]): boolean {
  const thread = {
    kind: "thread-reply",
    channelId: context.channelId,
    threadId: context.threadId,
    audience: context.audience,
  } as const;
  return runsFor(context.decide, thread, labels, context.principal);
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
  const text = filterLinks(
    input.text.trim() === "" ? EMPTY_REPLY : input.text,
    input.labels,
    input,
    within,
  );
  // A part is a slice of the text, plus at most the fences of a code block it splits, so every link
  // in it is a link of the whole, which passed: building each part again changes nothing and only
  // wraps it as a message.
  return splitReply(text).map((part) => wrap(part, input, within));
}

/** Wraps text whose links already passed as a message. It holds no link `decide` didn't run. */
export function wrap(
  text: string,
  context: ReplyContext,
  within: "thread-reply" | "dm",
): SlackReply {
  return buildReply(text, replyLabel(context.principal), context.principal, within, context.decide)
    .reply;
}

/** A code block, or one still open at the end of the text. */
const CODE_BLOCK = /```[^]*?(?:```|$)/g;

/** A language name on a line of its own after the fence, as Markdown has it. */
const LANGUAGE =
  /^```(?:bash|c|console|cpp|csharp|css|csv|diff|dockerfile|go|graphql|hcl|html|http|ini|java|javascript|js|json|jsonc|jsonl|jsx|kotlin|kt|makefile|markdown|md|mermaid|nginx|php|plaintext|powershell|promql|py|python|rb|ruby|rs|rust|scala|scss|sh|shell|sql|swift|terraform|tf|text|toml|ts|tsx|txt|typescript|xml|yaml|yml|zsh)[ \t]*(?=\n)/i;

/** Slack has no language names on code blocks and shows one as the code's first line (NIC-2413). */
function withoutLanguages(text: string): string {
  return text.replace(CODE_BLOCK, (block) => block.replace(LANGUAGE, "```"));
}

/** A link, a closed code block, or a closed code span on one line: a backtick in a label opens no code. */
const LINK_OR_CODE = /<[a-z][a-z0-9+.-]*:[^<>\n]*>|```[^]*?```|(?<!`)`[^`\n]+`(?!`)/gi;

/**
 * Shows each link inside code as written, escaped so that it is no link, since someone may copy it
 * (NIC-2661). Its address is as harmless there as a bare one. Run once, on the model's own text: the
 * filter writes backticks of its own.
 */
function withCodeLinks(text: string): string {
  return text.replace(LINK_OR_CODE, (match) => {
    const escaped = match.replace(/<(?=[a-z][a-z0-9+.-]*:)/gi, "&lt;");
    return match.startsWith("<") || escaped === match ? match : escaped.replaceAll(">", "&gt;");
  });
}

/**
 * The text with every link that `decide` doesn't run for one of `labels`, or for the reply's own
 * label, written out as plain text. Every `<` that then opens no allowed token is escaped.
 */
export function filterLinks(
  input: string,
  labels: readonly Label[],
  context: ReplyContext,
  within: "thread-reply" | "dm",
): string {
  let text = withCodeLinks(withoutLanguages(input));
  // A question asked in a DM is answered in that DM, as a thread only the asker reads.
  const { audience, principal } = context;
  const askerOnly =
    within === "dm" ||
    (audience.length > 0 && audience.every((member) => member.personId === principal.personId));
  // Each pass keeps a link only if `decide` runs it for that label. Removing a link nested in
  // another's label can complete the outer link after earlier labels' passes, so the passes repeat
  // until a whole round changes nothing: then every link left passed every label.
  const all = [replyLabel(context.principal), ...labels];
  for (let before = ""; text !== before;) {
    before = text;
    for (const label of all) {
      text = buildReply(text, label, principal, within, context.decide, askerOnly).reply.text;
    }
  }
  return escapeOtherTokens(text);
}

/**
 * A message of fixed text the coworker wrote itself, such as a refusal or a failure notice. Pass
 * only text written in code: it carries no data and isn't filtered.
 */
export function noticeReply(text: string): SlackReply {
  return {
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true }, expand: true }],
    unfurl_links: false,
    unfurl_media: false,
  };
}

/** A notice that the question failed, or that its answer may miss a part (`restLost`), which a look in the thread finds (`createFailedLook`, NIC-2599). */
export function failedReply(job: TurnJob, text: string, restLost = false): SlackReply {
  return marked(noticeReply(text), failedBlockId(job, restLost));
}

/** A reply that says that part of the answer may be missing, so that look finds it too (NIC-2626). */
export function restLostReply(job: TurnJob, reply: SlackReply): SlackReply {
  return marked(reply, failedBlockId(job, true));
}

/** The plan, with an answer that goes by DM marked as this turn's (`answerBlockId`, NIC-2633). */
export function markAnswer(plan: ReplyPlan, turnId: string): ReplyPlan {
  if (plan.kind !== "dm") return plan;
  const messages = plan.messages.map((message, index) =>
    index === 0 ? marked(message, answerBlockId(turnId)) : message,
  );
  return { ...plan, messages };
}

function marked(reply: SlackReply, blockId: string): SlackReply {
  const [first, ...rest] = reply.blocks;
  const labelled = { ...first, block_id: blockId };
  return { ...reply, blocks: [labelled, ...rest] };
}

/** A notice with no data and no links. */
function plain(text: string, input: ReplyInput): SlackReply {
  return wrap(text, input, "thread-reply");
}
