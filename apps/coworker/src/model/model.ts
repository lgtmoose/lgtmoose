import { setTimeout as wait } from "node:timers/promises";

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";

import {
  ModelAccountError,
  ModelBusyError,
  ModelUnreachedError,
  type ModelPort,
} from "../loop/index.js";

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
 * stream starts, with backoff (`maxRetries`), and honours its `retry-after`. An error inside a
 * stream that has started, such as an overload, is not retried: the call fails. `createModel`
 * reports a throttle or overload that is still there as `ModelBusyError`.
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
 * - A failed call, other than one stopped by `signal`, is logged with its status and error type.
 * - A call stopped by `signal` while the client waits to retry a 429, 503 or 529 is one too: no request
 *   was running, so it is logged and throws `ModelBusyError` (NIC-2249), without a status when an
 *   earlier attempt got no answer, as that one may have been billed.
 * - A request the provider still rate-limits (429) or has no capacity for (503, 529, or an
 *   `overloaded_error` in the stream) after the client's retries throws `ModelBusyError`; other
 *   errors are thrown as they are. Either has a numeric `status` only when the provider answered
 *   the request with that HTTP status and no stream.
 * - A request the provider refuses for the team's account, key or model, a spending limit it has
 *   reached included, throws `ModelAccountError` (NIC-2644).
 * - A request whose last attempt couldn't connect, and of which no other attempt went unanswered,
 *   throws `ModelUnreachedError`: it can't have been billed (NIC-2601). So does one that
 *   couldn't be signed, as no AWS credentials were found, which the error and the log say (NIC-2692).
 */
export function createModel(
  client: MessagesClient,
  settings: ModelSettings,
  log: (message: string, detail: Readonly<Record<string, unknown>>) => void = (message, detail) =>
    console.warn(message, detail),
): ModelPort {
  return {
    async send(request, { signal, onText, onStart }) {
      // The status of a busy answer the client may wait to retry; none once it tries again.
      let refused: number | undefined;
      // Whether an attempt got no answer: the provider may have run it, and billed it.
      let unanswered = false;
      // Whether the last attempt never reached the provider.
      let unreached = false;
      // Whether that was because the Bedrock client found no AWS credentials.
      let noCredentials = false;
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
        {
          signal,
          middleware: [
            async (attempt, next) => {
              refused = undefined;
              unreached = false;
              const response = await next(attempt).catch((error: unknown) => {
                noCredentials = foundNoCredentials(error);
                if (noCredentials || neverConnected(error)) unreached = true;
                else unanswered = true;
                throw error;
              });
              if (BUSY_STATUSES.has(response.status)) refused = response.status;
              if (response.status !== 429) return response;
              // Without its whole body, soon, it is retried as any other.
              const text = await Promise.race([
                response.text().catch(() => ""),
                wait(BODY_WAIT_MS, "", { ref: false }),
              ]);
              const headers = new Headers(response.headers);
              if (SPEND_LIMIT_CODES.has(spendCode(text))) {
                // Waiting to retry it can't help, and would end as a busy provider (NIC-2644).
                refused = undefined;
                headers.set("x-should-retry", "false");
              }
              return new Response(text, { status: response.status, headers });
            },
          ],
        },
      );
      let sent = "";
      stream.on("text", (delta, block) => {
        // `block` is the text block so far. Its first words start a paragraph (NIC-2652).
        const starts = block.slice(0, block.length - delta.length).trim() === "";
        const words = starts ? delta.trimStart() : delta;
        if (words === "") return;
        const blank = "\n\n".slice(/\n{0,2}$/.exec(sent)?.[0].length);
        onText(starts && sent !== "" ? blank + words : words);
        sent = (sent + words).slice(-2);
      });
      stream.on("streamEvent", (event) => {
        if (event.type === "message_start") onStart?.(event.message.usage);
      });
      try {
        return await stream.finalMessage();
      } catch (error) {
        if (signal.aborted && refused !== undefined) {
          log("coworker: the model call stopped while waiting to retry", { status: refused });
          const status = unanswered ? undefined : refused;
          throw new ModelBusyError("The model provider is busy.", status, { cause: error });
        }
        // Logged with its status and type, never its message, so a revoked key or a refused
        // request can be told apart in the worker's log (NIC-1678). A stop or time cap isn't.
        if (!signal.aborted) {
          const reason = noCredentials ? { reason: "no AWS credentials found" } : {};
          log("coworker: the model call failed", { ...errorKind(error), ...reason });
        }
        if (unreached && !unanswered) {
          const message = noCredentials
            ? "The worker found no AWS credentials."
            : "The model provider can't be reached.";
          throw new ModelUnreachedError(message, { cause: error }, noCredentials);
        }
        const refusal = accountRefusal(error);
        if (refusal !== undefined) {
          const status = unanswered ? undefined : refusal.status;
          throw new ModelAccountError(refusal.reason, status, { cause: error });
        }
        if (isBusy(error)) {
          const { status } = error as { status?: number };
          throw new ModelBusyError("The model provider is busy.", status, { cause: error });
        }
        throw error;
      }
    },
  };
}

