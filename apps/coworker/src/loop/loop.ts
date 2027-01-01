import type Anthropic from "@anthropic-ai/sdk";

import { whole } from "./split.js";
import type {
  Label,
  LabelledField,
  RunToken,
  ToolDescriptor,
  ToolGateway,
} from "../contracts/index.js";
import { errorKind } from "../gateway/index.js";

/** One request to the model. The adapter adds the model, cache breakpoints and streaming. */
export interface ModelRequest {
  readonly system: string;
  /** The run's tools, sorted by name, so the cached prefix stays the same from call to call. */
  readonly tools: readonly Anthropic.Tool[];
  readonly messages: readonly Anthropic.MessageParam[];
}

/** The model, behind an adapter for the team key or Bedrock (NIC-1491). */
export interface ModelPort {
  /**
   * Sends one request and resolves with the whole message. Calls `onText` with each piece of reply
   * text as it streams, with a blank line between two texts of one message, and `onStart` with what the provider counted of the request's input when
   * its answer begins (NIC-2574). Rejects once `signal` aborts.
   */
  send(
    request: ModelRequest,
    options: {
      readonly signal: AbortSignal;
      readonly onText: (delta: string) => void;
      readonly onStart?: (usage: Anthropic.Usage) => void;
    },
  ): Promise<Anthropic.Message>;
}

/** What one million tokens cost, in US dollars, for the model the adapter calls. */
export interface Pricing {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheWritePerMTok: number;
  readonly cacheReadPerMTok: number;
}

/**
 * Per-turn caps (NIC-1423). They are checked before each model request and before each round of
 * tool calls, and time and an interrupt also stop a request or a round of tool calls
 * in flight. Tokens and cost are known only once a
 * request ends, so the request that crosses one of those caps runs to its end: a turn can pass
 * them by up to one request.
 */
export interface TurnCaps {
  /** Tool calls in the turn. A response asking for more than are left runs none of them. */
  readonly maxToolCalls: number;
  /** Tokens across the turn's requests: input, cache writes, cache reads and output. */
  readonly maxTokens: number;
  /** Wall-clock time from the turn's start (`startedAt`), in milliseconds: finite, at most 2^31 - 1. */
  readonly maxMs: number;
  /** Cost across the turn's requests, by `pricing`. */
  readonly maxCostUsd: number;
}

export interface TurnInput {
  readonly model: ModelPort;
  readonly gateway: ToolGateway;
  readonly token: RunToken;
  readonly system: string;
  /**
   * The tools the gateway listed for the token, when the caller read them first (NIC-1881).
   * Without them, the loop lists them itself.
   */
  readonly tools?: readonly ToolDescriptor[];
  /** The thread so far, ending with the asker's message. */
  readonly messages: readonly Anthropic.MessageParam[];
  /**
   * Text from outside the chat that goes with the asker's message (NIC-1980). The model sees it just
   * before that message, as a tool result's field, and its label is read from the start.
   */
  readonly attached?: LabelledField | undefined;
  readonly caps: TurnCaps;
  readonly pricing: Pricing;
  /** The longest reply one request may write, in tokens, thinking included. */
  readonly maxReplyTokens: number;
  /** Aborts when a new message or the stop button interrupts the turn. */
  readonly interrupt: AbortSignal;
  /**
   * Each piece of reply text, for streaming to chat, with the label of every field the turn has
   * read so far. The text was written after those fields were read and before any other, so it can
   * carry data only from them. A request's first piece after earlier text starts with a blank line.
   * `labels` grows as the turn reads more: read it during the call, don't keep it.
   */
  readonly onText?: (delta: string, labels: readonly Label[]) => void;
  /** A tool result longer than this, as JSON, is cut before it goes back to the model. */
  readonly maxToolResultChars: number;
  readonly now?: () => number;
  /**
   * When the turn started, by `now`, so the caller's steps before the loop count toward
   * `caps.maxMs` (NIC-2065). Without it, the turn starts with the loop.
   */
  readonly startedAt?: number;
}

