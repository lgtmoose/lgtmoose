import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";

import type { AudienceSource, ChannelMember } from "../audience/index.js";
import {
  createSlackUsers,
  rateLimitMs,
  SlackApiError,
  type SlackCall,
  failedBlockId,
} from "../chat/slack/index.js";
import type { ChatAccount, Label, RunToken, ToolGateway, TurnJob } from "../contracts/index.js";
import { turnIdFor } from "../gateway/index.js";
import type { IdentitySource } from "../identity/index.js";
import type { SlackReply } from "../links/index.js";
import { HELD_NOTICE, type ModelPort } from "../loop/index.js";
import { createDecide } from "../policy/index.js";
import {
  WORKING_TEXT,
  DM_NOTICE,
  PARTIAL_DM_NOTICE,
  UNREAD_DM_NOTICE,
  type WorkingMessage,
} from "../reply/index.js";
import {
  unpostedNotice,
  AUDIENCE_MS,
  GAVE_UP_NOTICE,
  REST_LOST_NOTICE,
  LeaseGivenUp,
  MessageGoneError,
  QuestionGoneError,
  RoutineGoneError,
  OVER_BUDGET_NOTICE,
  PAUSED_NOTICE,
  runChatTurn,
  stopsRoutine,
  UpdateLimitedError,
  type ChatPoster,
  type SpendGate,
  type TurnDeps,
  withConnectNote,
} from "./index.js";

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
  | { kind: "remove"; id: string }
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
    remove: async (_channel, id) => {
      log.push({ kind: "remove", id });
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

/** A spend gate that records what it was asked, allowing every turn unless told otherwise. */
function spendGate(answer: Partial<SpendGate> = {}) {
  const reserved: { place: unknown; usd: number }[] = [];
  const settled: { id: number; usd: number }[] = [];
  const gate: SpendGate = {
    reserve: async (place, usd) => {
      reserved.push({ place, usd });
      return answer.reserve ? answer.reserve(place, usd) : { ok: true, id: 7 };
    },
    settle: async (id, usd) => {
      settled.push({ id, usd });
      return answer.settle ? answer.settle(id, usd) : { alerts: [] };
    },
  };
  return { gate, reserved, settled };
}

function deps(overrides: Partial<TurnDeps> = {}): TurnDeps {
  return {
    paused: async () => false,
    admission: async () => ({ admit: true }),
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
    spend: spendGate().gate,
    system: "You are the coworker.",
    caps: { maxToolCalls: 5, maxTokens: 100_000, maxMs: 60_000, maxCostUsd: 1 },
    pricing: { inputPerMTok: 1, outputPerMTok: 1, cacheWritePerMTok: 1, cacheReadPerMTok: 1 },
    maxReplyTokens: 1000,
    maxToolResultChars: 10_000,
    previewIntervalMs: 0,
    previewSettleMs: 1000,
    ...overrides,
  };
}

const live = () => new AbortController().signal;

describe("runChatTurn", () => {
  describe("logs why it failed, without the error's message (NIC-2226)", () => {
    const boom = async () => {
      throw new SlackApiError("conversations.replies", "missing_scope");
    };
    const detail = {
      error: "SlackApiError",
      method: "conversations.replies",
      code: "missing_scope",
    };
    afterEach(() => vi.restoreAllMocks());

    it.each<[string, Partial<TurnDeps>]>([
      ["pause", { paused: boom }],
      ["admission", { admission: boom }],
      ["budget", { spend: spendGate({ reserve: boom }).gate }],
      ["thread", { thread: { read: boom } }],
      ["start", { runs: { issue: boom } }],
      ["deliver", { poster: { ...poster().p, update: boom } }],
    ])("at the %s stage", async (stage, overrides) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const result = await runChatTurn(job, deps(overrides), live());
      expect(result).toEqual({ kind: "failed", stage });
      expect(logged.mock.calls).toEqual([["coworker: a turn failed", { stage, ...detail }]]);
    });

    it("at the run stage, by the error's class", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const broken: ModelPort = { send: async () => undefined as unknown as Anthropic.Message };
      await runChatTurn(job, deps({ model: broken }), live());
      const line = ["coworker: a turn failed", { stage: "run", error: "TypeError" }];
      expect(logged.mock.calls).toEqual([line]);
    });

    it("when the model stops for a reason the loop doesn't handle", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const full = message([], "model_context_window_exceeded");
      const result = await runChatTurn(job, deps({ model: model([full]) }), live());
      expect(result).toMatchObject({ kind: "answered", status: { kind: "failed" } });
      const reason = "The model stopped: model_context_window_exceeded.";
      expect(logged.mock.calls).toEqual([["coworker: a turn failed", { stage: "run", reason }]]);
    });

    it("when it can't read who sees the thread, and still answers", async () => {
      const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const audience = { ...audienceSource(), members: boom };
      const result = await runChatTurn(job, deps({ audience }), live());
      expect(result).toMatchObject({ kind: "answered" });
      const line = ["coworker: couldn't read who can see a thread", detail];
      expect(logged.mock.calls).toEqual([line, line]);
    });
  });

  it("says it is paused and looks up, reads and spends nothing while the kill switch is on (NIC-1661)", async () => {
    const { p, log } = poster();
    const { gate, reserved } = spendGate();
    let looked = false;
    let read = false;
    const result = await runChatTurn(
      job,
      deps({
        paused: async () => true,
        poster: p,
        spend: gate,
        identity: {
          ...identity,
          profile: async (account) => ((looked = true), identity.profile(account)),
        },
        thread: { read: async () => ((read = true), []) },
      }),
      live(),
    );
    expect(result).toEqual({ kind: "paused" });
    expect(log).toEqual([{ kind: "post", text: PAUSED_NOTICE, stop: false }]);
    expect({ looked, read, reserved }).toEqual({ looked: false, read: false, reserved: [] });
  });

  it("posts a failure notice and runs nothing when the kill switch can't be read", async () => {
    const { p, log } = poster();
    const { gate, reserved } = spendGate();
    const result = await runChatTurn(
      job,
      deps({
        paused: async () => {
          throw new Error("database down");
        },
        poster: p,
        spend: gate,
      }),
      live(),
    );
    expect(result).toEqual({ kind: "failed", stage: "pause" });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ kind: "post", stop: false });
    expect(log[0]).not.toMatchObject({ text: PAUSED_NOTICE });
    expect(reserved).toEqual([]);
  });

  describe("text attached to the turn, such as a webhook request's body (NIC-1980)", () => {
    const attached: TurnDeps["attached"] = async () => ({
      path: "/webhook/body",
      value: "deploy 42 failed",
      label: { ...workspaceLabel, source: "webhook", trusted: false },
    });
    const answer = "Look at <https://github.com/acme/logs?d=secret|the log>.";

    it("reaches the model, and the reply keeps no live link", async () => {
      const seen: string[] = [];
      const run = async (extra: Partial<TurnDeps>) => {
        const { p, log } = poster();
        const inner = model([say(answer)]);
        const send: ModelPort["send"] = (request, options) => {
          seen.push(JSON.stringify(request.messages));
          return inner.send(request, options);
        };
        await runChatTurn(job, deps({ poster: p, model: { send }, ...extra }), live());
        return log.at(-1);
      };
      expect(await run({})).toMatchObject({
        text: expect.stringContaining("<https://github.com/acme/logs"),
      });
      expect(await run({ attached })).toMatchObject({
        kind: "update",
        text: expect.stringContaining("(link to `github.com` removed)"),
      });
      expect(seen[0]).not.toContain("deploy 42 failed");
      expect(seen[1]).toContain("deploy 42 failed");
    });

    it("sends the answer to the asker by DM when a guest is in the channel", async () => {
      const { p, log } = poster();
      const dm = vi.spyOn(p, "dm");
      const source = audienceSource();
      const members = async () => [
        ...(await source.members({ platform: "slack", workspaceId: "T1" }, "C1")),
        { account: { ...slack, userId: "U9" }, kind: "guest" as const },
      ];
      const result = await runChatTurn(
        job,
        deps({ poster: p, attached, audience: { ...source, members } }),
        live(),
      );
      expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
      expect(log.at(-1)).toMatchObject({ kind: "dm" });
      // The turn it answers, for a question asked under it (NIC-2633).
      const turn = turnIdFor("slack", job.workspaceId, job.channelId, job.messageId);
      expect(JSON.stringify(dm.mock.calls)).toContain(`"block_id":"coworker_answer:${turn}"`);
    });

    it("says only in the answer that it ended with no more text (NIC-2653)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { p, log } = poster();
      const looks = callTool("partake__sales");
      const text = { type: "text", text: "I'll look.", citations: null } as Anthropic.TextBlock;
      const script = [
        { ...looks, content: [text, ...looks.content] },
        { ...say(""), content: [] },
      ];
      await runChatTurn(
        job,
        deps({ poster: p, gateway: gateway(anaOnly), model: model(script) }),
        live(),
      );
      vi.restoreAllMocks();
      const [dm, thread] = ["dm", "update"].map((kind) =>
        JSON.stringify(log.findLast((entry) => entry.kind === kind)),
      );
      expect(dm).toContain("That's all I wrote");
      expect(thread).toContain(DM_NOTICE);
      expect(thread).not.toContain("That's all I wrote");
    });

    it("fails the turn when it can't be read, before asking the model", async () => {
      const result = await runChatTurn(
        job,
        deps({
          model: model([]),
          attached: async () => {
            throw new Error("connection terminated");
          },
        }),
        live(),
      );
      expect(result).toEqual({ kind: "failed", stage: "thread" });
    });
  });

  it("refuses a question admission turns away, before looking anyone up (NIC-1477)", async () => {
    const { p, log } = poster();
    const { gate, reserved } = spendGate();
    let looked = false;
    let read = false;
    const result = await runChatTurn(
      job,
      deps({
        admission: async () => ({
          admit: false,
          reason: "shared-channel",
          reply: "Sorry, I don't answer in channels shared with other workspaces.",
        }),
        identity: {
          profile: async () => ((looked = true), undefined),
          personByEmail: async () => undefined,
        },
        thread: { read: async () => ((read = true), []) },
        poster: p,
        spend: gate,
      }),
      live(),
    );
    expect(result).toEqual({ kind: "refused-admission", reason: "shared-channel" });
    expect(looked).toBe(false);
    expect(read).toBe(false);
    expect(reserved).toEqual([]);
    expect(log).toEqual([
      {
        kind: "post",
        text: "Sorry, I don't answer in channels shared with other workspaces.",
        stop: false,
      },
    ]);
  });

  describe("waits out the chat app's rate limit (NIC-2438)", () => {
    beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => undefined));
    afterEach(() => vi.restoreAllMocks());

    /** Slack's `users.info`, `limit` times a minute, on a clock that only `sleep` moves. */
    function limited(limit: number) {
      const clock = { ms: 0 };
      let calls: number[] = [];
      const call = (async (method: string, { user }: { user: string }) => {
        calls = calls.filter((at) => clock.ms - at < 60_000);
        if (calls.length >= limit) {
          throw new SlackApiError(method, "ratelimited", (calls[0]! + 60_000 - clock.ms) / 1000);
        }
        calls.push(clock.ms);
        return { ok: true, user: { id: user, team_id: "T1", profile: {} } };
      }) as unknown as SlackCall;
      const now = () => clock.ms;
      const sleep = async (ms: number) => void (clock.ms += ms);
      return { clock, call, timing: { now, sleep, rateLimitMs } };
    }
    const caps = { maxToolCalls: 5, maxTokens: 100_000, maxMs: 120_000, maxCostUsd: 1 };

    it("answers every question of a busy minute, reading each member once", async () => {
      const { clock, call, timing } = limited(20);
      const users = createSlackUsers(call, { maxAgeMs: 60_000, now: () => clock.ms });
      const kinds: string[] = [];
      for (let question = 0; question < 8; question += 1) {
        const result = await runChatTurn(
          job,
          deps({
            ...timing,
            caps,
            // Each asker is new, and the channel's other 10 members are the same.
            admission: async () => {
              for (const id of [`UNEW${question}A`, `UNEW${question}B`]) await users.get(id);
              for (let member = 0; member < 10; member += 1) await users.get(`UMEMBER${member}`);
              return { admit: true };
            },
          }),
          live(),
        );
        kinds.push(result.kind);
        clock.ms += 5000;
      }
      expect(kinds).toEqual(Array.from({ length: 8 }, () => "answered"));
      expect(clock.ms).toBeGreaterThan(40_000); // It did have to wait.
    });

    it("reads the thread again after the limit", async () => {
      const { timing } = limited(0);
      const { p, log } = poster();
      let reads = 0;
      const read = async () => {
        reads += 1;
        if (reads === 1) throw new SlackApiError("conversations.replies", "ratelimited", 20);
        return [{ role: "user" as const, content: "How are sales?" }];
      };
      const result = await runChatTurn(
        job,
        deps({ ...timing, caps, poster: p, thread: { read } }),
        live(),
      );
      expect(result.kind).toBe("answered");
      expect(log.at(-1)).toMatchObject({ kind: "update", text: "Fine." });
    });

    it("waits to look for an earlier try's message, then checks the pause again (NIC-2598)", async () => {
      for (const paused of [false, true]) {
        const { clock, timing } = limited(0);
        const { p, log } = poster();
        const leftover = async () => {
          if (clock.ms === 0) throw new SlackApiError("conversations.replies", "ratelimited", 20);
          return ["left"];
        };
        const result = await runChatTurn(
          job,
          deps({
            ...timing,
            caps,
            poster: p,
            leftover,
            retry: true,
            paused: async () => paused && clock.ms > 0,
          }),
          live(),
        );
        expect(clock.ms).toBe(20_000);
        expect(log[1]).toEqual({ kind: "remove", id: "left" });
        expect(result.kind).toBe(paused ? "paused" : "answered");
      }
    });

    it("doesn't take the look's wait from the thread read, and bounds it (NIC-2598)", async () => {
      for (const [lookWait, looks] of [
        [30, 2],
        [31, 2],
      ] as const) {
        const { clock, timing } = limited(0);
        const { p, log } = poster();
        const limit = (seconds: number) =>
          new SlackApiError("conversations.replies", "ratelimited", seconds);
        let looked = 0;
        const leftover = async () => {
          looked += 1;
          clock.ms += 200; // Slack takes a moment to answer.
          if (looked === 1 || lookWait === 31) throw limit(lookWait);
          return [];
        };
        let reads = 0;
        const read = async () => {
          reads += 1;
          if (reads === 1) throw limit(59);
          return [{ role: "user" as const, content: "How are sales?" }];
        };
        const retried = { leftover, retry: true, thread: { read }, poster: p, caps };
        const turn = runChatTurn(job, deps({ ...timing, ...retried }), live());
        if (lookWait === 30) {
          expect((await turn).kind).toBe("answered");
          expect(clock.ms).toBe(89_400);
        } else {
          await expect(turn).rejects.toThrow("ratelimited");
          expect(log).toEqual([]);
        }
        expect(looked).toBe(looks);
      }
    });

    it("shares the look's wait between the looks before and after a failed post (NIC-2598)", async () => {
      const { clock, timing } = limited(0);
      const { p, log } = poster();
      let looked = 0;
      const leftover = async () => {
        looked += 1;
        if (looked !== 2) throw new SlackApiError("conversations.replies", "ratelimited", 20);
        return [];
      };
      const post = async () => Promise.reject(new SlackApiError("chat.postMessage", "http_503"));
      const retried = { leftover, retry: true, poster: { ...p, post }, caps };
      await expect(runChatTurn(job, deps({ ...timing, ...retried }), live())).rejects.toThrow(
        "ratelimited",
      );
      // One wait of 20 seconds, and a second each before the second post and the last look.
      expect(clock.ms).toBe(22_000);
      expect(log).toEqual([]);
    });

    it("looks once more after an outage before it posts a notice too (NIC-2598)", async () => {
      const { clock, timing } = limited(0);
      const { p, log } = poster();
      const leftover = async () => {
        if (clock.ms === 0) throw new SlackApiError("conversations.replies", "http_503");
        return ["left"];
      };
      const paused = async () => true;
      const retried = { leftover, retry: true, poster: p, paused };
      await runChatTurn(job, deps({ ...timing, ...retried }), live());
      expect(clock.ms).toBe(1000);
      expect(log).toEqual([
        { kind: "post", text: PAUSED_NOTICE, stop: false },
        { kind: "remove", id: "left" },
      ]);
    });

    it("reads the asker again after the limit, and still posts its working message twice", async () => {
      const { timing } = limited(0);
      const { p, log } = poster();
      let looks = 0;
      let posts = 0;
      const result = await runChatTurn(
        job,
        deps({
          ...timing,
          caps,
          identity: {
            ...identity,
            profile: async (account) => {
              looks += 1;
              if (looks === 1) throw new SlackApiError("users.info", "ratelimited", 40);
              return identity.profile(account);
            },
          },
          poster: {
            ...p,
            post: async (thread, message) => {
              posts += 1;
              if (posts === 1) throw new SlackApiError("chat.postMessage", "http_503");
              return p.post(thread, message);
            },
          },
        }),
        live(),
      );
      expect(result.kind).toBe("answered");
      expect(posts).toBe(2);
      expect(log.at(-1)).toMatchObject({ kind: "update", text: "Fine." });
    });

    it("spends nothing when an admin pauses the coworker during the wait", async () => {
      const { clock, timing } = limited(0);
      const { gate, reserved } = spendGate();
      const paused = async () => clock.ms > 0;
      const admission = async () => {
        if (clock.ms === 0) throw new SlackApiError("users.info", "ratelimited", 50);
        return { admit: true as const };
      };
      const turn = deps({ ...timing, caps, paused, admission, spend: gate });
      expect(await runChatTurn(job, turn, live())).toEqual({ kind: "paused" });
      expect(reserved).toEqual([]);
    });

    it("calls no model when an admin pauses the coworker during the thread read's wait", async () => {
      const { clock, timing } = limited(0);
      const { p, log } = poster();
      const read = async () => {
        if (clock.ms === 0) throw new SlackApiError("conversations.replies", "ratelimited", 50);
        return [{ role: "user" as const, content: "Hi" }];
      };
      const paused = async () => clock.ms > 0;
      const model: TurnDeps["model"] = {
        send: async () => {
          throw new Error("called while paused");
        },
      };
      const turn = deps({ ...timing, caps, paused, thread: { read }, model, poster: p });
      expect(await runChatTurn(job, turn, live())).toEqual({ kind: "paused" });
      expect(log.at(-1)).toMatchObject({ kind: "update", text: PAUSED_NOTICE });
    });

    it("says it failed when the wait would take over half of the turn's time", async () => {
      const { clock, timing } = limited(0);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const admission = async () => {
        throw new SlackApiError("users.info", "ratelimited", 61);
      };
      expect(await runChatTurn(job, deps({ ...timing, caps, admission }), live())).toEqual({
        kind: "failed",
        stage: "admission",
      });
      expect(clock.ms).toBe(0);
    });

    it("posts nothing when it is stopped while admission waits", async () => {
      const { p, log } = poster();
      const stop = new AbortController();
      const error = new SlackApiError("users.info", "ratelimited", 30);
      const turn = runChatTurn(
        job,
        deps({
          rateLimitMs,
          caps,
          poster: p,
          admission: async () => Promise.reject(error),
          // Never ends: only the stop can end the wait.
          sleep: () => (setTimeout(() => stop.abort()), new Promise(() => undefined)),
        }),
        stop.signal,
      );
      await expect(turn).rejects.toBe(error);
      expect(log).toEqual([]);
    });

    it.each([
      ["stopped", new Error("stopped"), "answered"],
      ["given up", new LeaseGivenUp("gone"), "gave-up"],
    ])("doesn't say it failed when it is %s while the thread waits", async (_how, reason, kind) => {
      const { p, log } = poster();
      const stop = new AbortController();
      const result = await runChatTurn(
        job,
        deps({
          rateLimitMs,
          caps,
          poster: p,
          thread: {
            read: async () => {
              throw new SlackApiError("conversations.replies", "ratelimited", 30);
            },
          },
          sleep: () => (setTimeout(() => stop.abort(reason)), new Promise(() => undefined)),
        }),
        stop.signal,
      );
      expect(result.kind).toBe(kind);
      expect(JSON.stringify(log)).not.toContain("Something went wrong");
    });
  });

  it("fails closed when admission can't be read", async () => {
    const { p, log } = poster();
    let looked = false;
    const result = await runChatTurn(
      job,
      deps({
        admission: async () => {
          throw new Error("conversations.info failed: missing_scope");
        },
        identity: {
          profile: async () => ((looked = true), undefined),
          personByEmail: async () => undefined,
        },
        poster: p,
      }),
      live(),
    );
    expect(result).toEqual({ kind: "failed", stage: "admission" });
    expect(looked).toBe(false);
    expect(log).toEqual([
      {
        kind: "post",
        text: "_Something went wrong, so I stopped. Try again in a moment._",
        stop: false,
      },
    ]);
  });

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

  it("issues the run with the thread the turn was asked in (NIC-1896)", async () => {
    const places: unknown[] = [];
    const base = deps();
    await runChatTurn(
      job,
      deps({
        runs: {
          issue: async (principal, expiresAt, place, turnId) => {
            places.push(place);
            return base.runs.issue(principal, expiresAt, place, turnId);
          },
        },
      }),
      live(),
    );
    expect(places).toEqual([{ channelId: "C1", threadId: "100.0" }]);
  });

  it("gives a turn that runs again the same turn id, and another message its own (NIC-2070)", async () => {
    const ids: string[] = [];
    const base = deps();
    const runs: TurnDeps["runs"] = {
      issue: async (principal, expiresAt, place, turnId) => {
        ids.push(turnId);
        return base.runs.issue(principal, expiresAt, place, turnId);
      },
    };
    await runChatTurn(job, deps({ runs }), live());
    await runChatTurn({ ...job, receivedAt: "2026-12-11T12:20:00.000Z" }, deps({ runs }), live());
    await runChatTurn({ ...job, messageId: "101.0" }, deps({ runs }), live());
    await runChatTurn({ ...job, channelId: "C2" }, deps({ runs }), live());
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it.each(["guest", "other-workspace", "shared-channel", "not-mapped", "channel-off"])(
    "says that a routine stopped when its run's refusal stops it: %s (NIC-2710)",
    async (reason) => {
      const refusal = { admit: false, reason, reply: "Sorry." } as never;
      const base = deps();
      const refused: Partial<TurnDeps> =
        reason === "not-mapped"
          ? { identity: { ...base.identity, personByEmail: async () => undefined } }
          : { admission: async () => refusal };
      const textOf = async (asked: Parameters<typeof runChatTurn>[0]) => {
        const { p, log } = poster();
        const result = await runChatTurn(asked, deps({ ...refused, poster: p }), live());
        return { text: JSON.stringify(log), stops: stopsRoutine(result) };
      };
      const run = await textOf({ ...job, kind: "routine", routineId: "7" });
      expect(run.stops).toBe(reason !== "channel-off");
      expect(run.text.includes("This routine has stopped")).toBe(run.stops);
      expect((await textOf(job)).text).not.toContain("This routine has stopped");
    },
  );

  it("runs a routine's run as its creator, in its header's thread, from its prompt (NIC-1959)", async () => {
    const routineJob = {
      ...job,
      kind: "routine",
      routineId: "7",
      threadId: "200.0",
      messageId: "200.0",
    } as const;
    const { p, log } = poster();
    const read: unknown[] = [];
    const reserved: unknown[] = [];
    const sent: unknown[] = [];
    const base = deps();
    const result = await runChatTurn(
      routineJob,
      deps({
        poster: p,
        thread: {
          read: async (asked) => {
            read.push(asked);
            return [{ role: "user", content: "<@U1>: What changed overnight?" }];
          },
        },
        spend: spendGate({
          reserve: async (place, usd) => {
            reserved.push(place);
            return base.spend.reserve(place, usd);
          },
        }).gate,
        runs: {
          issue: async (principal, expiresAt, place, turnId) => {
            sent.push({ person: principal.personId, place });
            return base.runs.issue(principal, expiresAt, place, turnId);
          },
        },
      }),
      live(),
    );
    expect(result).toEqual({ kind: "answered", status: { kind: "done" }, delivery: "thread" });
    expect(read).toEqual([routineJob]);
    expect(reserved).toEqual([{ workspaceId: "T1", channelId: "C1", userId: "U1", routineId: 7 }]);
    expect(sent).toEqual([{ person: "p-ana", place: { channelId: "C1", threadId: "200.0" } }]);
    expect(log[0]).toEqual({ kind: "post", text: "_Working on it…_", stop: true });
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

  it("says in the thread that it stopped, not that it answered, when only part goes by DM (NIC-2637)", async () => {
    const { p, log } = poster();
    const reads = gateway(anaOnly);
    const tools: ToolGateway = {
      listTools: (run) => reads.listTools(run),
      call: async (run, call) =>
        call.name === "partake__save"
          ? { ok: false, error: { code: "held-for-approval", message: "Held.", actionId: "a1" } }
          : reads.call(run, call),
    };
    // The next model call fails.
    const once = model([
      message(
        [
          { type: "text", text: "Checking.", citations: null },
          { type: "tool_use", id: "t1", name: "partake__sales", input: {} },
          { type: "tool_use", id: "t2", name: "partake__save", input: {} },
        ],
        "tool_use",
      ),
    ]);
    await runChatTurn(job, deps({ poster: p, gateway: tools, model: once }), live());

    const why = `_Something went wrong, so I stopped. Try again in a moment._\n\n${HELD_NOTICE}`;
    expect(log.slice(-2)).toEqual([
      { kind: "update", id: "m1", text: `${why}\n\n${PARTIAL_DM_NOTICE}`, stop: false },
      { kind: "dm", to: "U1", texts: [`Checking.\n\n${why}`] },
    ]);
    expect(PARTIAL_DM_NOTICE).toContain("reply in its thread there");
    // Guests may read the thread.
    expect(HELD_NOTICE).not.toMatch(/change|approv/);
  });

  it("answers by DM in a public channel the asker is alone in, once it read their data (NIC-1710)", async () => {
    const alone = (publicChannel: boolean): AudienceSource => ({
      members: async () => [
        ...(publicChannel ? [{ account: { ...slack, userId: "" }, kind: "anyone" as const }] : []),
        { account: { ...slack, userId: "U1" }, kind: "person" },
        { account: { ...slack, userId: "UBOT" }, kind: "self" },
      ],
      personFor: async (account) => people[account.userId],
      readable: async () => [],
    });
    const run = async (publicChannel: boolean) => {
      const { p } = poster();
      return runChatTurn(
        job,
        deps({
          poster: p,
          audience: alone(publicChannel),
          gateway: gateway(anaOnly),
          model: model([callTool("partake__sales"), say("Your sales are 12.")]),
        }),
        live(),
      );
    };

    await expect(run(true)).resolves.toMatchObject({ kind: "answered", delivery: "dm" });
    // Alone in a private channel, her own data may go in the thread.
    await expect(run(false)).resolves.toMatchObject({ kind: "answered", delivery: "thread" });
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

  it.each([
    { when: "the answer", breaks: false },
    { when: "the notice of a turn that broke", breaks: true },
  ])("waits for a slow preview before it posts $when (NIC-2552)", async ({ breaks }) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { p, log } = poster();
    const update: ChatPoster["update"] = async (channel, id, slackMessage) => {
      // Only a preview has the Stop button.
      if (slackMessage.blocks.some((b) => b.type === "actions")) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      await p.update(channel, id, slackMessage);
    };
    const writes: ModelPort = {
      send: async (_request, { onText }) => {
        onText("Sales were 12.");
        return breaks ? (undefined as unknown as Anthropic.Message) : say("Sales were 12.");
      },
    };
    await runChatTurn(job, deps({ poster: { ...p, update }, model: writes }), live());
    vi.restoreAllMocks();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const updates = log.filter(({ kind }) => kind === "update");
    expect(updates.map((u) => "stop" in u && u.stop)).toEqual([true, false]);
  });

  it("runs the model when the first read of who can see the thread never ends (NIC-2451)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { p, log } = poster();
      const source = audienceSource();
      let reads = 0;
      const members: AudienceSource["members"] = async (...args) => {
        reads += 1;
        return reads === 1 ? new Promise(() => undefined) : source.members(...args);
      };
      const audience = { ...source, members };
      const running = runChatTurn(job, deps({ poster: p, audience }), live());
      await vi.advanceTimersByTimeAsync(AUDIENCE_MS + 1000);
      expect(await running).toMatchObject({ kind: "answered", delivery: "thread" });
      expect(log.at(-1)).toMatchObject({ kind: "update", text: "Fine." });
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers by DM when reading who can see the thread takes over 25 seconds (NIC-2440)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { p, log } = poster();
      const source = audienceSource();
      let reads = 0;
      const members: AudienceSource["members"] = async (...args) => {
        reads += 1;
        return reads === 1 ? source.members(...args) : new Promise(() => undefined);
      };
      const running = runChatTurn(
        job,
        deps({
          poster: p,
          audience: { ...source, members },
          model: model([callTool("partake__sales"), say("Done.")]),
        }),
        live(),
      );
      await vi.advanceTimersByTimeAsync(AUDIENCE_MS + 1000);
      expect(await running).toMatchObject({ kind: "answered", delivery: "dm" });
      expect(log.slice(-2)).toEqual([
        { kind: "update", id: "m1", text: UNREAD_DM_NOTICE, stop: false },
        { kind: "dm", to: "U1", texts: ["Done."] },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a slow start toward the time cap, and the run token lasts as long (NIC-2065)", async () => {
    let clock = 0;
    const slow = gateway(workspaceLabel);
    let expiresAt = 0;
    const { gate, settled } = spendGate();
    const turnWith = (listMs: number) =>
      runChatTurn(
        job,
        deps({
          now: () => clock,
          spend: gate,
          gateway: {
            ...slow,
            listTools: async (token) => {
              clock += listMs;
              return slow.listTools(token);
            },
          },
          runs: {
            issue: async (principal, at): Promise<RunToken> => {
              expiresAt = at.getTime();
              return {
                runId: "r1",
                principal,
                allowedTools: ["partake__sales"],
                expiresAt: at.toISOString(),
              };
            },
          },
          // The first answer takes 35 seconds, then the model asks for a tool.
          model: model([callTool("partake__sales"), say("Late.")], () => {
            clock += 35_000;
          }),
        }),
        live(),
      );

    // 30 seconds listing and 35 for the model pass the cap of 60, so nothing more is asked.
    const result = await turnWith(30_000);
    expect(result).toMatchObject({ kind: "answered", status: { kind: "capped", cap: "time" } });
    expect(clock).toBe(65_000);
    expect(expiresAt).toBe(60_000);

    // A start that uses all of the time asks the model nothing, so it costs nothing.
    clock = 0;
    expect(await turnWith(60_000)).toMatchObject({ status: { kind: "capped", cap: "time" } });
    expect(clock).toBe(60_000);
    expect(settled.at(-1)).toEqual({ id: 7, usd: 0 });
  });

  it("asks the model beside its first read of the audience, and reads it again after (NIC-2714)", async () => {
    const source = audienceSource();
    const turnWith = async (over: Partial<TurnDeps>, onSend = () => {}, interrupt = live()) => {
      const log: string[] = [];
      const members: AudienceSource["members"] = async (...args) => {
        log.push("start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        log.push("end");
        return source.members(...args);
      };
      const answers = model([say("Done.")], () => {
        log.push("asked");
        onSend();
      });
      const turn = deps({ audience: { ...source, members }, model: answers, ...over });
      const { kind } = await runChatTurn(job, turn, interrupt);
      return [...log, kind];
    };
    expect(await turnWith({})).toEqual(["start", "asked", "end", "start", "end", "answered"]);
    // A routine's run with a webhook's body reads it first.
    const attached = async () => ({ path: "body", value: "{}", label: workspaceLabel });
    const first = await turnWith({ attached });
    expect(first).toEqual(["start", "end", "asked", "start", "end", "answered"]);
    // A turn that ends early waits for it, so the worker doesn't end in the middle of it.
    const issue = async () => Promise.reject(new Error("no database"));
    expect(await turnWith({ runs: { issue } })).toEqual(["start", "end", "failed"]);
    // A turn whose lease is lost in that wait posts no answer.
    const lease = new AbortController();
    const lose = () => void setTimeout(() => lease.abort(new LeaseGivenUp()), 5);
    const lost = await turnWith({}, lose, lease.signal);
    expect(lost).toEqual(["start", "asked", "end", "gave-up"]);
  });

  it("answers by DM, with no preview, when its audience can't be read at all (NIC-2062)", async () => {
    const { p, log } = poster();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        audience: audienceSource({ now: true }),
        model: model([callTool("partake__sales"), say("Done.")]),
        previewIntervalMs: 0,
      }),
      live(),
    );

    expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
    expect(log.at(-1)).toEqual({ kind: "dm", to: "U1", texts: ["Done."] });
    const inThread = log.flatMap((entry) => ("text" in entry ? [entry.text] : []));
    expect(inThread.join(" ")).not.toContain("Done.");
  });

  it.each([
    ["end_turn", { kind: "done" }, REST_LOST_NOTICE],
    [
      "max_tokens",
      { kind: "capped", cap: "reply-length" },
      `${REST_LOST_NOTICE}\n\n_I stopped: the reply grew longer than one turn allows._`,
    ],
  ] as const)(
    "keeps the parts of a long answer Slack took, and says some may be missing: %s (NIC-2146)",
    async (stop, status, notice) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      onTestFinished(() => logged.mockRestore());
      const { p, log } = poster();
      let posts = 0;
      const flaky: ChatPoster = {
        ...p,
        post: async (thread, posted) => {
          posts += 1;
          // The working message goes through, the second part doesn't, and the notice does.
          if (posts === 2) throw new Error("http_503");
          return p.post(thread, posted);
        },
      };
      const text = ["a", "b", "c"].map((letter) => letter.repeat(2000)).join("\n\n");
      const answer = message([{ type: "text", text, citations: null }], stop);
      const result = await runChatTurn(
        job,
        deps({ poster: flaky, model: model([answer]) }),
        live(),
      );

      // An outcome was posted, so the worker still sends a new person the privacy notice.
      expect(result).toEqual({ kind: "answered", status, delivery: "thread" });
      expect(log.slice(-2)).toEqual([
        { kind: "update", id: "m1", text: "a".repeat(2000), stop: false },
        { kind: "post", text: notice, stop: false },
      ]);
      // The turn counts as answered, so only this line says that a part was lost (NIC-2591).
      expect(logged.mock.calls).toEqual([
        ["coworker: a turn failed", expect.objectContaining({ stage: "deliver" })],
      ]);
    },
  );

  it.each([
    ["has no room to say so", 2990, false],
    ["can't be updated to say so", 2000, true],
  ])("tells the worker when a cut-off answer %s (NIC-2626)", async (_, length, refused) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const { p } = poster();
    let posts = 0;
    let last: unknown;
    const flaky: ChatPoster = {
      ...p,
      post: async (thread, posted) => {
        posts += 1;
        last = posted;
        if (posts > 1) throw new Error("http_503");
        return p.post(thread, posted);
      },
      update: async (...args) => {
        last = args[2];
        if (refused && posts > 1) throw new Error("http_503");
        return p.update(...args);
      },
    };
    const text = ["a", "b"].map((letter) => letter.repeat(length)).join("\n\n");
    const result = await runChatTurn(
      job,
      deps({ poster: flaky, model: model([say(text)]) }),
      live(),
    );
    expect(result).toEqual({
      kind: "answered",
      status: { kind: "done" },
      delivery: "thread",
      restUntold: true,
    });
    // Slack may have taken it though the request failed, so the later look has to know it.
    expect(last).toMatchObject({ blocks: [{ block_id: failedBlockId(job, true) }] });
  });

  it.each([
    ["after its first part, keeps the thread notice and says part may be missing", true, true],
    ["after its first part, and the notice too, says it in the thread", true, false],
    ["before its first part, fails the turn", false, false],
  ])("when a DM answer fails %s (NIC-2167)", async (_, landed, noticed) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { p, log } = poster();
    let sends = 0;
    const flaky: ChatPoster = {
      ...p,
      dm: async (account, messages, onBegun, under) => {
        sends += 1;
        // The notice goes in the answer's own thread (NIC-2424).
        expect(under).toBe(sends > 1 ? "d1" : undefined);
        if (sends > 1 && noticed) return p.dm(account, messages);
        if (landed) onBegun?.("d1");
        throw new Error("http_503");
      },
    };
    const result = await runChatTurn(
      job,
      deps({
        poster: flaky,
        gateway: gateway(anaOnly),
        model: model([
          message([{ type: "tool_use", id: "t1", name: "partake__sales", input: {} }], "tool_use"),
          say("Your sales are 12."),
        ]),
      }),
      live(),
    );
    if (landed) {
      expect(result).toEqual({ kind: "answered", status: { kind: "done" }, delivery: "dm" });
      expect(log.slice(-2)).toMatchObject(
        noticed
          ? [
              { kind: "update", text: DM_NOTICE },
              { kind: "dm", to: "U1", texts: [REST_LOST_NOTICE] },
            ]
          : [
              { kind: "update", text: DM_NOTICE },
              { kind: "update", text: `${DM_NOTICE}\n\n${REST_LOST_NOTICE}` },
            ],
      );
      expect(warn).toHaveBeenCalledTimes(noticed ? 0 : 1);
    } else {
      expect(result).toEqual({ kind: "failed", stage: "deliver" });
      expect(sends).toBe(1);
    }
    warn.mockRestore();
  });

  describe("when the working message can't be replaced", () => {
    /** A poster whose first message, `m1`, can't be updated: it was deleted, or `error`. */
    function deleted(error: Error = new MessageGoneError()) {
      const { p, log } = poster();
      const gone: ChatPoster = {
        ...p,
        update: async (channel, id, posted, kind) => {
          if (id === "m1") throw error;
          return p.update(channel, id, posted, kind);
        },
      };
      return { gone, log };
    }

    it("posts the answer in the thread, once", async () => {
      const { gone, log } = deleted();
      const text = ["a", "b"].map((letter) => letter.repeat(2000)).join("\n\n");
      const result = await runChatTurn(
        job,
        deps({ poster: gone, model: model([say(text)]) }),
        live(),
      );
      expect(result).toEqual({
        kind: "answered",
        status: { kind: "done" },
        delivery: "thread",
      });
      expect(log.slice(1)).toEqual([
        { kind: "post", text: "a".repeat(2000), stop: false },
        { kind: "post", text: "b".repeat(2000), stop: false },
      ]);
    });

    it("posts the answer in the thread when Slack limits updates for too long (NIC-2283)", async () => {
      const { gone, log } = deleted(new UpdateLimitedError());
      const text = ["a", "b"].map((letter) => letter.repeat(2000)).join("\n\n");
      const result = await runChatTurn(
        job,
        deps({ poster: gone, model: model([say(text)]) }),
        live(),
      );
      expect(result).toMatchObject({ kind: "answered", delivery: "thread" });
      // The half-written one goes, after the whole answer: its Stop button does nothing by then
      // (NIC-2383).
      expect(log.slice(1)).toEqual([
        { kind: "post", text: "a".repeat(2000), stop: false },
        { kind: "post", text: "b".repeat(2000), stop: false },
        { kind: "remove", id: "m1" },
      ]);
    });

    it("still answers when the half-written message can't be deleted (NIC-2383)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { gone, log } = deleted(new UpdateLimitedError());
      const remove = vi.fn().mockRejectedValue(new Error("http_503"));
      const sleep = async () => undefined;
      const answer = model([say("Sales are up 4%.")]);
      const result = await runChatTurn(
        job,
        deps({ poster: { ...gone, remove }, model: answer, sleep }),
        live(),
      );
      expect(result).toMatchObject({ kind: "answered", delivery: "thread" });
      expect(log.slice(1)).toEqual([{ kind: "post", text: "Sales are up 4%.", stop: false }]);
      expect(remove).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it("deletes the half-written message on a second try (NIC-2681)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { gone } = deleted(new UpdateLimitedError());
      const remove = vi
        .fn()
        .mockRejectedValueOnce(new Error("http_503"))
        .mockResolvedValue(undefined);
      const waits: number[] = [];
      const sleep = async (ms: number) => void waits.push(ms);
      const answer = model([say("Sales are up 4%.")]);
      await runChatTurn(job, deps({ poster: { ...gone, remove }, model: answer, sleep }), live());
      expect(remove.mock.calls).toEqual(Array(2).fill(["C1", "m1", "once"]));
      expect(waits).toEqual([1_000]);
      expect(warn).not.toHaveBeenCalled();

      // Not after one that failed slowly, as the turn's end must still be recorded in time.
      let at = Date.parse(job.receivedAt);
      const slow = vi.fn(async () => {
        at += 10_000;
        throw new Error("timeout");
      });
      const late = { poster: { ...deleted(new UpdateLimitedError()).gone, remove: slow } };
      const again = model([say("Sales are up 4%.")]);
      await runChatTurn(job, deps({ ...late, model: again, sleep, now: () => at }), live());
      expect(slow).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it("sends the DM even when the thread's notice can't be shown (NIC-2283)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { gone, log } = deleted(new Error("http_503"));
      const result = await runChatTurn(
        job,
        deps({
          poster: gone,
          gateway: gateway(anaOnly),
          model: model([callTool("partake__sales"), say("Your sales are 12.")]),
        }),
        live(),
      );
      expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
      expect(log.slice(1)).toEqual([{ kind: "dm", to: "U1", texts: ["Your sales are 12."] }]);
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it("tries the thread's notice again when only part of the DM landed (NIC-2283)", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { p, log } = poster();
      let updates = 0;
      const flaky: ChatPoster = {
        ...p,
        update: async (channel, id, posted, kind) => {
          if (kind !== "draft" && ++updates === 1) throw new Error("http_503");
          return p.update(channel, id, posted, kind);
        },
        dm: async (account, messages, onBegun) => {
          if (messages[0]?.text === REST_LOST_NOTICE) return p.dm(account, messages);
          onBegun?.();
          throw new Error("http_503");
        },
      };
      const result = await runChatTurn(
        job,
        deps({
          poster: flaky,
          gateway: gateway(anaOnly),
          model: model([callTool("partake__sales"), say("Your sales are 12.")]),
        }),
        live(),
      );
      expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
      expect(log.slice(-2)).toEqual([
        { kind: "update", id: "m1", text: DM_NOTICE, stop: false },
        { kind: "dm", to: "U1", texts: [REST_LOST_NOTICE] },
      ]);
      error.mockRestore();
    });

    it("posts the thread's notice and still sends the DM", async () => {
      const { gone, log } = deleted();
      const result = await runChatTurn(
        job,
        deps({
          poster: gone,
          gateway: gateway(anaOnly),
          model: model([callTool("partake__sales"), say("Your sales are 12.")]),
        }),
        live(),
      );
      expect(result).toMatchObject({ kind: "answered", delivery: "dm" });
      expect(log.slice(1)).toEqual([
        { kind: "post", text: DM_NOTICE, stop: false },
        { kind: "dm", to: "U1", texts: ["Your sales are 12."] },
      ]);
    });

    it("posts the failure notice in the thread", async () => {
      const { gone, log } = deleted();
      const read = async () => Promise.reject(new Error("Slack is down"));
      const result = await runChatTurn(job, deps({ poster: gone, thread: { read } }), live());
      expect(result).toEqual({ kind: "failed", stage: "thread" });
      expect(log).toHaveLength(2);
      expect(log[1]).toMatchObject({ kind: "post", stop: false });
    });

    it("says so when neither the answer nor the failure notice could be posted (NIC-2598)", async () => {
      const failures = [
        [new SlackApiError("chat.update", "http_503"), true],
        [new SlackApiError("chat.update", "ratelimited", 30), true],
        [new SlackApiError("chat.update", "is_archived"), undefined],
      ] as const;
      for (const [failure, untold] of failures) {
        const { gone } = deleted(failure);
        const rateLimitMs = (error: unknown) =>
          error instanceof SlackApiError && error.code === "ratelimited" ? 30_000 : undefined;
        const result = await runChatTurn(job, deps({ poster: gone, rateLimitMs }), live());
        expect(result).toEqual({ kind: "failed", stage: "deliver", untold });
      }
    });

    it("posts nothing new when the update failed for another reason", async () => {
      const { gone, log } = deleted(new Error("http_503"));
      const result = await runChatTurn(job, deps({ poster: gone }), live());
      expect(result).toEqual({ kind: "failed", stage: "deliver" });
      expect(log).toHaveLength(1);
    });
  });

  it.each([
    ["adds the notice to the first part", 2000, `${"a".repeat(2000)}\n\n${REST_LOST_NOTICE}`],
    ["leaves a first part with no room as it is", 2990, "a".repeat(2990)],
  ])("when Slack refuses that notice too, it %s (NIC-2153)", async (_, length, shown) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { p, log } = poster();
    let posts = 0;
    const limited: ChatPoster = {
      ...p,
      post: async (thread, posted) => {
        posts += 1;
        if (posts > 1) throw new Error("ratelimited");
        return p.post(thread, posted);
      },
    };
    const answer = say(["a", "b"].map((letter) => letter.repeat(length)).join("\n\n"));
    await runChatTurn(job, deps({ poster: limited, model: model([answer]) }), live());

    expect(log.at(-1)).toEqual({ kind: "update", id: "m1", text: shown, stop: false });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("says part of an answer is missing even when why it stopped has no room (NIC-2324)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { p, log } = poster();
    let posts = 0;
    const post: ChatPoster["post"] = async (thread, posted) => {
      posts += 1;
      if (posts > 1) throw new Error("ratelimited");
      return p.post(thread, posted);
    };
    const text = ["a", "b"].map((letter) => letter.repeat(2900)).join("\n\n");
    const answer = message([{ type: "text", text, citations: null }], "max_tokens");
    await runChatTurn(job, deps({ poster: { ...p, post }, model: model([answer]) }), live());
    expect(log.at(-1)).toMatchObject({ text: `${"a".repeat(2900)}\n\n${REST_LOST_NOTICE}` });
    warn.mockRestore();
  });

  it("closes a code block that the answer stopped inside, before the notice (NIC-2287)", async () => {
    for (const [text, shown] of [
      ["Here:\n```\nselect 1", "Here:\n```\nselect 1\n```"],
      ["Here:\n```\nselect 1\n```\nThen", "Here:\n```\nselect 1\n```\nThen"],
    ] as const) {
      const { p, log } = poster();
      const answer = message([{ type: "text", text, citations: null }], "max_tokens");
      await runChatTurn(job, deps({ poster: p, model: model([answer]) }), live());
      expect(log.at(-1)).toMatchObject({
        text: `${shown}\n\n_I stopped: the reply grew longer than one turn allows._`,
      });
    }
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

  it("says in the thread why a turn that read a private field stopped before it wrote anything (NIC-2230)", async () => {
    const { p, log } = poster();
    const controller = new AbortController();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        model: model(
          [
            message(
              [{ type: "tool_use", id: "t1", name: "partake__sales", input: {} }],
              "tool_use",
            ),
          ],
          () => {},
        ),
        gateway: {
          ...gateway(anaOnly),
          call: async () => {
            controller.abort();
            return { ok: true, fields: [{ path: "/total", value: 1, label: anaOnly }] };
          },
        },
      }),
      controller.signal,
    );

    expect(result).toMatchObject({ status: { kind: "interrupted" }, delivery: "thread" });
    expect(log.at(-1)).toEqual({ kind: "update", id: "m1", text: "_Stopped._", stop: false });
  });

  it.each([
    ["the thread", workspaceLabel],
    ["a DM", anaOnly],
  ])(
    "posts no reply after the worker gave up the lease, where it would have gone to %s",
    async (_where, label) => {
      const { p, log } = poster();
      const controller = new AbortController();
      const result = await runChatTurn(
        job,
        deps({
          poster: p,
          model: model([callTool("partake__sales"), say("All done.")]),
          gateway: {
            ...gateway(label),
            call: async () => {
              controller.abort(new LeaseGivenUp("The turn's lease ran out"));
              return { ok: true, fields: [] };
            },
          },
        }),
        controller.signal,
      );

      expect(result).toEqual({ kind: "gave-up", told: true });
      expect(log.filter((entry) => entry.kind !== "update")).toEqual([
        { kind: "post", text: expect.any(String), stop: true },
      ]);
      expect(log.at(-1)).toEqual({ kind: "update", id: "m1", text: GAVE_UP_NOTICE, stop: false });
    },
  );

  it("says it gave up, not that it failed, when the loop throws after the lease was given up", async () => {
    const { p, log } = poster();
    const controller = new AbortController();
    const result = await runChatTurn(
      job,
      deps({
        poster: p,
        model: {
          // An answer the loop can't read makes `runTurn` itself throw; a send that throws would
          // be caught by the loop, which then returns interrupted.
          send: async () => {
            controller.abort(new LeaseGivenUp("The turn's lease ran out"));
            return {} as Anthropic.Message;
          },
        },
      }),
      controller.signal,
    );

    expect(result).toEqual({ kind: "gave-up", told: true });
    expect(log.at(-1)).toEqual({ kind: "update", id: "m1", text: GAVE_UP_NOTICE, stop: false });
  });

  it("deletes the message a crashed try left once its own is there (NIC-2321)", async () => {
    const leftover = async () => ["left", "left too"];
    const answered = poster();
    await runChatTurn(job, deps({ poster: answered.p, leftover, retry: true }), live());
    expect(answered.log.slice(0, 3)).toEqual([
      { kind: "post", text: WORKING_TEXT, stop: true },
      { kind: "remove", id: "left" },
      { kind: "remove", id: "left too" },
    ]);
    expect(answered.log.at(-1)).toMatchObject({ kind: "update", id: "m1", stop: false });

    const refused = poster();
    await runChatTurn(
      job,
      deps({ poster: refused.p, leftover, retry: true, paused: async () => true }),
      live(),
    );
    expect(refused.log).toEqual([
      { kind: "post", text: PAUSED_NOTICE, stop: false },
      { kind: "remove", id: "left" },
      { kind: "remove", id: "left too" },
    ]);

    // When it can't be deleted, it still ends.
    const stuck = poster();
    const remove = async () => Promise.reject(new Error("cant_delete_message"));
    await runChatTurn(job, deps({ poster: { ...stuck.p, remove }, leftover, retry: true }), live());
    expect(stuck.log[1]).toMatchObject({ kind: "update", id: "left", stop: false });
    expect(stuck.log.at(-1)).toMatchObject({ kind: "update", id: "m1", stop: false });
  });

  describe("when the working message can't be posted (NIC-2183)", () => {
    /** A poster whose first `failures` posts fail, though Slack took them. */
    const failing = (failures: number) => {
      const { p, log } = poster();
      let left = failures;
      const post: ChatPoster["post"] = async (thread, message) => {
        const id = await p.post(thread, message);
        if (left <= 0) return id;
        left -= 1;
        throw new Error("Slack is down");
      };
      return { p: { ...p, post }, log };
    };

    it("posts it once more, deletes the one Slack took after all, and answers", async () => {
      const { p, log } = failing(1);
      const waits: number[] = [];
      const sleep = async (ms: number) => void waits.push(ms);
      const leftover = async () => ["m1"];
      const result = await runChatTurn(job, deps({ poster: p, sleep, leftover }), live());
      expect(result.kind).toBe("answered");
      expect(waits).toEqual([1000]);
      expect(log.slice(0, 3)).toEqual([
        { kind: "post", text: WORKING_TEXT, stop: true },
        { kind: "post", text: WORKING_TEXT, stop: true },
        { kind: "remove", id: "m1" },
      ]);
      expect(log.at(-1)).toMatchObject({ kind: "update", id: "m2", stop: false });
    });

    it("leaves it to the queue when the failure took much of the turn's time", async () => {
      const { p, log } = failing(1);
      let at = 0;
      const sleep = async () => void (at += 16_000);
      const slow = deps({ poster: p, sleep, now: () => at });
      await expect(runChatTurn(job, slow, live())).rejects.toThrow("Slack is down");
      expect(log).toHaveLength(1);
    });

    it("throws when the second post fails too, or the turn ended meanwhile", async () => {
      const twice = failing(2);
      const sleep = async () => undefined;
      await expect(runChatTurn(job, deps({ poster: twice.p, sleep }), live())).rejects.toThrow(
        "Slack is down",
      );
      expect(twice.log).toHaveLength(2);

      const once = failing(1);
      const controller = new AbortController();
      const stop = async () => controller.abort(new LeaseGivenUp("The turn's lease ran out"));
      await expect(
        runChatTurn(job, deps({ poster: once.p, sleep: stop }), controller.signal),
      ).rejects.toThrow("Slack is down");
      expect(once.log).toHaveLength(1);
    });
  });

  it("leaves nothing in the thread when the question was deleted before it was read (NIC-2323)", async () => {
    const read = async () => Promise.reject(new QuestionGoneError());
    const { p, log } = poster();
    const result = await runChatTurn(job, deps({ poster: p, thread: { read } }), live());
    expect(result).toEqual({ kind: "question-gone" });
    expect(log.slice(1)).toEqual([{ kind: "remove", id: "m1" }]);

    // When it can't be deleted, the working message still ends.
    const stuck = poster();
    const remove = async () => Promise.reject(new Error("cant_delete_message"));
    await expect(
      runChatTurn(job, deps({ poster: { ...stuck.p, remove }, thread: { read } }), live()),
    ).resolves.toEqual({ kind: "question-gone" });
    expect(stuck.log.at(-1)).toMatchObject({ kind: "update", id: "m1", stop: false });
  });

  it("says that a routine was deleted or paused before its run, which is no failure (NIC-2592)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => logged.mockRestore());
    const read = async () => Promise.reject(new RoutineGoneError());
    const { p, log } = poster();
    const result = await runChatTurn(job, deps({ poster: p, thread: { read } }), live());
    expect(result).toEqual({ kind: "routine-gone" });
    expect(log.slice(1)).toEqual([
      {
        kind: "update",
        id: "m1",
        text: "_This routine was deleted or paused, so I stopped._",
        stop: false,
      },
    ]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("sends that by DM when the channel refuses it (NIC-2592)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => void vi.restoreAllMocks());
    const read = async () => Promise.reject(new RoutineGoneError());
    const { p, log } = poster();
    const update = async () => Promise.reject(new SlackApiError("chat.update", "is_archived"));
    const refusing = { ...p, update };
    await expect(
      runChatTurn(
        { ...job, channelId: "C1" },
        deps({ poster: refusing, thread: { read } }),
        live(),
      ),
    ).resolves.toEqual({ kind: "routine-gone" });
    const text = "_A routine in <#C1> was deleted or paused, so I stopped its run._";
    expect(log.at(-1)).toEqual({ kind: "dm", to: "U1", texts: [text] });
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

  it("reserves the turn's cost cap in its channel and records what the loop spent", async () => {
    const { gate, reserved, settled } = spendGate();
    const result = await runChatTurn(job, deps({ spend: gate }), live());
    expect(result.kind).toBe("answered");
    expect(reserved).toEqual([
      { place: { workspaceId: "T1", channelId: "C1", userId: "U1" }, usd: 1 },
    ]);
    // One request of 10 input and 10 output tokens at $1 per million each.
    expect(settled).toEqual([{ id: 7, usd: 0.00002 }]);
  });

  it("says the month's limit is reached and reads nothing when the reservation is declined", async () => {
    const { p, log } = poster();
    let read = false;
    const { gate, settled } = spendGate({
      reserve: async () => ({ ok: false, spentUsd: 99.5, capUsd: 100, alerts: [75, 90] }),
    });
    const alerts: (readonly number[])[] = [];
    const result = await runChatTurn(
      job,
      deps({
        spend: gate,
        // After the notice, so a slow alert can't hold it (NIC-2530).
        spendAlert: (percents) => {
          expect(log).toHaveLength(1);
          alerts.push(percents);
        },
        poster: p,
        thread: {
          read: async () => {
            read = true;
            return [];
          },
        },
      }),
      live(),
    );
    expect(result).toEqual({ kind: "over-budget" });
    expect(alerts).toEqual([[75, 90]]);
    expect(log).toEqual([{ kind: "post", text: OVER_BUDGET_NOTICE, stop: false }]);
    expect(read).toBe(false);
    expect(settled).toEqual([]);
  });

  it("sends a refusal's spend alerts even when its notice can't be posted (NIC-2530)", async () => {
    const { p } = poster();
    const { gate } = spendGate({
      reserve: async () => ({ ok: false, spentUsd: 60, capUsd: 50, alerts: [75, 90] }),
    });
    const alerts: (readonly number[])[] = [];
    const down = {
      ...p,
      post: () => Promise.reject(new Error("Slack is down")),
    };
    await expect(
      runChatTurn(
        job,
        deps({ spend: gate, poster: down, spendAlert: (percents) => void alerts.push(percents) }),
        live(),
      ),
    ).rejects.toThrow("Slack is down");
    expect(alerts).toEqual([[75, 90]]);
  });

  it("posts a failure notice and runs nothing when the spend cap can't be read", async () => {
    const { p, log } = poster();
    const { gate } = spendGate({
      reserve: async () => {
        throw new Error("database down");
      },
    });
    const result = await runChatTurn(job, deps({ spend: gate, poster: p }), live());
    expect(result).toEqual({ kind: "failed", stage: "budget" });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ kind: "post", stop: false });
  });

  it("records nothing spent when the turn fails before the loop", async () => {
    const { gate, settled } = spendGate();
    const thread = {
      read: async (): Promise<never> => {
        throw new Error("Slack is down");
      },
    };
    const result = await runChatTurn(job, deps({ spend: gate, thread }), live());
    expect(result).toEqual({ kind: "failed", stage: "thread" });
    expect(settled).toEqual([{ id: 7, usd: 0 }]);
  });

  it("records all of the reservation when the loop throws", async () => {
    const { gate, settled } = spendGate();
    // A malformed answer throws inside the loop, outside its own error handling.
    const broken: ModelPort = { send: async () => undefined as unknown as Anthropic.Message };
    const result = await runChatTurn(job, deps({ spend: gate, model: broken }), live());
    expect(result).toEqual({ kind: "failed", stage: "run" });
    expect(settled).toEqual([{ id: 7, usd: 1 }]);
  });

  it("records nothing spent and throws when the working message can't be posted", async () => {
    const { gate, settled } = spendGate();
    const { p } = poster();
    const failing: ChatPoster = {
      ...p,
      post: async () => {
        throw new Error("Slack is down");
      },
    };
    await expect(runChatTurn(job, deps({ spend: gate, poster: failing }), live())).rejects.toThrow(
      "Slack is down",
    );
    expect(settled).toEqual([{ id: 7, usd: 0 }]);
  });

  it("passes the alerts a turn's cost reached on, and answers when recording fails", async () => {
    const alerts: (readonly number[])[] = [];
    const reached = spendGate({ settle: async () => ({ alerts: [75, 90] }) });
    await runChatTurn(
      job,
      deps({
        spend: reached.gate,
        spendAlert: (percents) => {
          alerts.push(percents);
        },
      }),
      live(),
    );
    expect(alerts).toEqual([[75, 90]]);

    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sleep = async () => undefined;
    const broken = spendGate({ settle: () => Promise.reject(new Error("database down")) });
    const result = await runChatTurn(job, deps({ spend: broken.gate, sleep }), live());
    expect(result.kind).toBe("answered");
    expect(broken.settled).toHaveLength(2);
    expect(error).toHaveBeenCalledOnce();
    error.mockClear();

    // One that fails once is recorded by the second try, with its alerts (NIC-2399).
    let failed = false;
    const once = spendGate({
      settle: async () => {
        if (failed) return { alerts: [90] };
        failed = true;
        throw new Error("connection lost");
      },
    });
    const spendAlert = (percents: readonly number[]) => void alerts.push(percents);
    await runChatTurn(job, deps({ spend: once.gate, spendAlert, sleep }), live());
    expect(alerts).toEqual([[75, 90], [90]]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("records the most a request that was stopped can have cost (NIC-2087)", async () => {
    const { gate, settled } = spendGate();
    const stop = new AbortController();
    // A model that streams, is stopped, and throws as the SDK does on abort.
    const streaming: ModelPort = {
      send: async (_request, { signal, onText }) => {
        onText("Partly");
        stop.abort();
        signal.throwIfAborted();
        throw new Error("unreachable");
      },
    };
    const result = await runChatTurn(job, deps({ spend: gate, model: streaming }), stop.signal);
    expect(result).toMatchObject({ kind: "answered", status: { kind: "interrupted" } });
    // 1,000 reply tokens at $1 per million, and at most a token for each byte sent.
    expect(settled).toHaveLength(1);
    expect(settled[0]?.usd).toBeGreaterThan(0.001);
    expect(settled[0]?.usd).toBeLessThan(0.002);

    // Never more than the turn reserved.
    const dear = spendGate();
    const pricing = {
      inputPerMTok: 1,
      outputPerMTok: 5000,
      cacheWritePerMTok: 1,
      cacheReadPerMTok: 1,
    };
    const again = new AbortController();
    const stopped: ModelPort = {
      send: async () => {
        again.abort();
        throw new Error("stopped");
      },
    };
    await runChatTurn(job, deps({ spend: dear.gate, model: stopped, pricing }), again.signal);
    expect(dear.settled).toEqual([{ id: 7, usd: 1 }]);
  });

  it("records what a turn that ended on its own spent", async () => {
    const { gate, settled } = spendGate();
    const result = await runChatTurn(
      job,
      deps({ spend: gate, model: model([callTool("partake__sales"), say("Fine.")]) }),
      live(),
    );
    expect(result).toMatchObject({ kind: "answered", status: { kind: "done" } });
    // Two requests of 10 input and 10 output tokens at $1 per million each.
    expect(settled).toEqual([{ id: 7, usd: 0.00004 }]);
  });

  it.each([
    ["C1", "is_inactive", 1],
    ["C1", "restricted_action_read_only_channel", 1],
    ["C1", "timeout", 0],
    ["D1", "is_inactive", 0],
  ])(
    "when updates in %s fail with %s, sends the asker %i DMs (NIC-2567)",
    async (channelId, code, dms) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { p, log } = poster();
      const archived = async () => {
        throw new SlackApiError("chat.update", code);
      };
      const result = await runChatTurn(
        { ...job, channelId },
        deps({ poster: { ...p, update: archived } }),
        live(),
      );
      vi.restoreAllMocks();
      const untold = code === "timeout" ? true : undefined;
      expect(result).toEqual({ kind: "failed", stage: "deliver", untold });
      const sent = { kind: "dm", to: job.userId, texts: [unpostedNotice(channelId)] };
      expect(log.filter((entry) => entry.kind === "dm")).toEqual(dms === 1 ? [sent] : []);
    },
  );

  it("sends no such DM when the answer was to go by DM and may have landed (NIC-2567)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fail = (code: string) => vi.fn(() => Promise.reject(new SlackApiError("slack", code)));
    const dm = fail("timeout");
    const closed = { ...poster().p, update: fail("is_inactive"), dm };
    const asked = [callTool("partake__sales"), say("Your sales are 12.")];
    await runChatTurn(
      job,
      deps({ poster: closed, gateway: gateway(anaOnly), model: model(asked) }),
      live(),
    );
    vi.restoreAllMocks();
    expect(dm).toHaveBeenCalledOnce();
  });

  it("points the asker to a held change instead of asking for the question again (NIC-2567)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { p, log } = poster();
    const refuse: ChatPoster["update"] = async (_channel, _id, _message, kind) => {
      if (kind === "draft") return;
      // An update refused for its text, then the notice, in a channel archived meanwhile.
      const code = refusals.shift() ?? "is_inactive";
      throw new SlackApiError("chat.update", code);
    };
    const refusals = ["msg_too_long"];
    const error = { code: "held-for-approval", message: "Held.", actionId: "a1" } as const;
    const holding = { ...gateway(anaOnly), call: async () => ({ ok: false as const, error }) };
    await runChatTurn(
      job,
      deps({
        poster: { ...p, update: refuse },
        gateway: holding,
        model: model([callTool("partake__sales"), say("It waits for your approval.")]),
      }),
      live(),
    );
    vi.restoreAllMocks();
    const [sent] = log.filter((entry) => entry.kind === "dm");
    expect(sent).toMatchObject({ texts: [unpostedNotice("C1", true)] });
    expect(unpostedNotice("C1", true)).toContain("Something in our DM may still be waiting");
    expect(unpostedNotice("C1", true)).not.toContain("Ask me again");
  });

  it("says that it called a write, even one that may be held unseen, so it isn't run again (NIC-2598)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sent: unknown[] = [];
    const down: ChatPoster["update"] = async (_channel, _id, message, kind) => {
      if (kind === "draft") return;
      sent.push(message);
      throw new SlackApiError("chat.update", "http_503");
    };
    for (const [readOnly, stopped] of [
      [false, false],
      [false, true],
      [true, false],
    ] as const) {
      const stop = new AbortController();
      const lost: ToolGateway["call"] = async () => {
        if (stopped) stop.abort();
        throw new Error("the answer was lost");
      };
      const source = gateway(anaOnly);
      const tools = async (token: RunToken) =>
        (await source.listTools(token)).map((tool) => ({ ...tool, readOnly }));
      const result = await runChatTurn(
        job,
        deps({
          poster: { ...poster().p, update: down },
          gateway: { listTools: tools, call: lost },
          model: model([callTool("partake__sales"), say("I couldn't do that.")]),
        }),
        stop.signal,
      );
      const acted = readOnly ? undefined : true;
      expect(result).toEqual({ kind: "failed", stage: "deliver", untold: true, acted });
      // Slack may have posted that notice, so the queue's look for one has to find it (NIC-2599).
      expect(sent.at(-1)).toMatchObject({ blocks: [{ block_id: failedBlockId(job) }] });
      const text = JSON.stringify(sent.at(-1));
      expect(text.includes("Check our DM first")).toBe(!readOnly);
      expect(text.includes("If our DM shows neither, ask again, unless")).toBe(
        !readOnly && !stopped,
      );
      // Nor is an asker who stopped it told to try again (NIC-2622).
      expect(text.includes("Try again in a moment")).toBe(!stopped);
    }
    vi.restoreAllMocks();
  });

  it("answers before it records the cost", async () => {
    const order: string[] = [];
    const { p } = poster();
    const tracking: ChatPoster = {
      ...p,
      update: async (channel, id, m) => {
        order.push("update");
        await p.update(channel, id, m);
      },
    };
    const { gate } = spendGate({
      settle: async () => {
        order.push("settle");
        return { alerts: [] };
      },
    });
    await runChatTurn(job, deps({ spend: gate, poster: tracking }), live());
    expect(order.at(-1)).toBe("settle");
  });

  it("answers when passing an alert on fails, whether it throws or rejects", async () => {
    const { gate } = spendGate({ settle: async () => ({ alerts: [75] }) });
    let calls = 0;
    const throwing = await runChatTurn(
      job,
      deps({
        spend: gate,
        spendAlert: () => {
          calls += 1;
          throw new Error("Slack is down");
        },
      }),
      live(),
    );
    expect(throwing.kind).toBe("answered");
    const rejecting = await runChatTurn(
      job,
      deps({
        spend: gate,
        spendAlert: async () => {
          calls += 1;
          return Promise.reject(new Error("Slack is down"));
        },
      }),
      live(),
    );
    expect(rejecting.kind).toBe("answered");
    expect(calls).toBe(2);
  });

  describe("custom sources the asker hasn't connected (NIC-1871)", () => {
    /** A model that records the system prompt of each request. */
    function recording() {
      const systems: string[] = [];
      const port: ModelPort = {
        send: async (request, { onText }) => {
          systems.push(String(request.system));
          onText("Fine.");
          return say("Fine.");
        },
      };
      return { systems, port };
    }

    it("tells the model the asker's unconnected sources and how to connect", async () => {
      const { systems, port } = recording();
      const asked: string[] = [];
      await runChatTurn(
        job,
        deps({
          model: port,
          unconnected: async ({ personId }) => {
            asked.push(personId);
            return ["crm", "billing"];
          },
        }),
        live(),
      );
      expect(asked).toHaveLength(1);
      expect(systems).toEqual([withConnectNote("You are the coworker.", ["crm", "billing"])]);
      expect(systems[0]).toBe(
        "You are the coworker.\nThe asker hasn't connected these sources, so you have none of their tools: `crm`, `billing`. If answering needs one of them, say so, and tell them to run `/coworker connect <source>`, which sends them a link only they see.",
      );
    });

    it("leaves the prompt as it is when every source is connected, or there are none", async () => {
      for (const unconnected of [async () => [], undefined]) {
        const { systems, port } = recording();
        await runChatTurn(
          job,
          deps({ model: port, ...(unconnected === undefined ? {} : { unconnected }) }),
          live(),
        );
        expect(systems).toEqual(["You are the coworker."]);
      }
    });

    it("tells the model which sources couldn't be reached, once each (NIC-2243)", async () => {
      const { systems, port } = recording();
      await runChatTurn(
        job,
        deps({
          model: port,
          unconnected: async () => ["crm"],
          // A source the asker hasn't connected fails to list too.
          unanswered: () => [
            { name: "crm", refused: false },
            { name: "linear", refused: false },
            { name: "github", refused: true },
          ],
        }),
        live(),
      );
      expect(systems).toEqual([
        `${withConnectNote("You are the coworker.", ["crm"])}\nThese sources couldn't be reached just now, so you have none of their tools: \`linear\`. If answering needs one of them, say that you couldn't reach it, and suggest trying again later.\nThese sources refused the team's token, so you have none of their tools: \`github\`. If answering needs one of them, say so, and that an admin must check that token, since trying again won't help.`,
      ]);
    });

    it("lists the tools once, before it reads the unconnected sources, and gives the model that list (NIC-1881)", async () => {
      const order: string[] = [];
      const offered: string[][] = [];
      const base = gateway(workspaceLabel);
      const port: ModelPort = {
        send: async (request, { onText }) => {
          offered.push(request.tools.map((tool) => tool.name));
          onText("Fine.");
          return say("Fine.");
        },
      };
      await runChatTurn(
        job,
        deps({
          model: port,
          gateway: {
            ...base,
            listTools: async (token) => {
              order.push("list");
              return base.listTools(token);
            },
          },
          unconnected: async () => {
            order.push("unconnected");
            return [];
          },
        }),
        live(),
      );
      // A source that answers the asker's sign-in with 401 while listing is named in the note.
      expect(order).toEqual(["list", "unconnected"]);
      expect(offered).toEqual([["partake__sales"]]);
    });

    it("stops at once while a slow source lists its tools (NIC-2658)", async () => {
      const { systems, port } = recording();
      const controller = new AbortController();
      const { p, log } = poster();
      let shown: unknown;
      const result = await runChatTurn(
        job,
        deps({
          poster: p,
          model: port,
          gateway: {
            ...gateway(workspaceLabel),
            // It may be refreshing a sign-in, so the turn ends only after it.
            listTools: async () => {
              controller.abort();
              await new Promise((done) => setTimeout(done, 50));
              shown = log.at(-1);
              return [];
            },
          },
        }),
        controller.signal,
      );
      expect(result).toMatchObject({ status: { kind: "interrupted" } });
      expect(shown).toMatchObject({ kind: "update", text: "_Stopped._" });
      expect(systems).toEqual([]);
    });

    it("fails at the start when it can't list the tools, and asks the model nothing", async () => {
      const { systems, port } = recording();
      const result = await runChatTurn(
        job,
        deps({
          model: port,
          gateway: {
            ...gateway(workspaceLabel),
            listTools: async () => {
              throw new Error("runs store down");
            },
          },
        }),
        live(),
      );
      expect(result).toEqual({ kind: "failed", stage: "start" });
      expect(systems).toEqual([]);
    });

    it("fails at the start when it can't read the grants, and asks the model nothing", async () => {
      const { systems, port } = recording();
      const result = await runChatTurn(
        job,
        deps({
          model: port,
          unconnected: async () => {
            throw new Error("database down");
          },
        }),
        live(),
      );
      expect(result).toEqual({ kind: "failed", stage: "start" });
      expect(systems).toEqual([]);
    });
  });
});
