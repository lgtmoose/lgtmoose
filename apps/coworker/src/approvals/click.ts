import type { ChatAccount } from "../contracts/index.js";
import { decidedCard, type CardMessage } from "./card.js";
import type { ActionDecisions, DecisionResult } from "./decide.js";
import type { ActionUndos, UndoRequest, UndoResult } from "./undo.js";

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
      return replace(result.action, state === "pending" ? "approved" : state, result.failure);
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
  failure?: Parameters<typeof decidedCard>[2],
): ClickAnswer {
  return { kind: "replace", message: decidedCard(action, outcome, failure) };
}

/** A click on a done write's Undo button, read from a signed request (NIC-1912). */
export interface UndoClick {
  /** The write to undo. */
  readonly actionId: string;
  readonly by: ChatAccount;
}

export interface UndoClickDeps {
  readonly undos: ActionUndos;
  /** The undo tool each write names in `writes.allow` as deployed now (`undoToolOf`). */
  readonly undoTool: UndoRequest["undoTool"];
  /** `coworker.writes.undoMinutes` as deployed now. */
  readonly undoMinutes: number;
  readonly now: () => Date;
  /** Sends the answer for this click (Slack's `response_url`). */
  readonly respond: (answer: ClickAnswer) => Promise<void>;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/**
 * Stores the undo of a done write from a click on its Undo button (NIC-1912), then answers. An
 * undo stored by this click replaces the message with the undo's card, approved and not yet run,
 * with no buttons; one stored by an earlier click shows how it stands now: approved, done, or failed and
 * why. A click by someone who isn't the asker, too late, on a write
 * that can't be undone or that isn't stored tells only the clicker, and leaves the message. If the
 * answer can't be sent, that is logged and the undo stands: a second click finds it stored. If the
 * undo can't be stored, the error is thrown.
 */
export async function handleUndoClick(click: UndoClick, deps: UndoClickDeps): Promise<UndoResult> {
  const result = await deps.undos.undo({
    ...click,
    undoTool: deps.undoTool,
    undoMinutes: deps.undoMinutes,
    now: deps.now(),
  });
  try {
    await deps.respond(undoAnswerFor(result));
  } catch (error) {
    (deps.log ?? console.warn)("coworker: couldn't answer an undo click", {
      result: result.kind,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
  return result;
}

export function undoAnswerFor(result: UndoResult): ClickAnswer {
  switch (result.kind) {
    case "held":
      return replace(result.undo, "approved");
    case "already-held": {
      // An undo is stored approved, then runs: a later click shows how far it got.
      const state = result.undo.state;
      return replace(result.undo, state === "pending" ? "approved" : state, result.failure);
    }
    case "too-late":
      return {
        kind: "tell-clicker",
        text: "Too late: the time to undo this change has passed. Pressing this now sent nothing.",
      };
    case "not-undoable":
      return {
        kind: "tell-clicker",
        text: "This change can't be undone now. Nothing was sent.",
      };
    case "not-asker":
      return { kind: "tell-clicker", text: "Only the person who asked can undo this change." };
    case "not-found":
      return { kind: "tell-clicker", text: "I can't find this change. Nothing was undone." };
  }
}