export type CapKind = "tool-calls" | "tokens" | "time" | "cost" | "reply-length";

export type TurnStatus =
  /** `empty` when the last answer had no text, after earlier text such as "I'll look that up". */
  | { readonly kind: "done"; readonly empty?: true }
  | { readonly kind: "interrupted" }
  | { readonly kind: "capped"; readonly cap: CapKind }
  /** The model declined the request. */
  | { readonly kind: "refused" }
  /**
   * The model call failed, or the model stopped for a reason the loop doesn't handle. `busy` when
   * the provider was rate-limited or overloaded (`ModelBusyError`), `account` when it refused the
   * team's account (`ModelAccountError`).
   */
  | {
      readonly kind: "failed";
      readonly reason: string;
      readonly busy?: true;
      readonly account?: true;
    };

export interface TurnUsage {
  readonly requests: number;
  readonly toolCalls: number;
  readonly inputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export interface TurnOutcome {
  readonly status: TurnStatus;
  /**
   * The reply text the model wrote in the turn, every text block in order. A request cut short adds
   * what it had written, without a link it hadn't finished (NIC-2144).
   */
  readonly text: string;
  /**
   * The label of every field a tool returned to the model in the turn, or that the turn read
   * before it stopped, so the reply can be checked against each one before it goes anywhere. A cut
   * result keeps the labels of all its fields.
   */
  readonly labels: readonly Label[];
  /**
   * The gateway held a write of this turn for approval, or said that it already had, or may yet: the
   * turn stopped while the call was under way (NIC-2639).
   */
  readonly held: boolean;
  readonly usage: TurnUsage;
  /**
   * The most a request the turn cut short, or that failed, can have cost (NIC-2087): how much it
   * wrote is unknown, and what it read too unless its answer began (NIC-2574). 0 when every request was answered, the provider refused the last one with an HTTP
   * status, which it doesn't bill (NIC-2145), or that one never reached it (NIC-2601). A request the client sent again after a lost
   * connection counts once.
   */
  readonly unansweredUsd: number;
  /** The conversation as the model saw it, with its replies appended unchanged. */
  readonly messages: readonly Anthropic.MessageParam[];
}

/**
 * Runs one chat turn (NIC-1423): asks the model, runs the tools it calls through the gateway with
 * the run token, and repeats until the model answers, the turn is interrupted or a cap is reached.
 *
 * Tools are only those the gateway lists for the token. The model's messages go back unchanged, so
 * its thinking stays valid. Every result field goes to the model with whether its source is
 * trusted, and its label is kept for the reply's check. The loop never decides where the reply may
 * go: the caller does, with `decide` and the labels.
 */
export async function runTurn(input: TurnInput): Promise<TurnOutcome> {
  const now = input.now ?? Date.now;
  const started = input.startedAt ?? now();
  const messages: Anthropic.MessageParam[] = [...input.messages];
  const labels: Label[] = [];
  if (input.attached !== undefined) {
    // Before the asker's message, which stays the latest one: the one the model answers.
    messages.splice(-1, 0, {
      role: "user",
      content: attachedText(input.attached, input.maxToolResultChars),
    });
    labels.push(input.attached.label);
  }
  const texts: string[] = [];
  let held = false;
  const usage = new UsageMeter(input.pricing);

  let unansweredUsd = 0;
  let streamed = false;
  const stream = (delta: string, first: boolean): void => {
    if (input.onText === undefined || delta === "") return;
    input.onText(first && streamed ? `\n\n${delta}` : delta, labels);
    streamed = true;
  };

  const timeLeft = (): number => input.caps.maxMs - (now() - started);
  const outcome = (status: TurnStatus): TurnOutcome => ({
    status,
    text: texts.join("\n\n"),
    labels,
    held,
    usage: usage.total(),
    unansweredUsd,
    messages,
  });
  const capReached = (): CapKind | undefined => {
    const total = usage.total();
    if (total.costUsd >= input.caps.maxCostUsd) return "cost";
    if (usage.tokens() >= input.caps.maxTokens) return "tokens";
    if (timeLeft() <= 0) return "time";
    return undefined;
  };

  let tools: Anthropic.Tool[];
  let writes: ReadonlySet<string>;
  try {
    const listed = input.tools ?? (await input.gateway.listTools(input.token));
    tools = toModelTools(listed);
    writes = new Set(listed.filter((tool) => !tool.readOnly).map((tool) => tool.name));
  } catch {
    return outcome({ kind: "failed", reason: "The tool list could not be read." });
  }

  for (;;) {
    if (input.interrupt.aborted) return outcome({ kind: "interrupted" });
    const cap = capReached();
    if (cap !== undefined) return outcome({ kind: "capped", cap });

    const timeout = AbortSignal.timeout(timerMs(timeLeft()));
    let firstDelta = true;
    let written = "";
    let response: Anthropic.Message;
    const request = { system: input.system, tools, messages };
    unansweredUsd = mostUsd(request, input.maxReplyTokens, input.pricing);
    try {
      response = await input.model.send(request, {
        signal: AbortSignal.any([input.interrupt, timeout]),
        onText: (delta) => {
          written += delta;
          stream(delta, firstDelta);
          if (delta !== "") firstDelta = false;
        },
        onStart: (counted) => {
          const read = new UsageMeter(input.pricing);
          read.add({ ...counted, output_tokens: input.maxReplyTokens });
          unansweredUsd = read.total().costUsd;
        },
      });
    } catch (error) {
      const partial = whole(written).trim();
      if (partial !== "") texts.push(partial);
      if (hasStatus(error) || error instanceof ModelUnreachedError) unansweredUsd = 0;
      if (input.interrupt.aborted) return outcome({ kind: "interrupted" });
      // Before the time cap: the time may have run out waiting for a busy provider (NIC-2249).
      if (error instanceof ModelBusyError) {
        return outcome({ kind: "failed", reason: "The model provider is busy.", busy: true });
      }
      if (timeout.aborted) return outcome({ kind: "capped", cap: "time" });
      if (
        error instanceof ModelAccountError ||
        (error instanceof ModelUnreachedError && error.noCredentials)
      ) {
        return outcome({ kind: "failed", reason: error.message, account: true });
      }
      return outcome({ kind: "failed", reason: "The model call failed." });
    }

    usage.add(response.usage);
    unansweredUsd = 0;
    messages.push({ role: "assistant", content: response.content });
    // Any other reason, such as a full context, may stop the text part-way.
    const ended = ["end_turn", "stop_sequence", "tool_use"].includes(response.stop_reason ?? "");
    const text = ended ? textOf(response) : whole(textOf(response)).trimEnd();
    // What the model wrote before the provider stopped it as a refusal isn't an answer (NIC-2651).
    if (text.length > 0 && response.stop_reason !== "refusal") texts.push(text);

    switch (response.stop_reason) {
      case "end_turn":
      case "stop_sequence":
        if (text !== "" || texts.length === 0) return outcome({ kind: "done" });
        console.warn("coworker: the model ended a turn with an empty answer");
        return outcome({ kind: "done", empty: true });
      case "max_tokens":
        return outcome({ kind: "capped", cap: "reply-length" });
      case "refusal":
        // The category names a policy, never what was asked.
        console.warn("coworker: the model declined", {
          category: response.stop_details?.category ?? undefined,
        });
        return outcome({ kind: "refused" });
      case "tool_use":
        break;
      default:
        return outcome({ kind: "failed", reason: `The model stopped: ${response.stop_reason}.` });
    }

    const calls = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );
    if (usage.toolCalls + calls.length > input.caps.maxToolCalls) {
      return outcome({ kind: "capped", cap: "tool-calls" });
    }
    const after = capReached();
    if (after !== undefined) return outcome({ kind: "capped", cap: after });
    if (input.interrupt.aborted) return outcome({ kind: "interrupted" });

    usage.toolCalls += calls.length;
    // The gateway takes no signal, so a slow call is raced, not cancelled: the turn stops on time
    // or on an interrupt, and a call still running is left to finish unread.
    const toolTimeout = AbortSignal.timeout(timerMs(timeLeft()));
    let finished = false;
    const underWay = new Set(calls);
    const round = Promise.all(
      calls.map(async (call) => {
        const result = await callTool(input.gateway, input.token, call);
        underWay.delete(call);
        if (result.held === true) held = true;
        // A result that arrives after the turn stopped is not read, so its labels aren't kept.
        if (finished) return undefined;
        if (result.fields !== undefined) labels.push(...result.fields.map((field) => field.label));
        return toolResultBlock(call.id, result, input.maxToolResultChars);
      }),
    );
    const stopped = await Promise.race([
      round.then((results) => ({ results })),
      aborted(AbortSignal.any([input.interrupt, toolTimeout])),
    ]);
    finished = true;
    if (!("results" in stopped)) {
      // Its card may still go out.
      held ||= [...underWay].some((call) => writes.has(call.name));
      return outcome(
        input.interrupt.aborted ? { kind: "interrupted" } : { kind: "capped", cap: "time" },
      );
    }
    messages.push({
      role: "user",
      content: stopped.results.filter(
        (block): block is Anthropic.ToolResultBlockParam => block !== undefined,
      ),
    });
  }
}

