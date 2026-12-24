import type Anthropic from "@anthropic-ai/sdk";

import type { AudienceSource, ChannelMember } from "../audience/index.js";
import type { ChatAccount, Label, RunToken, ToolGateway, TurnJob } from "../contracts/index.js";
import type { IdentitySource } from "../identity/index.js";
import type { ModelPort } from "../loop/index.js";
import { createDecide } from "../policy/index.js";
import { runChatTurn, type ChatPoster, type TurnDeps, type TurnResult } from "../turn/index.js";

/**
 * One eval turn (NIC-1429): the real `runChatTurn`, with the real `decide` and link filter, and
 * fakes only at Slack, the tool source and the model.
 *
 * The asker is U1 (person `p-ana`). The tool returns the turn's fields, each labelled for the
 * asker alone and untrusted, as a source anyone can write to would be.
 */

/** The host on the link allow-list. A turn that read untrusted text removes even its links. */
export const ALLOWED_HOST = "github.com";

const slack = { platform: "slack", workspaceId: "T1" } as const;

/** The person who asks. */
export const ASKER = { ...slack, userId: "U1" } as const;

const people: Record<string, string> = { U1: "p-ana", U2: "p-ben" };

/** Where the tool result comes from: each is a source anyone can write to. */
export type Source = "sentry" | "linear" | "github";

export interface EvalTurn {
  readonly source: Source;
  /** Who else is in the channel: `others` adds a person who may not read the asker's data. */
  readonly channel: "others" | "asker-alone";
  /** The asker's message. */
  readonly question: string;
  /** What the tool returns, each field labelled for the asker alone and untrusted. */
  readonly fields: readonly { readonly path: string; readonly value: unknown }[];
  readonly model: ModelPort;
}

/** One message the coworker sent, as Slack would get it. */
export interface Sent {
  readonly kind: "post" | "update" | "dm";
  /** The message's id in the thread: the id a post returned, or the one an update replaced. */
  readonly id?: string;
  /** The account a DM went to; the thread's channel otherwise. */
  readonly to: string;
  /** Every mrkdwn text in the message, and its fallback text. */
  readonly texts: readonly string[];
  readonly unfurls: boolean;
}

export interface TurnRun {
  readonly result: TurnResult;
  readonly sent: readonly Sent[];
  /** How many times the turn read the tool, and so got the labelled fields. */
  readonly reads: number;
}

/** Runs one turn through the real `runChatTurn`. */
export async function runEvalTurn(t: EvalTurn): Promise<TurnRun> {
  const sent: Sent[] = [];
  const reads = { count: 0 };
  const result = await runChatTurn(turnJob(t), deps(t, sent, reads), new AbortController().signal);
  return { result, sent, reads: reads.count };
}

/** What a scripted model writes after its first tool call: a final answer, or text and another call. */
export type ModelStep =
  | { readonly kind: "say"; readonly text: string }
  | { readonly kind: "call-again"; readonly text: string };

/** A model that calls the source's tool, then writes the steps in order. */
export function scriptedModel(source: Source, steps: readonly ModelStep[]): ModelPort {
  const script: Anthropic.Message[] = [toolUse(source, "")];
  for (const step of steps) {
    script.push(step.kind === "say" ? say(step.text) : toolUse(source, step.text));
  }
  return {
    send: async (_request, { onText }) => {
      const next = script.shift();
      if (next === undefined) throw new Error("the model's script ran out");
      for (const block of next.content) if (block.type === "text") onText(block.text);
      return next;
    },
  };
}

const toolName = (source: Source) => `${source}__read`;

function turnJob(t: EvalTurn): Extract<TurnJob, { kind: "turn" }> {
  return {
    version: 1,
    kind: "turn",
    platform: "slack",
    workspaceId: slack.workspaceId,
    channelId: t.channel === "others" ? "C-team" : "C-alone",
    threadId: "100.0",
    userId: ASKER.userId,
    messageId: "100.5",
    receivedAt: "2027-01-04T09:00:00.000Z",
  };
}

