import type { HarnessUsage } from "../harness.js";

/**
 * What a `codex exec --json` run printed, from its JSONL events (checked against Codex 0.166):
 * `thread.started` (with `thread_id`), `turn.started`, `item.*` (an `agent_message` item holds
 * the answer text, a `command_execution` item a command), `turn.completed` (with `usage`, the
 * thread's running total), `turn.failed` (with `error.message`) and `error` (with `message`;
 * "Reconnecting…" ones are retries, not failures).
 */
export interface CodexRun {
  threadId?: string;
  /** The last agent message: the answer. */
  lastMessage?: string;
  /** A `turn.completed` event was seen. */
  completed: boolean;
  /** `turn.failed`'s message, or the last `error` event's when the run ended without a turn. */
  failure?: string;
  /**
   * What bwrap said when it couldn't start Codex's command sandbox, so no command ran. Set only
   * when the run had commands and none succeeded.
   */
  sandboxFailure?: string;
  /** Each item as last printed: a command still running at the end is there too. */
  items: Record<string, unknown>[];
  usage: HarnessUsage;
}

/**
 * bwrap's own error, which is all a command prints when its sandbox can't start: the command
 * never runs, and its item has `exit_code` 1 and `status` "failed", as an ordinary failure has.
 */
const BWRAP_ERROR = /^bwrap: .*/;

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Parses the JSONL a run printed. Lines that aren't JSON events are skipped. */
export function parseCodexEvents(stdout: string): CodexRun {
  const run: CodexRun = { completed: false, items: [], usage: {} };
  const items = new Map<string, Record<string, unknown>>();
  let lastError: string | undefined;
  let commandSucceeded = false;
  let bwrapError: string | undefined;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let event: Record<string, unknown> | undefined;
    try {
      event = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (event === undefined) continue;
    const printed = record(event.item);
    if (printed !== undefined) items.set(text(printed.id) ?? line, printed);
    switch (event.type) {
      case "thread.started": {
        const id = text(event.thread_id);
        if (id !== undefined) run.threadId = id;
        break;
      }
      case "item.completed": {
        const item = record(event.item);
        const message = text(item?.text);
        if (item?.type === "agent_message" && message !== undefined) run.lastMessage = message;
        if (item?.type === "command_execution") {
          if (item.exit_code === 0) commandSucceeded = true;
          else bwrapError ??= BWRAP_ERROR.exec(text(item.aggregated_output) ?? "")?.[0];
        }
        break;
      }
      case "turn.completed": {
        run.completed = true;
        // The thread's running total, not the turn's, so the last one is the run's usage.
        run.usage = usageOf(record(event.usage) as CodexUsage | undefined);
        break;
      }
      case "turn.failed": {
        // No message: an empty report, which counts as generic, so stderr may explain it.
        run.failure = text(record(event.error)?.message) ?? "";
        break;
      }
      case "error": {
        const message = text(event.message);
        if (message !== undefined && !message.startsWith("Reconnecting")) lastError = message;
        break;
      }
      default:
        break;
    }
  }
  if (!run.completed && run.failure === undefined && lastError !== undefined) {
    run.failure = lastError;
  }
  run.items = [...items.values()];
  if (!commandSucceeded && bwrapError !== undefined) run.sandboxFailure = bwrapError;
  return run;
}

/**
 * Codex's `input_tokens` includes `cached_input_tokens` and `cache_write_input_tokens`, as the
 * Responses API's does. OpenAI bills each input token once: as ordinary input, a cache read or,
 * from GPT-5.6 on, a cache write (NIC-1613). Other harnesses report input without the cached
 * parts, and the cost estimate and usage line add those to it, so take them out here.
 */
function usageOf(usage: CodexUsage | undefined): HarnessUsage {
  const out: HarnessUsage = {};
  const cached =
    typeof usage?.cached_input_tokens === "number" ? Math.max(usage.cached_input_tokens, 0) : 0;
  const written =
    typeof usage?.cache_write_input_tokens === "number"
      ? Math.max(usage.cache_write_input_tokens, 0)
      : 0;
  if (typeof usage?.input_tokens === "number") {
    out.inputTokens = Math.max(usage.input_tokens - cached - written, 0);
  }
  if (typeof usage?.output_tokens === "number") out.outputTokens = usage.output_tokens;
  if (typeof usage?.cached_input_tokens === "number") {
    out.cacheReadTokens = usage.cached_input_tokens;
  }
  if (typeof usage?.cache_write_input_tokens === "number") {
    out.cacheWriteTokens = usage.cache_write_input_tokens;
  }
  return out;
}
