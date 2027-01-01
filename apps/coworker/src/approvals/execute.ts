import { setTimeout } from "node:timers/promises";

import type { ChatAccount, PendingAction } from "../contracts/index.js";
import {
  EXCLUDED_TOOLS,
  errorKind,
  TeamTokenRefusedError,
  type McpConnection,
  type WriteAllowance,
} from "../gateway/index.js";
import type { PrincipalResult } from "../identity/index.js";
import type { ActionFailure, ActionOutcome } from "./runs.js";

/** What running an approved action needs (NIC-1898). */
export interface ActionRunnerDeps {
  /** `coworker.writes.allow` as deployed now, not as it was when the action was held. */
  readonly allow: readonly WriteAllowance[];
  /** `coworker.allowedTools` as deployed now. */
  readonly allowedTools: readonly string[];
  /** Who a chat account is now, by the rules a turn's asker is checked with (`resolvePrincipal`). */
  resolve(account: ChatAccount): Promise<PrincipalResult>;
  /**
   * Whether the account may still ask the coworker at all, as a turn's asker check (`admit`) reads
   * it: in the workspace the coworker is installed in, and not a guest.
   */
  admitted(account: ChatAccount): Promise<boolean>;
  /** Whether the kill switch is on. */
  paused(): Promise<boolean>;
  /** Whether an admin turned writes off for this source, or every write (NIC-1900). */
  writesOff(source: string): Promise<boolean>;
  /** Opens a write connection to each team source with a write token (`teamWriters`), by name. */
  readonly writers: ReadonlyMap<string, () => Promise<McpConnection>>;
  /** How long to wait when an error is the chat app's rate limit (`rateLimitMs`), or undefined. */
  readonly rateLimitMs?: (error: unknown) => number | undefined;
  /** Waits this many milliseconds; a test passes its own. */
  readonly wait?: (ms: number) => Promise<unknown>;
  /** Logs a failure's kind, never its message or the call's values. */
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/** The `_meta` key that carries an approved write's idempotency key: the action's id. */
export const IDEMPOTENCY_META_KEY = "idempotencyKey";

const SEPARATOR = "__";

/** The longest the checks wait for rate limits in all: `ACTION_RESERVE_MS` holds the rest. */
export const CHECK_WAIT_MS = 20_000;

/**
 * Runs a claimed approved action once (NIC-1898) and says how it ended; the caller records the
 * outcome (`ActionRuns.finish`). Nothing is sent unless every check holds, now, not as it held when
 * the action was held:
 *
 * - the kill switch is off, and writes aren't turned off for the tool's source (NIC-1900);
 * - `allowedTools` lists the tool, the gateway doesn't exclude it, and a `writes.allow` entry names
 *   it and lists the asker's Slack user id;
 * - the asker's chat account is still in the coworker's workspace and not a guest (`admitted`),
 *   and still resolves to the person who asked: not deactivated, with a confirmed email, on the
 *   people list;
 * - the tool's source has a write token.
 *
 * Then the stored call goes to the source over a connection that carries the write token, with the
 * action's id in `_meta` as its idempotency key, for a source that reads one. The outcome is a fixed
 * code: no text from the source's answer is kept or returned. Checks that meet the chat app's rate
 * limit all run again after it, for up to `CHECK_WAIT_MS` (NIC-2450); any other check that throws fails the action
 * as `check-failed`, a connection that can't be opened as `not-connected`, one that refuses the write token as `token-refused`, and a source that throws, times out or answers `isError` fails it as
 * `source-failed`; either is logged with the error's kind only.
 *
 * Not covered: a source that ignores the idempotency key and gets the call but doesn't answer in
 * time made the change, and the action reads `source-failed`.
 */
export async function runApprovedAction(
  action: PendingAction,
  deps: ActionRunnerDeps,
): Promise<ActionOutcome> {
  const log = deps.log ?? ((message, detail) => console.warn(message, detail));
  const failed = (failure: ActionFailure): ActionOutcome => ({ state: "failed", failure });
  if (action.state !== "approved") return failed("not-allowed");

  const { tool, principal } = action;
  const at = tool.indexOf(SEPARATOR);
  const source = at > 0 ? tool.slice(0, at) : "";
  const own = at > 0 ? tool.slice(at + SEPARATOR.length) : "";
  const listed =
    principal.chat.platform === "slack" &&
    source !== "" &&
    own !== "" &&
    deps.allowedTools.includes(tool) &&
    !EXCLUDED_TOOLS.includes(tool) &&
    deps.allow.some((entry) => entry.tool === tool && entry.people.includes(principal.chat.userId));

  const check = async (): Promise<ActionFailure | undefined> => {
    if (await deps.paused()) return "paused";
    if (!listed) return "not-allowed";
    if (await deps.writesOff(source)) return "writes-off";
    if (!(await deps.admitted(principal.chat))) return "not-allowed";
    const now = await deps.resolve(principal.chat);
    return now.ok && now.principal.personId === principal.personId ? undefined : "not-allowed";
  };
  const checkPatiently = async (leftMs: number): Promise<ActionFailure | undefined> => {
    try {
      return await check();
    } catch (error) {
      const waitMs = deps.rateLimitMs?.(error);
      if (waitMs === undefined || waitMs > leftMs) throw error;
      log("coworker: an approved write waits for a rate limit", {
        tool,
        actionId: action.id,
        waitMs,
      });
      await (deps.wait ?? setTimeout)(waitMs);
      return checkPatiently(leftMs - waitMs);
    }
  };

  try {
    const failure = await checkPatiently(CHECK_WAIT_MS);
    if (failure !== undefined) return failed(failure);
  } catch (error) {
    log("coworker: couldn't check an approved write's rule again", {
      tool,
      actionId: action.id,
      ...errorKind(error),
    });
    return failed("check-failed");
  }

  const connect = deps.writers.get(source);
  if (connect === undefined) return failed("no-write-token");

  let connection: McpConnection;
  try {
    connection = await connect();
  } catch (error) {
    log("coworker: couldn't connect to an approved write's source", {
      tool,
      actionId: action.id,
      ...errorKind(error),
    });
    return failed(error instanceof TeamTokenRefusedError ? "token-refused" : "not-connected");
  }
  try {
    const result = await connection.callTool(own, action.args, {
      [IDEMPOTENCY_META_KEY]: action.id,
    });
    if (result.isError === true) {
      log("coworker: an approved write's source answered with an error", {
        tool,
        actionId: action.id,
      });
      return failed("source-failed");
    }
    return { state: "done" };
  } catch (error) {
    log("coworker: an approved write's source failed", {
      tool,
      actionId: action.id,
      ...errorKind(error),
    });
    return failed(error instanceof TeamTokenRefusedError ? "token-refused" : "source-failed");
  } finally {
    await connection.close().catch(() => undefined);
  }
}
