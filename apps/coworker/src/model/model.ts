import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";

import type { ModelPort } from "../loop/index.js";

/**
 * The deployment's one model credential (NIC-1491): an Anthropic API key, or Bedrock through the
 * worker's IAM role. The model never sees either.
 */
export type ModelProvider =
  | { readonly kind: "anthropic"; readonly apiKey: string }
  /** Bedrock's Messages API endpoint, signed with the role's credentials from the environment. */
  | { readonly kind: "bedrock"; readonly region: string };

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelSettings {
  /** The model id: `claude-opus-5-5` on the Anthropic API, `anthropic.claude-opus-5-5` on Bedrock. */
  readonly model: string;
  /** The longest reply one request may write, thinking included. */
  readonly maxTokens: number;
  readonly effort: Effort;
}

/** The part of a client the adapter uses. Both the Anthropic and the Bedrock client have it. */
export interface MessagesClient {
  readonly messages: Pick<Anthropic["messages"], "stream">;
}

/**
 * A client for the provider. The SDK retries a request the provider throttles or fails before the
 * stream starts, with backoff (`maxRetries`). An error inside a stream that has started, such as
 * an overload, is not retried: the call fails.
 */
export function createClient(provider: ModelProvider, maxRetries = 2): MessagesClient {
  switch (provider.kind) {
    case "anthropic":
      return new Anthropic({ apiKey: provider.apiKey, maxRetries });
    case "bedrock":
      return new AnthropicBedrockMantle({ awsRegion: provider.region, maxRetries });
  }
}

/**
 * The model behind the chat loop's port (NIC-1423, NIC-1491).
 *
 * - Caching: a breakpoint on the system prompt caches the tools and the prompt, which come first
 *   and don't change within a run, and the request's automatic breakpoint caches the thread up to
 *   its last block, so each request in a turn reads the one before from the cache.
 * - Thinking is adaptive, at `effort`. The model's messages go back to the loop unchanged.
 * - Text streams to `onText` as it arrives; the call resolves with the whole message.
 */
export function createModel(client: MessagesClient, settings: ModelSettings): ModelPort {
  return {
    async send(request, { signal, onText }) {
      const stream = client.messages.stream(
        {
          model: settings.model,
          max_tokens: settings.maxTokens,
          thinking: { type: "adaptive" },
          output_config: { effort: settings.effort },
          cache_control: { type: "ephemeral" },
          system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
          tools: [...request.tools],
          messages: [...request.messages],
        },
        { signal },
      );
      stream.on("text", (delta) => onText(delta));
      return stream.finalMessage();
    },
  };
}
