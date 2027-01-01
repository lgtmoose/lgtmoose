import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { describe, expect, it, vi } from "vitest";

import {
  ModelAccountError,
  ModelBusyError,
  ModelUnreachedError,
  type ModelRequest,
} from "../loop/index.js";
import { createClient, createModel, type MessagesClient } from "./index.js";

const final = { id: "msg", content: [], stop_reason: "end_turn" } as unknown as Anthropic.Message;

const request: ModelRequest = {
  system: "You are the coworker.",
  tools: [
    { name: "a__get", description: "get a", input_schema: { type: "object" } },
    { name: "b__get", description: "get b", input_schema: { type: "object" } },
  ],
  messages: [{ role: "user", content: "hi" }],
};

/** A client whose stream emits `deltas` as text, "¶" starting another text block, then resolves with `final` or throws `fail`. */
function fakeClient(deltas: string[] = [], fail?: unknown) {
  const calls: Array<{ params: Anthropic.MessageStreamParams; signal: AbortSignal | undefined }> =
    [];
  const client: MessagesClient = {
    messages: {
      stream: ((params: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }) => {
        calls.push({ params, signal: options?.signal });
        const listeners: Array<(delta: string, block: string) => void> = [];
        return {
          on(event: string, listener: (delta: string, block: string) => void) {
            if (event === "text") listeners.push(listener);
            return this;
          },
          async finalMessage() {
            let block = "";
            for (const delta of deltas) {
              block = delta === "¶" ? "" : block + delta;
              if (delta !== "¶") for (const listener of listeners) listener(delta, block);
            }
            if (fail !== undefined) throw fail;
            return final;
          },
        };
      }) as unknown as MessagesClient["messages"]["stream"],
    },
  };
  return { client, calls };
}

describe("createModel", () => {
  it("sends the request with the settings, adaptive thinking and two cache breakpoints", async () => {
    const { client, calls } = fakeClient();
    const model = createModel(client, {
      model: "claude-opus-5-5",
      maxTokens: 16000,
      effort: "low",
    });
    const signal = new AbortController().signal;

    const message = await model.send(request, { signal, onText: () => {} });

    expect(message).toBe(final);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal).toBe(signal);
    expect(calls[0]!.params).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
      cache_control: { type: "ephemeral" },
      system: [
        { type: "text", text: "You are the coworker.", cache_control: { type: "ephemeral" } },
      ],
      tools: request.tools,
      messages: request.messages,
    });
  });

  it("keeps the cached prefix byte for byte from one request to the next", async () => {
    const { client, calls } = fakeClient();
    const model = createModel(client, { model: "m", maxTokens: 100, effort: "medium" });
    const options = { signal: new AbortController().signal, onText: () => {} };

    await model.send(request, options);
    await model.send(
      { ...request, messages: [...request.messages, { role: "assistant", content: "ok" }] },
      options,
    );

    const prefix = (params: Anthropic.MessageStreamParams) =>
      JSON.stringify([params.tools, params.system]);
    expect(prefix(calls[1]!.params)).toBe(prefix(calls[0]!.params));
  });

  it("streams text to onText", async () => {
    const { client } = fakeClient(["Hello", " there\n", "¶", " \n", "¶", "\n", "\nAnd", " more"]);
    const model = createModel(client, { model: "m", maxTokens: 100, effort: "medium" });
    const text: string[] = [];

    await model.send(request, {
      signal: new AbortController().signal,
      onText: (d) => text.push(d),
    });

    // A blank line before another text block (NIC-2652).
    expect(text).toEqual(["Hello", " there\n", "\nAnd", " more"]);
  });
});

const SPEND_LIMIT = {
  type: "error",
  error: { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } },
};

