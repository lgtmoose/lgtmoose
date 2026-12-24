import { isProtectedCategory, type Judgement } from "@lgtmoose/core";
import { codeSpan, paragraphs } from "@lgtmoose/summary";
import { declineRefusal, type AuthorDecline } from "./author-decline.js";
import {
  authorNeverClears,
  authorWithoutWriteAccess,
  needsTrustedResolver,
  resolutionHeld,
  withHint,
  type HeldReason,
  type Permission,
} from "./thread-policy.js";

/**
 * The reply judge's policy (NIC-833): what LGTMoose does about a person's reply on one of its
 * findings' review threads, given the judge's answer. The judge is a model reading untrusted
 * text, so its answer only classifies; this code decides, and the rules that keep a merge
 * held are the same as for resolving a thread by hand (`thread-policy.ts`):
 *
 * - fixed: resolved only when the judge read the code at head and found the problem gone, and
 *   the finding's file changed since it was raised (so a reply alone can't clear it). Not
 *   fixed: one reply naming the line where it still is.
 * - declined: accepted (the finding declined, its thread resolved, and a learning proposed if
 *   the judge saw a general rule) when the person may decline it: anyone for a should_fix or
 *   nit, someone other than the PR's author with write access for a blocking or protected one.
 *   Otherwise one reply saying who can.
 * - disputed: re-checked by the judge. Still valid: one reply with the evidence, and never a
 *   second on the same finding. Wrong: a should_fix or nit is closed as disputed; a blocking or
 *   protected one stays open with one reply, since the judge's word alone never clears it.
 * - question: one short answer.
 * - other, or no judgement: nothing.
 *
 * At most one reply per finding per run: only its latest pending reply is judged.
 */

/** Marks our replies on GitHub, so they're never read as commands or judged as replies. */
export const JUDGE_REPLY_MARKER = "<!-- lgtmoose:reply -->";

/** The most replies judged in one run, unless the deploy config says otherwise. */
export const DEFAULT_MAX_REPLY_JUDGEMENTS = 10;

/** Runs that may fail to judge a reply before it's left alone. */
export const MAX_JUDGE_ATTEMPTS = 3;

/** What we reply when the PR's author declines a finding they can't (NIC-1203). */
function authorHeldReply(ruleCategory: string, check: AuthorDecline | undefined): string {
  if (authorNeverClears(ruleCategory)) {
    return "This finding is in a protected category, so the pull request's author can't decline it. Someone else with write access can resolve this thread.";
  }
  return withHint(
    "This finding holds the merge, so the pull request's author can't decline it. Someone else with write access can resolve this thread.",
    check === undefined ? undefined : declineRefusal(check),
  );
}

/** What we reply when a decline doesn't count, by why. */
function declineHeldReply(
  held: HeldReason,
  ruleCategory: string,
  check: AuthorDecline | undefined,
): string {
  if (held === "author") return authorHeldReply(ruleCategory, check);
  if (held === "author_without_write_access") {
    return `This finding holds the merge. ${authorWithoutWriteAccess(ruleCategory, "decline")}`;
  }
  return "This finding holds the merge, so only someone with write access can decline it.";
}

/**
 * Who may clear a finding that holds the merge, for a reply that leaves it open: someone other
 * than the author, or the author too when the repository lists them (NIC-1203). Either way,
 * only with write access.
 */
function whoMayClear(ruleCategory: string, check: AuthorDecline | undefined): string {
  if (authorNeverClears(ruleCategory)) {
    return "It's in a protected category, so it still counts until someone other than the pull request's author, with write access, resolves this thread.";
  }
  if (check?.allowed === true) {
    return "It holds the merge, so it still counts until someone with write access resolves this thread. The repository lists the pull request's author in `decline.blocking_by`, so they may too, with write access.";
  }
  return withHint(
    "It holds the merge, so it still counts until someone other than the pull request's author, with write access, resolves this thread.",
    check === undefined ? undefined : declineRefusal(check),
  );
}

/**
 * What a pending row asks for: a reply for the judge, or an `explain` for the explainer,
 * answered in the finding's thread (`explain`) or on the PR (`explain_pr`).
 */
export type PendingKind = "reply" | "explain" | "explain_pr";

/** A reply waiting for the judge, or an `explain` waiting for the explainer (`pending_replies`). */
export interface PendingReply {
  id: string;
  findingId: string;
  /** The comment's ID: a review comment, or for `explain_pr` an issue comment. */
  commentId: number;
  author: string;
  /** Redacted before it was stored; untrusted. */
  body: string;
  attempts: number;
  /** Left out: a reply. */
  kind?: PendingKind;
}

