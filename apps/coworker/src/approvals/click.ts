import type { ChatAccount } from "../contracts/index.js";
import { decidedCard, type CardMessage } from "./card.js";
import type { ActionDecisions, DecisionResult } from "./decide.js";

/** A click on an approval card's approve or deny button, read from a signed request. */
export interface ApprovalClick {
  readonly actionId: string;
  readonly revision: number;
  readonly decision: "approved" | "denied";
  readonly by: ChatAccount;
}

/**
 * What the click's answer does to the card: replace it, for everyone who sees it, or tell only
 * the person who clicked and leave the card as it is.
 */
export type ClickAnswer =
  | { readonly kind: "replace"; readonly message: CardMessage }
  | { readonly kind: "tell-clicker"; readonly text: string };

export interface ApprovalClickDeps {
  readonly decisions: ActionDecisions;
  readonly now: () => Date;
  /** Sends the answer for this click (Slack's `response_url`). */
  readonly respond: (answer: ClickAnswer) => Promise<void>;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/**
 * Decides a held write from a card click (NIC-1891), then answers. A decided, already decided or
 * expired action replaces the card with its outcome and no buttons. A click by someone who may
 * not decide, on an old revision or on an action that isn't stored tells only the clicker, and
 * leaves the card. If the answer can't be sent, that is logged and the decision stands: a second
 * click finds it already decided. If the decision can't be stored, the error is thrown.
 */
export async function handleApprovalClick(
  click: ApprovalClick,
  deps: ApprovalClickDeps,
): Promise<DecisionResult> {
  const result = await deps.decisions.decide({ ...click, now: deps.now() });
  try {
    await deps.respond(answerFor(result));
  } catch (error) {
    (deps.log ?? console.warn)("coworker: couldn't answer an approval click", {
      result: result.kind,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
  return result;
}

export function answerFor(result: DecisionResult): ClickAnswer {
  switch (result.kind) {
    case "decided":
      return replace(result.action, result.action.state === "denied" ? "denied" : "approved");
    case "already-decided": {
      // `decide` returns `already-decided` only for an action that isn't `pending`.
      const state = result.action.state;
      return replace(result.action, state === "pending" ? "approved" : state);
    }
    case "expired":
      return replace(result.action, "expired");
    case "stale":
      return {
        kind: "tell-clicker",
        text: "This card is out of date: the change was edited since. Nothing was decided.",
      };
    case "not-approver":
      return { kind: "tell-clicker", text: "Only the person who asked can decide this change." };
    case "not-found":
      return { kind: "tell-clicker", text: "I can't find this change. Nothing was decided." };
  }
}

function replace(
  action: Parameters<typeof decidedCard>[0],
  outcome: Parameters<typeof decidedCard>[1],
): ClickAnswer {
  return { kind: "replace", message: decidedCard(action, outcome) };
}
