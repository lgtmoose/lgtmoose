import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";

import type { AudienceSource, ChannelMember } from "../audience/index.js";
import type { ChatAccount, Label, RunToken, ToolGateway, TurnJob } from "../contracts/index.js";
import type { IdentitySource } from "../identity/index.js";
import type { SlackReply } from "../links/index.js";
import type { ModelPort } from "../loop/index.js";
import { createDecide } from "../policy/index.js";
import { DM_NOTICE, type WorkingMessage } from "../reply/index.js";
import { runChatTurn, type ChatPoster, type TurnDeps } from "./index.js";

const job: Extract<TurnJob, { kind: "turn" }> = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "100.0",
  userId: "U1",
  messageId: "100.5",
  receivedAt: "2027-01-04T09:00:00.000Z",
};
const slack = { platform: "slack", workspaceId: "T1" } as const;

const workspaceLabel: Label = {
  source: "linear",
  readers: { kind: "workspace", workspace: slack },
  trusted: true,
};
const anaOnly: Label = {
  source: "partake",
  readers: { kind: "people", personIds: ["p-ana"] },
  trusted: true,
};

const people: Record<string, string> = { U1: "p-ana", U2: "p-ben" };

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

function audienceSource(fail: { now: boolean } = { now: false }): AudienceSource {
  const members: ChannelMember[] = [
    { account: { ...slack, userId: "U1" }, kind: "person" },
    { account: { ...slack, userId: "U2" }, kind: "person" },
    { account: { ...slack, userId: "UBOT" }, kind: "self" },
  ];
  return {
    members: async () => {
      if (fail.now) throw new Error("Slack is down");
      return members;
    },
    personFor: async (account) => people[account.userId],
    readable: async () => [],
  };
}

type Posted =
  | { kind: "post"; text: string; stop: boolean }
  | { kind: "update"; id: string; text: string; stop: boolean }
  | { kind: "dm"; to: string; texts: string[] };