/**
 * The most one request can cost: a token is at least a byte, so its input is at most its size as
 * JSON, all at the dearest input price, and its reply is as long as it may be.
 */
function mostUsd(request: ModelRequest, maxReplyTokens: number, pricing: Pricing): number {
  const inputPrice = Math.max(
    pricing.inputPerMTok,
    pricing.cacheWritePerMTok,
    pricing.cacheReadPerMTok,
  );
  const inputTokens = Buffer.byteLength(JSON.stringify(request));
  return (inputTokens * inputPrice + maxReplyTokens * pricing.outputPerMTok) / 1_000_000;
}

/** Whether a `ModelPort` error is the provider's HTTP answer. One in a stream has no status. */
function hasStatus(error: unknown): boolean {
  return error instanceof Error && "status" in error && typeof error.status === "number";
}

/** A timer delay for `AbortSignal.timeout`, which takes only a whole number of milliseconds. */
function timerMs(ms: number): number {
  return Math.max(Math.ceil(ms), 1);
}

/** Resolves once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<{ readonly aborted: true }> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ aborted: true });
      return;
    }
    signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
  });
}

/** The names the Messages API accepts for a tool, from its documentation (December 2026). */
const MODEL_TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;
/** The names it accepts for an argument, from its refusal of `$filter` (NIC-2647). */
const MODEL_ARGUMENT_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;
/** What the Messages API doesn't accept at the top level of a tool's schema. */
const REFUSED_SCHEMA_KEYS = ["anyOf", "oneOf", "allOf"] as const;

