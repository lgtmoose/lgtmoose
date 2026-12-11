import type { Label } from "./label.js";
import type { Principal } from "./principal.js";

/**
 * Where data may go (NIC-1436). M1 has three sinks: a reply in the thread, a DM to the asker, and
 * a link in either. Write sinks come with M2 (NIC-1437) and M3 (NIC-1494).
 */
export type Sink =
  | {
      readonly kind: "thread-reply";
      readonly channelId: string;
      readonly threadId: string;
      /** Everyone who can read the thread, by person id (NIC-1426). */
      readonly audience: readonly string[];
    }
  | { readonly kind: "dm"; readonly personId: string }
  | { readonly kind: "link"; readonly host: string; readonly within: "thread-reply" | "dm" };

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