function poster() {
  const log: Posted[] = [];
  let next = 0;
  const hasStop = (m: SlackReply | WorkingMessage) => m.blocks.some((b) => b.type === "actions");
  const p: ChatPoster = {
    post: async (_thread, message) => {
      log.push({ kind: "post", text: message.text, stop: hasStop(message) });
      next += 1;
      return `m${next}`;
    },
    update: async (_channel, id, message) => {
      log.push({ kind: "update", id, text: message.text, stop: hasStop(message) });
    },
    dm: async (account: ChatAccount, messages) => {
      log.push({ kind: "dm", to: account.userId, texts: messages.map((m) => m.text) });
    },
  };
  return { p, log };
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
const callTool = (name: string) =>
  message([{ type: "tool_use", id: "t1", name, input: {} }], "tool_use");

function model(script: Anthropic.Message[], onSend?: (signal: AbortSignal) => void): ModelPort {
  return {
    send: async (_request, { signal, onText }) => {
      onSend?.(signal);
      const next = script.shift();
      if (next === undefined) throw new Error("script ran out");
      for (const block of next.content) if (block.type === "text") onText(block.text);
      return next;
    },
  };
}

function gateway(label: Label): ToolGateway {
  return {
    listTools: async () => [
      {
        name: "partake__sales",
        description: "Sales",
        inputSchema: { type: "object" },
        readOnly: true,
      },
    ],
    call: async () => ({ ok: true, fields: [{ path: "/total", value: 12, label }] }),
  };
}

function deps(overrides: Partial<TurnDeps> = {}): TurnDeps {
  return {
    identity,
    audience: audienceSource(),
    thread: { read: async () => [{ role: "user", content: "How are sales?" }] },
    poster: poster().p,
    runs: {
      issue: async (principal, expiresAt): Promise<RunToken> => ({
        runId: "r1",
        principal,
        allowedTools: ["partake__sales"],
        expiresAt: expiresAt.toISOString(),
      }),
    },
    gateway: gateway(workspaceLabel),
    model: model([say("Fine.")]),
    decide: createDecide({ linkHosts: ["github.com"] }),
    system: "You are the coworker.",
    caps: { maxToolCalls: 5, maxTokens: 100_000, maxMs: 60_000, maxCostUsd: 1 },
    pricing: { inputPerMTok: 1, outputPerMTok: 1, cacheWritePerMTok: 1, cacheReadPerMTok: 1 },
    maxToolResultChars: 10_000,
    previewIntervalMs: 0,
    previewSettleMs: 1000,
    ...overrides,
  };
}

const live = () => new AbortController().signal;

describe("runChatTurn", () => {
  it("refuses an asker it can't map, reading nothing", async () => {
    const { p, log } = poster();
    let read = false;
    const result = await runChatTurn(
      { ...job, userId: "U9" },
      deps({ poster: p, thread: { read: async () => ((read = true), []) } }),
      live(),
    );

    expect(result).toEqual({ kind: "refused-asker", reason: "unknown-account" });
    expect(read).toBe(false);
    expect(log).toEqual([
      {
        kind: "post",
        text: "Sorry, I can't tell who you are, so I can't help with this one.",
        stop: false,
      },
    ]);
  });

  it("posts the working message, streams into it and replaces it with the answer", async () => {
    const { p, log } = poster();
    const result = await runChatTurn(
      job,
      deps({ poster: p, model: model([callTool("partake__sales"), say("Sales are fine.")]) }),
      live(),
    );

    expect(result).toEqual({ kind: "answered", status: { kind: "done" }, delivery: "thread" });
    expect(log).toEqual([
      { kind: "post", text: "_Working on it…_", stop: true },
      { kind: "update", id: "m1", text: "Sales are fine.", stop: true },
      { kind: "update", id: "m1", text: "Sales are fine.", stop: false },
    ]);
  });

  it("stops streaming and answers by DM once the turn read what the thread may not", async () => {
    const { p, log } = poster();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        gateway: gateway(anaOnly),
        model: model([
          message(
            [
              { type: "text", text: "Checking.", citations: null },
              { type: "tool_use", id: "t1", name: "partake__sales", input: {} },
            ],
            "tool_use",
          ),
          say("Your sales are 12."),
        ]),
      }),
      live(),
    );

    expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
    expect(log).toEqual([
      { kind: "post", text: "_Working on it…_", stop: true },
      { kind: "update", id: "m1", text: "Checking.", stop: true },
      { kind: "update", id: "m1", text: DM_NOTICE, stop: false },
      { kind: "dm", to: "U1", texts: ["Checking.\n\nYour sales are 12."] },
    ]);
  });

  it("doesn't answer in the thread when its audience can't be read after the turn", async () => {
    const { p, log } = poster();
    const fail = { now: false };
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        audience: audienceSource(fail),
        model: model([callTool("partake__sales"), say("Done.")], () => {
          fail.now = true;
        }),
        previewIntervalMs: 60_000,
      }),
      live(),
    );

    expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
    expect(log.at(-1)).toEqual({ kind: "dm", to: "U1", texts: ["Done."] });
  });

  it("says a stopped turn stopped, after the text it wrote", async () => {
    const { p, log } = poster();
    const controller = new AbortController();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        model: model(
          [
            message(
              [
                { type: "text", text: "Looking.", citations: null },
                { type: "tool_use", id: "t1", name: "partake__sales", input: {} },
              ],
              "tool_use",
            ),
          ],
          () => {},
        ),
        gateway: {
          ...gateway(workspaceLabel),
          call: async () => {
            controller.abort();
            return { ok: true, fields: [] };
          },
        },
      }),
      controller.signal,
    );

    expect(result).toMatchObject({ kind: "answered", status: { kind: "interrupted" } });
    expect(log.at(-1)).toEqual({
      kind: "update",
      id: "m1",
      text: "Looking.\n\n_Stopped._",
      stop: false,
    });
  });

  it("replaces the working message with a failure notice when the thread can't be read", async () => {
    const { p, log } = poster();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        thread: {
          read: async () => {
            throw new Error("gone");
          },
        },
      }),
      live(),
    );

    expect(result).toEqual({ kind: "failed", stage: "thread" });
    expect(log.at(-1)).toMatchObject({ kind: "update", id: "m1", stop: false });
    expect((log.at(-1) as { text: string }).text).toContain("Something went wrong");
  });

  it("posts a long answer as the working message's replacement and then more messages", async () => {
    const { p, log } = poster();
    const long = `${"a".repeat(2_500)}\n\n${"b".repeat(2_500)}`;
    await runChatTurn(job, deps({ poster: p, model: model([say(long)]) }), live());

    expect(log.slice(-2)).toEqual([
      { kind: "update", id: "m1", text: "a".repeat(2_500), stop: false },
      { kind: "post", text: "b".repeat(2_500), stop: false },
    ]);
  });

  it("replaces the working message with a failure notice when the run can't start", async () => {
    const { p, log } = poster();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        runs: {
          issue: async () => {
            throw new Error("store down");
          },
        },
      }),
      live(),
    );

    expect(result).toEqual({ kind: "failed", stage: "start" });
    expect(log.at(-1)).toMatchObject({ kind: "update", id: "m1", stop: false });
  });

  it("replaces the working message with a failure notice when the reply can't be planned", async () => {
    const { p, log } = poster();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        model: model([callTool("partake__sales"), say("Done.")]),
        decide: () => {
          throw new Error("unknown readers");
        },
      }),
      live(),
    );

    expect(result).toEqual({ kind: "failed", stage: "deliver" });
    expect(log.at(-1)).toMatchObject({ kind: "update", id: "m1", stop: false });
  });
});
