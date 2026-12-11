import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { describe, expect, it } from "vitest";

import type { ModelRequest } from "../loop/index.js";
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

/** A client whose stream emits `deltas` as text, then resolves with `final`. */
function fakeClient(deltas: string[] = []) {
  const calls: Array<{ params: Anthropic.MessageStreamParams; signal: AbortSignal | undefined }> =
    [];
  const client: MessagesClient = {
    messages: {
      stream: ((params: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }) => {
        calls.push({ params, signal: options?.signal });
        const listeners: Array<(delta: string) => void> = [];
        return {
          on(event: string, listener: (delta: string) => void) {
            if (event === "text") listeners.push(listener);
            return this;
          },
          async finalMessage() {
            for (const delta of deltas) for (const listener of listeners) listener(delta);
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
    const { client } = fakeClient(["Hello", " there"]);
    const model = createModel(client, { model: "m", maxTokens: 100, effort: "medium" });
    const text: string[] = [];

    await model.send(request, {
      signal: new AbortController().signal,
      onText: (d) => text.push(d),
    });

    expect(text).toEqual(["Hello", " there"]);
  });
});

describe("createClient", () => {
  it("builds an Anthropic client for a key and a Bedrock client for a region", () => {
    expect(createClient({ kind: "anthropic", apiKey: "sk-test" })).toBeInstanceOf(Anthropic);
    expect(createClient({ kind: "bedrock", region: "us-east-1" })).toBeInstanceOf(
      AnthropicBedrockMantle,
    );
  });
});