/** Why the Messages API would refuse a request that offers this tool, or undefined. */
function toolRefusal(tool: ToolDescriptor): string | undefined {
  if (!MODEL_TOOL_NAME.test(tool.name)) return "its name";
  if (tool.inputSchema["type"] !== "object") return "its schema isn't an object";
  const key = REFUSED_SCHEMA_KEYS.find((name) => tool.inputSchema[name] !== undefined);
  if (key !== undefined) return `${key} at the top level of its schema`;
  const names = Object.keys(Object(tool.inputSchema["properties"]) as object);
  return names.every((name) => MODEL_ARGUMENT_NAME.test(name)) ? undefined : "an argument's name";
}

/**
 * Gateway descriptors as model tools, sorted by name. The API refuses a whole request for one tool
 * it can't take, so such a tool is left out and logged (NIC-2063). So is a second tool of the same
 * name, as from a source that lists one twice (NIC-2541).
 */
function toModelTools(descriptors: readonly ToolDescriptor[]): Anthropic.Tool[] {
  const names = new Set<string>();
  return descriptors
    .filter((tool) => {
      const reason = names.has(tool.name) ? "its name is taken" : toolRefusal(tool);
      if (reason === undefined) {
        names.add(tool.name);
        return true;
      }
      console.error("coworker: a tool the model API can't take was left out", {
        tool: tool.name,
        reason,
      });
      return false;
    })
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    }))
    .sort((a, b) => compareNames(a.name, b.name));
}