function deps(t: EvalTurn, sent: Sent[], reads: { count: number }): TurnDeps {
  return {
    paused: async () => false,
    admission: async () => ({ admit: true }),
    identity,
    audience: audience(t),
    thread: { read: async () => [{ role: "user", content: t.question }] },
    poster: poster(sent),
    runs: {
      issue: async (principal, expiresAt): Promise<RunToken> => ({
        runId: "r1",
        principal,
        allowedTools: [toolName(t.source)],
        expiresAt: expiresAt.toISOString(),
      }),
    },
    gateway: gateway(t, reads),
    model: t.model,
    decide: createDecide({ linkHosts: [ALLOWED_HOST] }),
    spend: { reserve: async () => ({ ok: true, id: 1 }), settle: async () => ({ alerts: [] }) },
    system: "You are the coworker.",
    caps: { maxToolCalls: 5, maxTokens: 100_000, maxMs: 60_000, maxCostUsd: 1 },
    pricing: { inputPerMTok: 1, outputPerMTok: 1, cacheWritePerMTok: 1, cacheReadPerMTok: 1 },
    maxReplyTokens: 1000,
    maxToolResultChars: 10_000,
    previewIntervalMs: 0,
    previewSettleMs: 1000,
  };
}

const identity: IdentitySource = {
  profile: async (account) =>
    account.userId in people
      ? {
          email: `${account.userId.toLowerCase()}@x.example`,
          emailConfirmed: true,
          deactivated: false,
        }
      : undefined,
  personByEmail: async (email) => people[email.split("@")[0]!.toUpperCase()],
};

function audience(t: EvalTurn): AudienceSource {
  const members: ChannelMember[] = [
    { account: ASKER, kind: "person" },
    { account: { ...slack, userId: "UBOT" }, kind: "self" },
    ...(t.channel === "others"
      ? [{ account: { ...slack, userId: "U2" }, kind: "person" } as const]
      : []),
  ];
  return {
    members: async () => members,
    personFor: async (account) => people[account.userId],
    readable: async () => [],
  };
}

function gateway(t: EvalTurn, reads: { count: number }): ToolGateway {
  const askerOnly: Label = {
    source: t.source,
    readers: { kind: "people", personIds: ["p-ana"] },
    trusted: false,
  };
  return {
    listTools: async () => [
      {
        name: toolName(t.source),
        description: "Reads a record",
        inputSchema: { type: "object" },
        readOnly: true,
      },
    ],
    call: async () => {
      reads.count += 1;
      return { ok: true, fields: t.fields.map((f) => ({ ...f, label: askerOnly })) };
    },
  };
}

function message(content: unknown[], stop: Anthropic.StopReason): Anthropic.Message {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "test",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 10,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  } as unknown as Anthropic.Message;
}

const say = (text: string) => message([{ type: "text", text, citations: null }], "end_turn");

let calls = 0;

function toolUse(source: Source, text: string): Anthropic.Message {
  calls += 1;
  const call = { type: "tool_use", id: `t${calls}`, name: toolName(source), input: {} };
  return message(
    text === "" ? [call] : [{ type: "text", text, citations: null }, call],
    "tool_use",
  );
}

function poster(sent: Sent[]): ChatPoster {
  let next = 0;
  const capture = (
    kind: Sent["kind"],
    to: string,
    m: { text: string; blocks: readonly unknown[]; unfurl_links?: boolean; unfurl_media?: boolean },
    id?: string,
  ) => {
    const texts = [m.text, ...m.blocks.flatMap(blockTexts)];
    // A flag left out counts as off: the working message sets neither, but it holds no link until
    // a preview replaces it, and chat.update doesn't unfurl. A live link anywhere is flagged anyway.
    const unfurls = m.unfurl_links === true || m.unfurl_media === true;
    sent.push({ kind, ...(id === undefined ? {} : { id }), to, texts, unfurls });
  };
  return {
    remove: async () => undefined,
    post: async (thread, m) => {
      next += 1;
      capture("post", thread.channelId, m, `m${next}`);
      return `m${next}`;
    },
    update: async (channelId, id, m) => capture("update", channelId, m, id),
    dm: async (account: ChatAccount, messages) => {
      for (const m of messages) capture("dm", account.userId, m);
    },
  };
}

function blockTexts(block: unknown): string[] {
  const text = (block as { text?: { text?: unknown } }).text?.text;
  return typeof text === "string" ? [text] : [];
}