describe("createModel when the provider is busy", () => {
  const options = { signal: new AbortController().signal, onText: () => {} };
  const send = (fail: unknown) =>
    createModel(
      fakeClient([], fail).client,
      { model: "m", maxTokens: 100, effort: "low" },
      () => {},
    ).send(request, options);
  const body = (type: string) => ({ type: "error", error: { type, message: "busy" } });
  const apiError = (status: number, type: string) =>
    Anthropic.APIError.generate(status, body(type), "busy", new Headers());

  it("reports a rate limit or an overload as busy", async () => {
    await expect(send(apiError(429, "rate_limit_error"))).rejects.toBeInstanceOf(ModelBusyError);
    await expect(send(apiError(429, "rate_limit_error"))).rejects.toHaveProperty("status", 429);
    await expect(send(apiError(529, "overloaded_error"))).rejects.toBeInstanceOf(ModelBusyError);
    await expect(send(apiError(503, "api_error"))).rejects.toBeInstanceOf(ModelBusyError);
  });

  it("reports a spending limit or a refused account as such, not as busy (NIC-2644)", async () => {
    const limit = Anthropic.APIError.generate(429, SPEND_LIMIT, "limit", new Headers());
    await expect(send(limit)).rejects.toMatchObject({
      name: "ModelAccountError",
      message: "The model provider's spending limit is reached.",
      status: 429,
    });
    for (const status of [401, 402, 403, 404]) {
      await expect(send(apiError(status, "error"))).rejects.toBeInstanceOf(ModelAccountError);
    }
    await expect(send(apiError(400, "error"))).rejects.not.toBeInstanceOf(ModelAccountError);
    // A limit the team set itself (NIC-2706).
    for (const whose of ["", "workspace "]) {
      const message = `You have reached your specified ${whose}API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.`;
      const body = { error: { type: "invalid_request_error", message } };
      const ownLimit = Anthropic.APIError.generate(400, body, undefined, new Headers());
      await expect(send(ownLimit)).rejects.toMatchObject({
        name: "ModelAccountError",
        message: "The model provider's spending limit is reached.",
      });
    }
    const noCredit = Anthropic.APIError.generate(
      400,
      { error: { message: "Your credit balance is too low to access the Anthropic API." } },
      undefined,
      new Headers(),
    );
    await expect(send(noCredit)).rejects.toHaveProperty(
      "message",
      "The model provider refused the call for billing.",
    );
  });

  it("reports an overload inside a stream that had started as busy", async () => {
    // As the SDK throws an `error` event read from the stream: no status, the event's type.
    const inStream = new Anthropic.APIError(
      undefined,
      body("overloaded_error"),
      undefined,
      new Headers(),
      "overloaded_error",
    );
    await expect(send(inStream)).rejects.toBeInstanceOf(ModelBusyError);
    await expect(send(inStream)).rejects.toHaveProperty("status", undefined);
  });

  it("logs a failed call's status and type, never its message (NIC-1678)", async () => {
    const logs: unknown[] = [];
    const model = createModel(
      fakeClient([], apiError(401, "authentication_error")).client,
      { model: "m", maxTokens: 100, effort: "low" },
      (message, detail) => logs.push({ message, detail }),
    );
    await expect(model.send(request, options)).rejects.toThrow();
    expect(logs).toEqual([
      {
        message: "coworker: the model call failed",
        detail: { error: "AuthenticationError", status: 401, type: "authentication_error" },
      },
    ]);
  });

  it("doesn't log a call stopped by its signal", async () => {
    const logs: unknown[] = [];
    const stop = new AbortController();
    stop.abort();
    const model = createModel(
      fakeClient([], new Error("aborted")).client,
      { model: "m", maxTokens: 100, effort: "low" },
      (message, detail) => logs.push({ message, detail }),
    );
    await expect(model.send(request, { signal: stop.signal, onText: () => {} })).rejects.toThrow();
    expect(logs).toEqual([]);
  });

  it("throws any other error as it is", async () => {
    const invalid = apiError(400, "invalid_request_error");
    await expect(send(invalid)).rejects.toBe(invalid);
    const plain = new Error("socket hang up");
    await expect(send(plain)).rejects.toBe(plain);
  });
});