/** Spending limits the Anthropic API reports as a 429, which lasts until an admin or a new month. */
const SPEND_LIMIT_CODES = new Set(["contract_spend_limit_reached", "enforced_spend_limit_reached"]);
/** How long a 429's body may take to say that it is a spending limit. */
const BODY_WAIT_MS = 1000;

/** The `error_code` of an error answer, or "" when it has none. */
function spendCode(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { details?: { error_code?: unknown } } };
    const code = body.error?.details?.error_code;
    return typeof code === "string" ? code : "";
  } catch {
    return "";
  }
}

/** How the Messages API words an empty prepaid balance: a 400 that nothing else tells apart. */
const NO_CREDIT = /credit balance is too low/i;
/** How it words a spending limit the team set itself, also a 400 (NIC-2706). */
const OWN_LIMIT = /reached your specified (workspace )?API usage limits/i;
const SPENDING_LIMIT = "The model provider's spending limit is reached.";
const ACCOUNT_REASONS = new Map([
  [401, "The model provider refused the key."],
  [402, "The model provider refused the call for billing."],
  [403, "The model provider doesn't allow the call."],
  [404, "The model provider doesn't know the model."],
]);

/** Why the provider refused the team's account, or undefined for any other error. Read by shape. */
function accountRefusal(
  error: unknown,
): { readonly status: number; readonly reason: string } | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { status, errorCode } = error as { status?: unknown; errorCode?: unknown };
  if (typeof status !== "number") return undefined;
  if (typeof errorCode === "string" && SPEND_LIMIT_CODES.has(errorCode)) {
    return { status, reason: SPENDING_LIMIT };
  }
  const message = status === 400 && error instanceof Error ? error.message : "";
  if (OWN_LIMIT.test(message)) return { status, reason: SPENDING_LIMIT };
  const noCredit = NO_CREDIT.test(message);
  const reason = ACCOUNT_REASONS.get(noCredit ? 402 : status);
  return reason === undefined ? undefined : { status, reason };
}

/** Bedrock answers 503, too, when it has no capacity (NIC-2691). */
const BUSY_STATUSES = new Set([429, 503, 529]);
const BUSY_TYPES = new Set(["rate_limit_error", "overloaded_error"]);

/**
 * A rate limit or an overload, from the Anthropic or the Bedrock client. Read by shape, since the
 * two SDKs each have their own error classes: the HTTP status, or the error type in a stream.
 */
function isBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, type } = error as { status?: unknown; type?: unknown };
  return (
    (typeof status === "number" && BUSY_STATUSES.has(status)) ||
    (typeof type === "string" && BUSY_TYPES.has(type))
  );
}

/**
 * Whether the Bedrock client found no credentials to sign the request with, so nothing was sent. Only
 * its message tells this from a request that got no answer.
 */
function foundNoCredentials(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Failed to resolve AWS credentials");
}

/**
 * Whether an attempt failed before its connection opened, so nothing was sent: the name lookup or
 * the connect itself failed, at every address when the host has several. A code alone doesn't say
 * so: an open connection can fail with `EHOSTUNREACH` too. Reads the causes.
 */
function neverConnected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof AggregateError) return error.errors.every(neverConnected);
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  return (
    syscall === "connect" ||
    syscall === "getaddrinfo" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    neverConnected(error.cause)
  );
}

/** An error's class name, HTTP status and error type when it has them; never its message. */
function errorKind(error: unknown): Readonly<Record<string, unknown>> {
  if (typeof error !== "object" || error === null) return { error: typeof error };
  const { status, type } = error as { status?: unknown; type?: unknown };
  return {
    error: error instanceof Error ? error.name : "unknown",
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof type === "string" ? { type } : {}),
  };
}