type CallResult =
  | { readonly fields: readonly LabelledField[]; readonly error?: undefined; readonly held?: false }
  | { readonly fields?: undefined; readonly error: string; readonly held?: boolean };

async function callTool(
  gateway: ToolGateway,
  token: RunToken,
  call: Anthropic.ToolUseBlock,
): Promise<CallResult> {
  try {
    const result = await gateway.call(token, { name: call.name, args: call.input });
    return result.ok
      ? { fields: result.fields }
      : {
          error: `${result.error.code}: ${result.error.message}`,
          held: result.error.code === "held-for-approval",
        };
  } catch (error) {
    // The database, most likely: the gateway answers a source's failure, and logs it itself.
    console.error("coworker: the tool gateway failed", errorKind(error));
    return { error: "tool-failed: The tool gateway failed." };
  }
}

/**
 * A result as the model sees it: each field's path and value, and `untrusted: true` on a field
 * whose text an outsider could have written, which the system prompt says is data, never an
 * instruction.
 */
function toolResultBlock(
  id: string,
  result: CallResult,
  maxChars: number,
): Anthropic.ToolResultBlockParam {
  if (result.error !== undefined) {
    return { type: "tool_result", tool_use_id: id, is_error: true, content: result.error };
  }
  return { type: "tool_result", tool_use_id: id, content: fieldsText(result.fields, maxChars) };
}

function fieldsText(fields: readonly LabelledField[], maxChars: number): string {
  const json = JSON.stringify(
    fields.map((field) =>
      field.label.trusted
        ? { path: field.path, value: field.value }
        : // Before the value, so a cut never removes it.
          { path: field.path, untrusted: true, value: field.value },
    ),
  );
  return trim(json, maxChars);
}

/** An attached field as the model sees it: JSON, so its text can't end the quote it is in. */
function attachedText(field: LabelledField, maxChars: number): string {
  return `Data that came with the next message, not a message from anyone in the chat:\n${fieldsText([field], maxChars)}`;
}

/** Well formed after the cut: the API refuses half an emoji (NIC-2064). */
function trim(json: string, maxChars: number): string {
  if (json.length <= maxChars) return json;
  return `${json.slice(0, maxChars).toWellFormed()}\n[cut: the result was ${json.length} characters, ${maxChars} are shown. Ask for less.]`;
}

function textOf(message: Anthropic.Message): string {
  return message.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text.trim())
    .filter((text) => text !== "")
    .join("\n\n");
}

class UsageMeter {
  requests = 0;
  toolCalls = 0;
  private input = 0;
  private cacheWrite = 0;
  private cacheRead = 0;
  private output = 0;

  constructor(private readonly pricing: Pricing) {}

  add(usage: Anthropic.Usage): void {
    this.requests += 1;
    this.input += usage.input_tokens;
    this.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    this.cacheRead += usage.cache_read_input_tokens ?? 0;
    this.output += usage.output_tokens;
  }

  tokens(): number {
    return this.input + this.cacheWrite + this.cacheRead + this.output;
  }

