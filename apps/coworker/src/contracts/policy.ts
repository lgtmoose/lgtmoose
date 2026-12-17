import type { Label, Source } from "./label.js";
import type { Principal, WorkspaceRef } from "./principal.js";

/**
 * One person who can read a thread, as the audience check resolved them before `decide` runs
 * (NIC-1426), so `decide` needs no I/O.
 */
export interface AudienceMember {
  readonly personId: string;
  /** The workspace their chat account is in: another one for a Slack Connect user. */
  readonly workspace: WorkspaceRef;
  /**
   * A guest of their workspace (a Slack single- or multi-channel guest, a Teams guest). A guest is
   * not staff, so they never count as a reader of data labelled for the whole workspace.
   */
  readonly guest: boolean;
  /**
   * Of the `source-access` resources in the turn's labels, the ones this person may read. A
   * resource that isn't listed is one they may not read.
   */
  readonly readableResources: readonly string[];
}

/**
 * Where data may go (NIC-1436). M1 has three sinks: a reply in the thread, a DM to the asker, and
 * a link in either. M2 adds a write: a call to a tool that changes something in its source
 * (NIC-1437). Partake writes come in M3 (NIC-1494).
 */
export type Sink =
  | {
      readonly kind: "thread-reply";
      readonly channelId: string;
      readonly threadId: string;
      /** Everyone who can read the thread. */
      readonly audience: readonly AudienceMember[];
    }
  | { readonly kind: "dm"; readonly personId: string }
  | { readonly kind: "link"; readonly host: string; readonly within: "thread-reply" | "dm" }
  /**
   * A write. This names only the tool, not where its data lands or who can read it there: the
   * write rule (NIC-1890) decides every write, including one whose arguments come from no tool
   * field, and how the fields it carries and their approvers combine. A field that change needs
   * comes in its own pull request.
   */
  | {
      readonly kind: "write";
      /** The source the write goes to, as its tools are prefixed: `linear`, `github`. */
      readonly source: Source;
      /** The tool's gateway name, `<source>__<tool>`. */
      readonly tool: string;
      /**
       * The write may delete or overwrite something it can't restore. True unless the source marks
       * the tool `destructiveHint: false`, as MCP's hint defaults to true; a custom source's hint
       * is its own claim, so a rule may treat its writes as destructive whatever it says.
       */
      readonly destructive: boolean;
    };

/** What may happen: go ahead, ask these people first, or don't. */
export type Decision =
  | { readonly outcome: "run" }
  | { readonly outcome: "ask"; readonly approvers: readonly string[]; readonly reason: string }
  | { readonly outcome: "refuse"; readonly reason: string };

/**
 * The policy: plain code, the same answer for the same inputs, never a model's or a lesson's.
 * NIC-1436 implements it; this is the shape every caller uses.
 */
export type Decide = (sink: Sink, label: Label, principal: Principal) => Decision;