/** `pending_replies`. */
export interface ReplyStore {
  /**
   * Records a reply on one of our findings' threads, or an `explain` (`kind`); false when that
   * comment is already recorded (a redelivery). `pullRequest` is the repo (owner/name) and
   * number.
   */
  add(input: {
    repo: string;
    prNumber: number;
    findingId: string;
    commentId: number;
    author: string;
    body: string;
    kind?: PendingKind;
  }): Promise<boolean>;
  /** Whether that comment is recorded already, whatever became of it (NIC-2278). */
  recorded?(commentId: number): Promise<boolean>;
  /**
   * Claims the PR's pending replies to judge (with `explain`: its pending `explain`s, of either
   * kind) for the run `runId` (NIC-1210), oldest first, at most `limit`, and returns them. It
   * claims those unclaimed, claimed by a run that has ended, or claimed by this run (so a retried
   * prepare gets its own back), and none on a finding another run holds one on. Takes of one PR
   * run one at a time: two runs never both take one, nor answer one finding at once. Only each
   * finding's latest counts: older ones on the same finding are marked skipped here.
   */
  take(
    pull: { pullRequestId: string; runId: string },
    limit: number,
    what?: "reply" | "explain",
  ): Promise<PendingReply[]>;
  /**
   * The findings with a pending reply that another run, not yet ended, has taken and not
   * answered (NIC-1210). For a run's recheck to leave alone while that run's judge answers.
   */
  held?(pull: { pullRequestId: string; runId: string }): Promise<string[]>;
  /**
   * Marks replies judged (acted on) or skipped, those still pending. With `runId`, only those
   * that run still holds (NIC-1210): one another run took since is that run's to mark.
   */
  finish(ids: readonly string[], status: "judged" | "skipped", runId?: string): Promise<void>;
  /**
   * Of the replies and explains with these comment IDs, those still pending and held by `runId`
   * (NIC-1210): what the run may still act on. One another run took since (this run was stopped
   * while its post still ran, or its claim lapsed) is that run's to answer.
   */
  stillHeld?(runId: string, commentIds: readonly number[]): Promise<Set<number>>;
  /**
   * Counts a failed judging; a reply past `MAX_JUDGE_ATTEMPTS` is skipped. With `runId`, only
   * those that run still holds, as for `finish`.
   */
  failed(ids: readonly string[], runId?: string): Promise<void>;
  /**
   * Frees what the run (by its ID, or its execution's ARN) took and left unanswered, for another
   * run to take (NIC-1210). Called once the run's post has ended, or its execution failed: until
   * then its retries may still answer them.
   */
  release?(run: { runId: string } | { executionArn: string }): Promise<void>;
}

/** Our finding a reply is about, as the policy reads it. */
export interface RepliedFinding {
  severity: "blocking" | "should_fix" | "nit";
  ruleCategory: string;
  path: string;
  status: string;
}

export interface ReplyContext {
  finding: RepliedFinding;
  /** The reply's author, from GitHub. */
  author: string;
  /** The PR's author, from GitHub. */
  prAuthor: string;
  /**
   * Whether the PR's author may decline a blocking finding on it (`decline.blocking_by`,
   * NIC-1203), checked live from GitHub when asked (`authorMayDeclineBlocking`). Left out,
   * nobody.
   */
  authorDecline?: () => Promise<AuthorDecline>;
  /** The finding's file changed between the commit it was raised at and head (from git). */
  fileChanged: boolean;
  /** We already answered a dispute on this finding. */
  disputeAnswered: boolean;
  permission: (login: string) => Promise<Permission>;
  /**
   * The App's slug: a decline the judge saw no rule in offers `@<slug> remember` (NIC-1081).
   * Left out, no offer.
   */
  slug?: string;
}

/** The offer on a decline with no rule in it: one line, never for a protected category. */
export function rememberOffer(slug: string): string {
  return `Declined. Reply \`@${slug} remember\` in this thread to stop raising findings like this in this repository.`;
}

/** What to do about one reply. */
export interface ReplyAction {
  /** The finding's new status; undefined leaves it as it is. */
  status?: "fixed" | "declined" | "disputed";
  /** Resolve the finding's thread on GitHub. */
  resolveThread: boolean;
  /** One reply in the thread (Markdown, already escaped, without our marker). */
  reply?: string;
  /** The event the reply is recorded as. */
  replyEvent?: "replied" | "dispute_answered";
  /** A learning to propose, as the person's (it goes through the learnings policy). */
  learning?: string;
  /** A decline that didn't count, and why (NIC-1202: the finding's reason it can't close yet). */
  declineHeld?: HeldReason;
  /** For the log. */
  reason: string;
}