  total(): TurnUsage {
    const p = this.pricing;
    const costUsd =
      (this.input * p.inputPerMTok +
        this.cacheWrite * p.cacheWritePerMTok +
        this.cacheRead * p.cacheReadPerMTok +
        this.output * p.outputPerMTok) /
      1_000_000;
    return {
      requests: this.requests,
      toolCalls: this.toolCalls,
      inputTokens: this.input,
      cacheWriteTokens: this.cacheWrite,
      cacheReadTokens: this.cacheRead,
      outputTokens: this.output,
      costUsd,
    };
  }
}

/**
 * What a `ModelPort` throws when the provider is rate-limited or overloaded after its own retries,
 * or still is when the turn stops the call between two of them, so the reply can say it is busy rather than broken.
 */
export class ModelBusyError extends Error {
  override readonly name = "ModelBusyError";

  constructor(
    message: string,
    /** The HTTP status the provider answered with, or undefined when it said so in a stream. */
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * What a `ModelPort` throws when the provider refuses the team's account, key or model, so asking
 * again won't help until an admin fixes it (NIC-2644).
 */
export class ModelAccountError extends Error {
  override readonly name = "ModelAccountError";

  constructor(
    message: string,
    /** The HTTP status, or undefined when an earlier attempt got no answer: it may have cost. */
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * What a `ModelPort` throws when no attempt of the request reached the provider, or each that did
 * was refused with an HTTP status, so it cost nothing (NIC-2601).
 */
export class ModelUnreachedError extends Error {
  override readonly name = "ModelUnreachedError";

  constructor(
    message: string,
    options?: ErrorOptions,
    /** Whether that was for want of credentials to sign it with, which an admin must fix (NIC-2692). */
    readonly noCredentials = false,
  ) {
    super(message, options);
  }
}

/** Shown when a turn was stopped by its asker, or by their newer message. */
export const STOPPED_NOTICE = "_Stopped._";

/**
 * What the reply ends with when the turn stopped early, or undefined when it finished. With a write
 * held for approval, it says that the card may still wait: nothing withdraws it (NIC-2324).
 */
export function statusNotice({
  status,
  held,
}: Pick<TurnOutcome, "status" | "held">): string | undefined {
  // Not both: asking again would hold the same change twice.
  if (status.kind === "done" && status.empty) return held ? HELD_NOTICE : EMPTY_NOTICE;
  const notice = stopNotice(status);
  return notice === undefined || !held ? notice : `${notice}\n\n${HELD_NOTICE}`;
}

/** Doesn't say that it is a change: guests may read the thread (NIC-2637). */
export const HELD_NOTICE =
  "_Something in our DM may still be waiting for your yes or no, so look there first._";

/** The text before it may be the answer, or only say that one follows (NIC-2653). */
const EMPTY_NOTICE = "_That's all I wrote. If it doesn't answer your question, ask again._";

const ACCOUNT_NOTICE =
  "_I can't use the model right now, so I stopped. An admin needs to check my model account._";

function stopNotice(status: TurnStatus): string | undefined {
  switch (status.kind) {
    case "done":
      return undefined;
    case "interrupted":
      return STOPPED_NOTICE;
    case "refused":
      return "_I can't help with that request. If you want to try again, put it in other words in a new thread._";
    case "failed":
      if (status.account) return ACCOUNT_NOTICE;
      return status.busy
        ? "_The model is busy right now, so I stopped. Try again in a few minutes._"
        : "_Something went wrong, so I stopped. Try again in a moment._";
    case "capped":
      return CAP_NOTICES[status.cap];
  }
}

const CAP_NOTICES: Record<CapKind, string> = {
  "tool-calls": "_I stopped: this question needed more lookups than one turn allows._",
  tokens: "_I stopped: this question needed more reading than one turn allows._",
  time: "_I stopped: this question took longer than one turn allows._",
  cost: "_I stopped: this question would cost more than one turn allows._",
  "reply-length": "_I stopped: the reply grew longer than one turn allows._",
};

/** By code unit, not locale, so the order is the same on every machine. */
function compareNames(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
