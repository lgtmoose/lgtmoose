import type { Label } from "./label.js";
import type { Principal } from "./principal.js";

/**
 * A turn's permission to call tools (NIC-1425). Issued when the turn starts, it names the run and
 * the asker, lists the tools the turn may call and expires with the turn. The model never sees it.
 */
export interface RunToken {
  readonly runId: string;
  readonly principal: Principal;
  readonly allowedTools: readonly string[];
  /** ISO-8601. A call after this is refused. */
  readonly expiresAt: string;
  /** The chat thread the turn was asked in (NIC-1896). Unset for a run issued without one. */
  readonly place?: RunPlace;
}

/** A chat thread: the channel, and the id of the thread's first message. */
export interface RunPlace {
  readonly channelId: string;
  readonly threadId: string;
}

export interface ToolDescriptor {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the arguments. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

export interface ToolCall {
  readonly name: string;
  readonly args: unknown;
}

/** One field of a result, with the label the gateway gave it. `path` is a JSON pointer. */
export interface LabelledField {
  readonly path: string;
  readonly value: unknown;
  readonly label: Label;
}

export type ToolErrorCode =
  /** The token is missing, expired or another run's. */
  | "token-invalid"
  /** The tool isn't on the token's list, or is excluded by name. */
  | "tool-not-allowed"
  /** The arguments don't match the tool's `inputSchema`. Nothing was sent to the source. */
  | "invalid-arguments"
  /** The source answered with an error. */
  | "tool-failed"
  /**
   * The tool changes something, so the gateway stored the call as a pending action and sent
   * nothing to the source. It runs only once a person approves it (NIC-1437); the error's
   * `actionId` names it. Whether a repeated call gets the action already held is the gateway's
   * (NIC-1890), and how the loop answers the model is the continuation's (NIC-1892).
   */
  | "held-for-approval";

export type ToolResult =
  | { readonly ok: true; readonly fields: readonly LabelledField[] }
  | {
      readonly ok: false;
      readonly error:
        | {
            readonly code: Exclude<ToolErrorCode, "held-for-approval">;
            readonly message: string;
          }
        | {
            readonly code: "held-for-approval";
            readonly message: string;
            /** The pending action the gateway stored. */
            readonly actionId: string;
          };
    };

/**
 * Every tool call goes through the gateway: it checks the token, calls the source with the right
 * credential, labels each field and writes the audit log.
 */
export interface ToolGateway {
  listTools(token: RunToken): Promise<readonly ToolDescriptor[]>;
  call(token: RunToken, call: ToolCall): Promise<ToolResult>;
}