describe("createModel stopped while the provider is busy (NIC-2249)", () => {
  /** Sends with the real client, whose `fetch` gives `answers` in turn, then never answers. */
  const stopAfter = async (requests: number, answers: (Response | Error)[]) => {
    const stop = new AbortController();
    const logs: unknown[] = [];
    let sent = 0;
    const client = new Anthropic({
      apiKey: "sk-test",
      fetch: async (_url, init) => {
        sent += 1;
        if (sent === requests) setTimeout(() => stop.abort(), 20);
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        if (answer !== undefined) return answer;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });
    const model = createModel(client, { model: "m", maxTokens: 100, effort: "low" }, (...log) =>
      logs.push(log),
    );
    const error: unknown = await model
      .send(request, { signal: stop.signal, onText: () => {} })
      .catch((failure: unknown) => failure);
    return { error, logs, sent };
  };
  const busy = (status: number, headers: Record<string, string>) =>
    new Response("{}", { status, headers });

  it("doesn't wait to retry a spending limit (NIC-2644)", async () => {
    const limit = () =>
      new Response(JSON.stringify(SPEND_LIMIT), {
        status: 429,
        headers: { "retry-after": "3600", "content-type": "application/json" },
      });
    const { error, sent } = await stopAfter(2, [limit()]);
    expect(error).toMatchObject({ name: "ModelAccountError", status: 429 });
    expect(sent).toBe(1);
    const lost = await stopAfter(3, [new TypeError("fetch failed"), limit()]);
    expect(lost.error).toMatchObject({ name: "ModelAccountError", status: undefined });
  });

  it("retries a 429 whose body is cut off or never ends", async () => {
    const cutOff = new ReadableStream({ start: (body) => body.error(new Error("terminated")) });
    for (const body of [cutOff, new ReadableStream()]) {
      const headers = { "retry-after-ms": "1" };
      const { sent } = await stopAfter(2, [new Response(body, { status: 429, headers })]);
      expect(sent).toBe(2);
    }
  });

  it.each([429, 503, 529])("reports a %s it was waiting to retry, and logs it", async (status) => {
    const { error, logs, sent } = await stopAfter(1, [busy(status, { "retry-after": "30" })]);
    expect(sent).toBe(1);
    expect(error).toBeInstanceOf(ModelBusyError);
    expect(error).toHaveProperty("status", status);
    expect(logs).toEqual([["coworker: the model call stopped while waiting to retry", { status }]]);
  });

  it("gives no status when an earlier attempt got no answer, as that one may cost", async () => {
    const lost = new TypeError("fetch failed");
    const { error, sent } = await stopAfter(2, [lost, busy(429, { "retry-after": "30" })]);
    expect(sent).toBe(2);
    expect(error).toBeInstanceOf(ModelBusyError);
    expect(error).toHaveProperty("status", undefined);
  });

  it("doesn't once the request was sent again, as that one may cost", async () => {
    const { error, logs, sent } = await stopAfter(2, [busy(429, { "retry-after-ms": "1" })]);
    expect(sent).toBe(2);
    expect(error).not.toBeInstanceOf(ModelBusyError);
    expect(logs).toEqual([]);
  });
});

it("hands on the input the provider counted when its answer begins (NIC-2574)", async () => {
  const usage = { input_tokens: 12, cache_read_input_tokens: 3000, output_tokens: 1 };
  const message = { id: "m1", type: "message", role: "assistant", content: [], usage };
  const start = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message })}\n\n`;
  const client = new Anthropic({
    apiKey: "sk-test",
    // Begins its answer, then never ends it.
    fetch: async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(start));
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const stop = new AbortController();
  const model = createModel(client, { model: "m", maxTokens: 100, effort: "low" });
  const counted: Anthropic.Usage[] = [];
  const sent = model.send(request, {
    signal: stop.signal,
    onText: () => {},
    onStart: (given) => {
      counted.push(given);
      stop.abort();
    },
  });
  await expect(sent).rejects.toThrow();
  expect(counted).toEqual([usage]);
});

describe("createModel when the provider can't be reached (NIC-2601)", () => {
  /** Sends with the real client, each of whose three attempts gives the next of `answers`. */
  const sendAll = async (answers: (Response | Error)[]) => {
    const fetch = async () => {
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const client = new Anthropic({ apiKey: "sk-test", fetch });
    const model = createModel(client, { model: "m", maxTokens: 100, effort: "low" }, () => {});
    const { signal } = new AbortController();
    return model.send(request, { signal, onText: () => {} }).catch((error: unknown) => error);
  };
  const cause = (code: string, syscall?: string) =>
    Object.assign(new Error(code), { code, syscall });
  const failed = (code: string, syscall?: string) =>
    new TypeError("fetch failed", { cause: cause(code, syscall) });
  const now = { "retry-after-ms": "1" };

  it.each([
    ["ECONNREFUSED", "connect"],
    ["ETIMEDOUT", "connect"],
    ["ENOTFOUND", "getaddrinfo"],
    ["UND_ERR_CONNECT_TIMEOUT", undefined],
  ])(
    "says so when every attempt failed with %s",
    async (code, syscall) => {
      const error = failed(code, syscall);
      expect(await sendAll([error, error, error])).toBeInstanceOf(ModelUnreachedError);
    },
    10_000,
  );

  it("says so when no address of the host could be connected to, and only then", async () => {
    const all = (...errors: Error[]) =>
      new TypeError("fetch failed", { cause: new AggregateError(errors) });
    const refused = cause("ETIMEDOUT", "connect");
    const none = all(refused, cause("EAFNOSUPPORT", "connect"));
    expect(await sendAll([none, none, none])).toBeInstanceOf(ModelUnreachedError);
    const one = all(refused, cause("ECONNRESET", "read"));
    expect(await sendAll([one, one, one])).not.toBeInstanceOf(ModelUnreachedError);
  }, 20_000);

  it("says so after an attempt the provider refused, but not after one it may have run", async () => {
    const refused = new Response("{}", { status: 503, headers: now });
    const lost = failed("ECONNREFUSED", "connect");
    expect(await sendAll([refused, lost, lost])).toBeInstanceOf(ModelUnreachedError);
    const cut = await sendAll([failed("EHOSTUNREACH", "read"), lost, lost]);
    expect(cut).toBeInstanceOf(Error);
    expect(cut).not.toBeInstanceOf(ModelUnreachedError);
    const last = await sendAll([lost, lost, failed("UND_ERR_SOCKET")]);
    expect(last).not.toBeInstanceOf(ModelUnreachedError);
  }, 20_000);

  it("says that the Bedrock client found no AWS credentials, and sends nothing (NIC-2692)", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const providerChainResolver = async () => async () => {
      throw new Error("Could not load credentials from any providers: /run/secrets/x");
    };
    const settings = { awsRegion: "us-east-1", maxRetries: 0, fetch, providerChainResolver };
    const logs: unknown[] = [];
    const model = createModel(
      new AnthropicBedrockMantle(settings),
      { model: "m", maxTokens: 100, effort: "low" },
      (...log) => logs.push(log),
    );
    const { signal } = new AbortController();
    await expect(model.send(request, { signal, onText: () => {} })).rejects.toMatchObject({
      name: "ModelUnreachedError",
      noCredentials: true,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(logs).toEqual([
      [
        "coworker: the model call failed",
        { error: "APIConnectionError", reason: "no AWS credentials found" },
      ],
    ]);
  });

  it("says so for a real port nothing listens on", async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, "close");
    const baseURL = `http://127.0.0.1:${String(port)}`;
    const client = new Anthropic({ apiKey: "sk-test", baseURL, maxRetries: 0 });
    const model = createModel(client, { model: "m", maxTokens: 100, effort: "low" }, () => {});
    const { signal } = new AbortController();
    await expect(model.send(request, { signal, onText: () => {} })).rejects.toThrow(
      ModelUnreachedError,
    );
  });
});

describe("createClient", () => {
  it("builds an Anthropic client for a key and a Bedrock client for a region", () => {
    const anthropic = createClient({ kind: "anthropic", apiKey: "sk-test" });
    expect(anthropic).toBeInstanceOf(Anthropic);
    expect(anthropic).toMatchObject({ apiKey: "sk-test", maxRetries: 2 });
    // Two is also the SDK's own default (NIC-2554).
    expect(createClient({ kind: "anthropic", apiKey: "sk-test" }, 5)).toMatchObject({
      maxRetries: 5,
    });
    expect(createClient({ kind: "bedrock", region: "us-east-1" })).toBeInstanceOf(
      AnthropicBedrockMantle,
    );
  });
});