const where = (path: string, line: number | undefined) =>
  line === undefined ? codeSpan(path) : `${codeSpan(path)} line ${line}`;

const said = (text: string | undefined) =>
  text === undefined || text.trim() === "" ? "" : `\n\n${paragraphs(text)}`;

/** Decides what to do about one reply from its judgement. Never throws on model output. */
export async function decideReply(
  judgement: Judgement | undefined,
  context: ReplyContext,
): Promise<ReplyAction> {
  const { finding } = context;
  if (finding.status !== "open" && finding.status !== "outdated") {
    return { resolveThread: false, reason: `the finding is already ${finding.status}` };
  }
  if (judgement === undefined) return { resolveThread: false, reason: "no judgement" };
  const guarded = needsTrustedResolver(finding);
  switch (judgement.kind) {
    case "fixed": {
      if (judgement.fixed_at_head === true && context.fileChanged) {
        return { status: "fixed", resolveThread: true, reason: "fixed at head" };
      }
      if (judgement.fixed_at_head === true) {
        // The judge says it's gone, but the file is as it was when the finding was raised: a
        // claim in the reply isn't enough.
        return {
          resolveThread: false,
          reply: `${codeSpan(finding.path)} hasn't changed since this was raised, so it still counts. Push the fix and it's checked again.`,
          replyEvent: "replied",
          reason: "claimed fixed, file unchanged",
        };
      }
      return {
        resolveThread: false,
        reply: `This still looks unfixed at ${where(finding.path, judgement.line)}.${said(judgement.text)}`,
        replyEvent: "replied",
        reason: "not fixed at head",
      };
    }
    case "declined": {
      let check: AuthorDecline | undefined;
      const ask = context.authorDecline;
      const held = await resolutionHeld(
        finding,
        context.author,
        context.prAuthor,
        context.permission,
        ask === undefined
          ? undefined
          : async () => {
              check = await ask();
              return check.allowed;
            },
      );
      if (held === undefined) {
        const learning = judgement.learning?.trim() ?? "";
        // No rule in the reason: offer to remember the finding itself (NIC-1081). A protected
        // category can't be quieted by a learning, so there's nothing to offer.
        const offer =
          learning === "" &&
          context.slug !== undefined &&
          !isProtectedCategory(finding.ruleCategory);
        return {
          status: "declined",
          resolveThread: true,
          ...(learning === "" ? {} : { learning }),
          ...(offer && context.slug !== undefined
            ? { reply: rememberOffer(context.slug), replyEvent: "replied" as const }
            : {}),
          reason: "declined",
        };
      }
      return {
        resolveThread: false,
        reply: declineHeldReply(held, finding.ruleCategory, check),
        replyEvent: "replied",
        reason: `decline held: ${held}`,
        declineHeld: held,
      };
    }
    case "disputed": {
      if (context.disputeAnswered) {
        return { resolveThread: false, reason: "dispute already answered" };
      }
      if (judgement.still_valid === false && !guarded) {
        return { status: "disputed", resolveThread: true, reason: "dispute upheld" };
      }
      if (judgement.still_valid === false) {
        // Who may clear it: the author list is asked about only where it could apply.
        const check =
          context.authorDecline === undefined ||
          authorNeverClears(finding.ruleCategory) ||
          finding.severity !== "blocking"
            ? undefined
            : await context.authorDecline();
        return {
          resolveThread: false,
          reply: `Checked again: this may be wrong.${said(judgement.text)}\n\n${whoMayClear(finding.ruleCategory, check)}`,
          replyEvent: "dispute_answered",
          reason: "dispute plausible, finding guarded",
        };
      }
      return {
        resolveThread: false,
        reply: `Checked again: this still applies at ${where(finding.path, judgement.line)}.${said(judgement.text)}`,
        replyEvent: "dispute_answered",
        reason: "dispute answered",
      };
    }
    case "question": {
      if (judgement.text === undefined || judgement.text.trim() === "") {
        return { resolveThread: false, reason: "question without an answer" };
      }
      return {
        resolveThread: false,
        reply: paragraphs(judgement.text),
        replyEvent: "replied",
        reason: "answered",
      };
    }
    case "other":
      return { resolveThread: false, reason: "nothing to do" };
  }
}

/** Replies with nothing to judge: emoji, thanks and the like. They're left alone. */
export function isTrivialReply(body: string): boolean {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Component}\s.!,]/gu, "")
    .toLowerCase();
  if (text === "") return true;
  // "done" and "fixed" aren't here: they claim a fix, which is checked.
  return /^(thanks?|thankyou|thx|ty|ok(ay)?|lgtm|\+1?|ack|noted|cool|nice|great)$/.test(text);
}
