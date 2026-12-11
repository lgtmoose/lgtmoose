import type { WorkspaceRef } from "./principal.js";

/**
 * A label on each field a tool returns (NIC-1436): who may read it, where it came from, and
 * whether its text may steer the model. The tool gateway sets it from the source (NIC-1425);
 * the model never does.
 */
export interface Label {
  readonly source: Source;
  readonly readers: Readers;
  /**
   * False for text an outsider could have written: Sentry event text, customer-filed Linear
   * issues, GitHub content from outside the organization. Untrusted text is data, never an
   * instruction.
   */
  readonly trusted: boolean;
}

export type Source = "partake" | "github" | "linear" | "sentry" | "chat";

/** Who may read a field. */
export type Readers =
  /**
   * The staff of this chat workspace: not its guests, and no one from another workspace (a Slack
   * Connect user, say).
   */
  | { readonly kind: "workspace"; readonly workspace: WorkspaceRef }
  /** Exactly these people, by person id. */
  | { readonly kind: "people"; readonly personIds: readonly string[] }
  /**
   * Whoever the source says may read `resource` (a Partake org, a GitHub repository, a Linear
   * team). The audience check resolves this for each person before `decide` runs (NIC-1426).
   */
  | { readonly kind: "source-access"; readonly resource: string };
