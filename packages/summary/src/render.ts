import {
  SEVERITIES,
  SEVERITY_ICON,
  SEVERITY_TEXT,
  blockerText,
  severityRank,
  type Finding,
  type FindingBlocker,
  type FindingCounts,
  type HoldReason,
  type RecheckReason,
  type Severity,
  type VerifyPlan,
  type Walkthrough,
} from "@lgtmoose/core";
import type { FileDiff, FileKind, ModeChange } from "@lgtmoose/git";
import {
  clearedByRegistries,
  type Plan,
  type ReadingDepth,
  type SkipReason,
  type SkippedFile,
} from "@lgtmoose/planner";
import { clip, codeSpan, inline, inlineWithCode, link, midLine } from "./markdown.js";
import { FILE_MODES, FULL_REVIEW_LAST, ONE_MORE_REVIEW, RECHECK_SAID } from "./own-comment.js";

/** GitHub refuses issue and PR comments longer than this. */
export const GITHUB_COMMENT_LIMIT = 65_536;

/** Longest hidden marker the poster puts in a body (`reviewMarkerComment` in @lgtmoose/poster). */
export const MAX_MARKER_LENGTH = 100;

/**
 * Room to leave under the limit for the hidden marker the poster appends to the comment
 * (`upsertSummaryComment` in @lgtmoose/poster), so the comment never has to be cut to fit it:
 * the longest marker, in its comment, after a blank line.
 */
export const SUMMARY_MARKER_ROOM = `\n\n<!--  -->`.length + MAX_MARKER_LENGTH;

/** The review event the decision maps to. */
export type ReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";

export interface SummaryDecision {
  event: ReviewEvent;
  /**
   * The status label the PR should carry, from `labels` in .lgtmoose.yaml. Leave out when the
   * decision was skipped because the head moved during the run: labels are left alone then.
   */
  label?: string;
  /**
   * Why the decision is weaker than the findings alone would give, such as "the review didn't
   * finish" or "the head moved during the run". Shown as written: plain code text, not PR text.
   */
  reasons?: readonly (string | MoneyReason)[];
}

/**
 * A reason LGTMoose writes whole, with no text from users or GitHub, such as a spend cap's
 * (NIC-1756): every `$` in it is a money amount, so a lone one isn't escaped (`dollarSign`).
 */
export interface MoneyReason {
  text: string;
  money: true;
}

/**
 * How much of a ticket the PR covers: `unclear` when the checker couldn't judge its core
 * requirements, `not_checked` when the check failed or didn't run.
 */
export type TicketCoverageLevel = "covered" | "partial" | "not_covered" | "unclear" | "not_checked";

export interface TicketCoverage {
  /** The ticket provider's name, such as Linear. */
  provider: string;
  tickets: readonly {
    key: string;
    title: string;
    url?: string;
    coverage: TicketCoverageLevel;
    /** From the ticket checker (model output) or plain code; rendered as plain text. */
    note?: string;
    /** Core requirements the checker found missing (model output; rendered as plain text). */
    missing?: readonly string[];
  }[];
  /** A line under the table, such as how missing requirements count. Plain code text. */
  footnote?: string;
  /** Why no tickets were read, shown instead of "No linked tickets." Plain code text. */
  notice?: string;
}

/**
 * Named checks (NIC-1241). `reason` is model output, or a fixed sentence when the batch didn't
 * answer. Names come from the repository's config, which only allows a short lowercase id.
 */
export interface SummaryChecks {
  rows: readonly {
    name: string;
    result: "pass" | "fail" | "inconclusive";
    /**
     * What the check counts as, with any override applied: `none` for a pass or an overridden
     * check, else `blocking` for an error check and `should_fix` for a warning. An overridden row
     * shows as "Overridden".
     */
    effect: "blocking" | "should_fix" | "none";
    overridden: boolean;
    reason: string;
  }[];
}

/**
 * What the run covered, for the summary's first line and the review body (NIC-1639):
 * `full`, the whole PR; `incremental`, only the files whose PR change moved since they were last
 * reviewed; `recheck`, no code at all (a claims-only recheck of a head reviewed before, or a run
 * there that only answered a reply or an `explain`, say).
 */
export interface SummaryCoverage {
  kind: "full" | "incremental" | "recheck";
  /** Incremental only: the PR's last reviewed head, which the run compared with. */
  since?: string;
  /**
   * Incremental only: the run read only the files that earlier reviews of this same commit missed
   * (NIC-2568), not those changed since `since`.
   */
  rest?: true;
  /**
   * Incremental only: the run read again only the files that changes since the last full review
   * could affect (NIC-2610), not those changed since `since`.
   */
  reread?: true;
  /**
   * How many files the PR changes in all, of which `files` is the part this run read. On a
   * `recheck`, the summary leaves out the PR's counts and file table when `files` isn't all of
   * them. Left out: not known.
   */
  prFiles?: number;
  /**
   * Incremental only: how many related functions the run re-read (NIC-1657), functions that the
   * changed lines call or that call them. Left out: none.
   */
  relatedFunctions?: number;
}

export interface SummaryInput {
  /** The commit the review is for. */
  headSha: string;
  /**
   * The files the run read: every file the PR changes on a full review, only those whose change
   * moved since their last review on an incremental one (`coverage`).
   */
  files: readonly FileDiff[];
  /**
   * The mode changes of the whole PR, whatever the run read (NIC-2327). Information only: they
   * don't count towards the decision, and `trimOwnComment` drops them from later prompts.
   */
  modeChanges?: readonly ModeChange[];
  /** What the run covered. Left out: the first line says nothing about coverage. */
  coverage?: SummaryCoverage;
  /** The planner's result: which files were reviewed, how closely, and which were skipped. */
  plan: Pick<Plan, "files" | "skipped">;
  /**
   * Of `plan.files`, those this run didn't read (NIC-1733): their batch failed, timed out, waited
   * on the author's credentials or was stopped by a spend cap. The file table shows them as not
   * reviewed, not at their planned depth, and the first line and the status count them. Left
   * out, or empty: every planned file was read.
   */
  notReviewed?: readonly string[];
  decision: SummaryDecision;
  /** The PR's open findings: what still needs attention, whoever raised it. */
  findings: readonly Finding[];
  /**
   * What the PR does and its changes by area (NIC-1641), from the model, with paths not in the PR
   * already dropped. Untrusted: every field is escaped. Rendered expanded, in a `<details open>`
   * block, so LGTMoose's later reviews don't read it back from this comment (`trimOwnComment`).
   */
  walkthrough?: Walkthrough;
  /** Only when a ticket provider is configured. */
  tickets?: TicketCoverage;
  /** Named checks from the base branch (NIC-1241). Left out when the repository configures none. */
  checks?: SummaryChecks;
  /**
   * The verification plan (NIC-1242), on a repository that opted in. Model output: rendered as
   * escaped text, under a heading that says it's a plan, not a result.
   */
  verifyPlan?: VerifyPlan;
  /** Convention files with rules of their own, left out of the prompt to stay within limits. */
  conventionFilesOmitted?: readonly string[];
  /** Convention files that matched but were left out as copies of one the review read. */
  conventionFilesCopies?: readonly string[];
  /**
   * Rule-pack entries or rules from `.lgtmoose.yaml` that were left out, and why, so the repo's
   * owners can fix their config. May quote repository text; rendered as plain text.
   */
  rulePackProblems?: readonly string[];
  /** Findings past the per-run limit that were dropped, least severe first. */
  findingsOverLimit?: number;
  /** New nits left out: an earlier review read their lines, unchanged since (NIC-2365). */
  nitsReadBefore?: number;
  /** Status labels the repo doesn't have (from `syncStatusLabel`), so they couldn't be set. */
  missingLabels?: readonly string[];
  /** Model usage per provider for this run, from its recorded attempts (NIC-1507). */
  usage?: readonly ProviderUsage[];
  /** The run's batches by what they did, from the same records (NIC-2612). */
  batches?: readonly RoleBatches[];
  /**
   * Files the PR changed at an earlier review and no longer changes at all, with the lines it
   * added then and no longer does (from the PR, so untrusted; escaped as text).
   */
  noLongerChanged?: readonly { path: string; lines: readonly string[] }[];
  /** The IDs of the team's learnings in this run's prompts (NIC-1081). */
  learningsApplied?: readonly string[];
  /**
   * Short notes about how the run started, such as that it didn't wait for CI (NIC-1078).
   * Written in plain code but may name checks from the repository; escaped as text.
   */
  notices?: readonly string[];
  /**
   * The handle that works here, for the footer's pointer to the commands (NIC-1119): the App's
   * slug, else the deployment's first alias. It may not be the `@lgtmoose` the docs show. Left
   * out: no pointer.
   */
  commandHandle?: string;
  /**
   * The repository's owner, only where the deployment has several tenants (NIC-2509): the
   * `findings ack` commands shown name it, `--org <login>`.
   */
  ackOrg?: string;
  /**
   * A large PR whose head no full review has read (NIC-1643): the run didn't approve, and the
   * header says a full review decides, naming the command with `commandHandle`.
   */
  awaitsFullReview?: boolean;
  /**
   * With `awaitsFullReview`: the commit had a full review already, whatever became of it, so
   * LGTMoose queues no other by itself (NIC-2581).
   */
  fullReviewTried?: boolean;
  /** With `awaitsFullReview`: LGTMoose queues none for this PR (a bot opened it, say, NIC-2607). */
  fullReviewByHand?: boolean;
  /**
   * With `awaitsFullReview`, where the last full review can still count (NIC-2610): the review
   * that comes may read only some files. `files`: how many, or `some` when that isn't known yet.
   * Left out of it: it's a full review.
   */
  fullReviewOrFiles?: { files?: number | "some" };
  /**
   * A large PR that something else keeps from approval (NIC-2607): the header says to settle that
   * first, and that the full review comes last. `queued`: whether LGTMoose then queues one by
   * itself, for this commit or only for a new one. Left out of it: not said. `mayCount`: the last
   * full review can still count when little changed since (NIC-2610).
   */
  fullReviewLast?: { queued?: "this_commit" | "new_commit"; mayCount?: true };
  /**
   * The run left files unread that another review may read (NIC-2560): the header names the
   * `review` command. `author`: some waited on the PR author's own credentials, so it helps only
   * once those can be used; `until`, from when a limited one is used again, when that's known.
   * `full`: only `full review` helps, as earlier reviews of the commit have those files on record
   * (NIC-2610).
   */
  reviewAgain?: { author?: { until?: Date }; full?: true };
  /**
   * Files of the commit that nobody read, since its review skipped them and the plan no longer
   * does (NIC-2604): the header names them, with the `review` command. `approval`: it waits for
   * them, or ours of the commit stands; undefined when neither can be said.
   */
  skippedUnread?: { files: readonly string[]; approval: "waits" | "stands" | undefined };
  /**
   * What of `gate.human_approval` the PR matched (NIC-1983), when that's what kept the run from
   * approving: the header says a person needs to approve, and why.
   */
  humanApproval?: HumanApprovalMatch;
  /**
   * How many of the PR's findings were retired from shadow mode since its last full review
   * (NIC-1141): never posted, so they no longer count. The note asks for a full review.
   */
  shadowRetired?: number;
  /**
   * `findings` has other reviewers' comments, and GitHub's review threads, `all` or `some`,
   * couldn't be read to tell which are resolved (NIC-2291): a note under the list says so.
   */
  threadsUnread?: "all" | "some";
  /**
   * Why each of `findings` can't close yet (NIC-1202), by the finding: the list gets a column
   * saying so, and who can unblock it. One without (another reviewer's) shows a dash. Left out,
   * or empty: no column. `recheck` is what the last recheck of it said (NIC-2353): untrusted, and
   * left out on a public repository.
   */
  blockers?: ReadonlyMap<Finding, FindingBlocker & { recheck?: RecheckReason }>;
  /**
   * Those of `findings` whose cited line is gone at head (NIC-1769, NIC-1780): listed at the line
   * they were raised on, with " (outdated)" after it, as the review body names them.
   */
  outdated?: ReadonlySet<Finding>;
  /**
   * Failing checks at this commit (NIC-1240): the name, the state, and where the first
   * annotation points. Names come from the repository, so they're escaped.
   */
  ci?: readonly { name: string; state: string; path?: string; line?: number }[];
}

/** What of a repository's `gate.human_approval` a PR matched (NIC-1983). */
export interface HumanApprovalMatch {
  /** The paths that matched, one per file, from the PR and so untrusted. Empty: none did. */
  paths: readonly string[];
  /** The PR's whole file list isn't known, so no path can be ruled out. */
  pathsUnknown?: true;
  /**
   * `over_lines`, when the PR changes more lines than that, or `unknown` when GitHub didn't say
   * how many it changes.
   */
  lines?: { over: number; unknown?: true };
}

/** A GitHub App slug: what `commandHandle` must look like to be shown as code. */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/i;

/** The footer's pointer to the commands, with the App's real handle. */
function renderCommandHandle(slug: string | undefined): string | undefined {
  if (slug === undefined || !SLUG.test(slug)) return undefined;
  return `_Commands: \`@${slug} help\` lists them._`;
}

/**
 * The note on findings retired from shadow mode (NIC-1141), naming the command with the App's
 * real handle, as the footer does; without a handle it names the command alone.
 */
function renderShadowRetired(
  retired: number | undefined,
  slug: string | undefined,
): string | undefined {
  if (retired === undefined || retired <= 0) return undefined;
  const which =
    retired === 1
      ? "1 finding from shadow mode was never posted and no longer counts"
      : `${retired} findings from shadow mode were never posted and no longer count`;
  const command =
    slug !== undefined && SLUG.test(slug)
      ? `comment \`@${slug} full review\``
      : "ask for a full review";
  return `_${which}; ${command} to raise any that still apply._`;
}

/**
 * The note under the open findings when GitHub's review threads couldn't be read (NIC-2291), or
 * not all (NIC-2295): then there may be more than are ever read, which reading again won't help.
 */
function threadsUnreadText(unread: "all" | "some", slug: string | undefined): string {
  const command =
    slug !== undefined && SLUG.test(slug) ? `\`@${slug} review\`` : "the `review` command";
  const counted = "so another reviewer's comment that is already resolved may be counted here";
  return unread === "all"
    ? `_GitHub's review threads couldn't be read, ${counted}; ${command} or the next push reads them again._`
    : `_Not all of GitHub's review threads could be read, ${counted}; ${command} or the next push tries again, but on a pull request with thousands of threads some stay unread._`;
}

/** What to do about files a run left unread (`SummaryInput.reviewAgain`, NIC-2560). */
function reviewAgainText(
  { author, full }: NonNullable<SummaryInput["reviewAgain"]>,
  slug: string | undefined,
): string {
  const name = full === true ? "full review" : "review";
  const command =
    slug !== undefined && SLUG.test(slug)
      ? `Comment \`@${slug} ${name}\``
      : `Use the \`${name}\` command`;
  const plain = full === true ? " A plain `review` doesn't read those files again." : "";
  const again = `${command} to review this commit again.${plain}`;
  if (author === undefined) return again;
  const helps = `${again} For what waited on the author's credentials, that helps only once`;
  if (author.until === undefined) return `${helps} those can be used again.`;
  const minute = new Date(Math.ceil(author.until.getTime() / 60_000) * 60_000).toISOString();
  return `${helps} their limit resets: LGTMoose doesn't use them before ${minute.slice(0, 10)} ${minute.slice(11, 16)} UTC.`;
}

/** Most files `skippedUnreadText` names; the rest are counted. */
const UNREAD_SHOWN = 5;

/** What the header says of files the commit's review skipped and the plan no longer does. */
function skippedUnreadText(
  { files, approval }: NonNullable<SummaryInput["skippedUnread"]>,
  slug: string | undefined,
): string {
  const one = files.length === 1;
  const shown = files.slice(0, UNREAD_SHOWN).map((path) => codeSpan(clip(path, 120)));
  const more = files.length - shown.length;
  const named = `${shown.join(", ")}${more > 0 ? ` and ${count(more, "more file")}` : ""}`;
  const why = `the review of this commit skipped ${one ? "it, and it's" : "them, and they're"} no longer skipped`;
  const command =
    slug !== undefined && SLUG.test(slug)
      ? `Comment \`@${slug} review\``
      : "Use the `review` command";
  return [
    `${approval === "waits" ? "Approval waits because LGTMoose hasn't read" : "LGTMoose hasn't read"} ${named}: ${why}.`,
    ...(approval === "stands" ? ["LGTMoose's approval of this commit stands."] : []),
    `${command} to have ${one ? "it" : "them"} read.`,
  ].join(" ");
}

/**
 * What a run held for a full review says (NIC-1643), with the App's real handle when known. The
 * reconciler queues that full review itself, unless automatic reviews are paused (NIC-1659), but
 * may not finish it (it waits for CI, say): then a person asks.
 */
function fullReviewWaitText(
  slug: string | undefined,
  tried: boolean,
  byHand: boolean,
  orFiles: SummaryInput["fullReviewOrFiles"],
): string {
  const start = fullReviewStartText(slug, tried, byHand, orFiles);
  if (orFiles === undefined) {
    return `- Approval waits for a full review: a large PR is approved only after a full review of its head. ${start}`;
  }
  return `${ONE_MORE_REVIEW} ${FULL_OR_COUNTS}. ${start}`;
}

/** What a large PR's approval needs where the last full review can still count (NIC-2610). */
const FULL_OR_COUNTS =
  "A large PR is approved only after a full review, of its head or one that still counts there";

/** How the full review an approval waits for starts, for the summary and the review body. */
function fullReviewStartText(
  slug: string | undefined,
  tried: boolean,
  byHand: boolean,
  orFiles: SummaryInput["fullReviewOrFiles"],
): string {
  const command =
    slug !== undefined && SLUG.test(slug)
      ? `comment \`@${slug} full review\``
      : "ask for a full review";
  if (tried) {
    const one = orFiles === undefined ? "one" : "a review for that";
    return `This commit already had ${one} queued or started, so LGTMoose starts no other: if it isn't still running or waiting for CI, ${command}, which reads every file again.`;
  }
  if (byHand) return `LGTMoose may not queue one here by itself: if none starts, ${command}.`;
  const files = orFiles?.files;
  if (files !== undefined) {
    const some = files === "some" ? "more files" : count(files, "more file");
    return `LGTMoose queues a review of ${some}, or a full review if more changes, unless reviews are paused; if none starts, ${command}.`;
  }
  return `LGTMoose queues one automatically unless reviews are paused; if none starts, ${command}.`;
}

/** What a large PR's summary says while something else holds approval (`fullReviewLast`). */
function fullReviewLastText(
  { queued, mayCount }: NonNullable<SummaryInput["fullReviewLast"]>,
  slug: string | undefined,
): string {
  const command =
    slug !== undefined && SLUG.test(slug) ? `\`@${slug} review\`` : "the `review` command";
  // Not that a push does: with `trigger: command`, `on_push: manual` or a pause, it starts none.
  const again =
    mayCount === true
      ? " When little has changed since the last full review, that one can still count, on its own or once the files that changes could affect are read again."
      : "";
  const text = `${FULL_REVIEW_LAST} First settle what holds approval above. After a push, ${command} reads only the changes.${again}`;
  if (queued === undefined) return text;
  const where = queued === "new_commit" ? " on a new commit" : "";
  const needed = mayCount === true ? " the review that's still needed" : " the full review";
  return `${text} Once nothing else holds approval${where}, LGTMoose queues${needed} itself, once per commit.`;
}

/**
 * An approval's note on the CI checks that failed on its head (NIC-1716), for the review body:
 * LGTMoose approves anyway, as a test can be flaky, and names them, the first `CI_SHOWN` and
 * then how many more, so the sentence stays whole under the body's clip. Names come from the
 * repository, so each is a code span. Undefined with none.
 */
export function renderFailedChecks(names: readonly string[]): string | undefined {
  if (names.length === 0) return undefined;
  const noun = names.length === 1 ? "check" : "checks";
  const shown = names.slice(0, CI_SHOWN).map((name) => codeSpan(clip(name, 80)));
  if (names.length > CI_SHOWN) shown.push(`and ${names.length - CI_SHOWN} more`);
  return `Note: CI ${noun} ${shown.join(", ")} failed on this head.`;
}

/** The most findings `renderGuardedHeld` names; the rest are counted. */
const GUARDED_SHOWN = 5;

/**
 * Names the open money or security findings at should-fix or above that hold approval
 * (NIC-1766), for a COMMENT review's body: each as `path:line`, with " (old version)" for a
 * line of the base side, the first `GUARDED_SHOWN` and then how many more, so the sentence
 * stays whole under the body's clip. Other findings or holds may hold approval too, so it says
 * "also". Paths come from the repository, so each is a code span. Undefined with none.
 *
 * An outdated one (NIC-1769), whose cited line is gone at head, is named at the line it was
 * raised on with " (outdated)", and the sentence says how one closes: the recheck may not reach
 * it, so a person may have to resolve or decline it.
 */
export function renderGuardedHeld(
  findings: readonly { path: string; line: number; side: "LEFT" | "RIGHT"; outdated?: boolean }[],
): string | undefined {
  if (findings.length === 0) return undefined;
  const shown = findings.slice(0, GUARDED_SHOWN).map((finding) => {
    const place = codeSpan(`${clip(finding.path, 120)}:${finding.line}`);
    if (finding.outdated === true) return `${place} (outdated)`;
    return finding.side === "LEFT" ? `${place} (old version)` : place;
  });
  if (findings.length > GUARDED_SHOWN) shown.push(`and ${findings.length - GUARDED_SHOWN} more`);
  const sentence =
    findings.length === 1
      ? `The open money or security finding at ${shown.join(", ")} also holds approval until it's fixed or declined.`
      : `The open money or security findings at ${shown.join(", ")} also hold approval until they're fixed or declined.`;
  if (!findings.some((finding) => finding.outdated === true)) return sentence;
  return `${sentence} An outdated one closes when a later review finds it fixed, or when someone resolves or declines it.`;
}

/** The most matched paths `humanApprovalText` names; the rest are counted. */
const HUMAN_PATHS_SHOWN = 5;

/**
 * Why a PR needs a person's approval (NIC-1983), as one sentence for the summary (which the
 * check run shows too) and the review body: the matched paths, the first `HUMAN_PATHS_SHOWN` and
 * then how many more, and the size. Paths come from the repository, so each is a code span. It
 * gives the limit, not the PR's own count, so a push that only changes the count posts no new
 * review (`ReviewReport.held`).
 */
function humanApprovalText(match: HumanApprovalMatch): string {
  const why: string[] = [];
  if (match.paths.length > 0) {
    const shown = match.paths
      .slice(0, HUMAN_PATHS_SHOWN)
      .map((path) => codeSpan(clip(path, 120)))
      .join(", ");
    const more = match.paths.length - HUMAN_PATHS_SHOWN;
    why.push(
      `it changes ${shown}${more > 0 ? ` and ${count(more, "more file")}` : ""} (\`gate.human_approval.paths\`)`,
    );
  }
  if (match.pathsUnknown === true) {
    why.push("the files it changes aren't all known (`gate.human_approval.paths`)");
  }
  if (match.lines !== undefined) {
    const { over, unknown } = match.lines;
    why.push(
      unknown === true
        ? `GitHub didn't say whether it changes more than ${count(over, "line")} (\`gate.human_approval.over_lines\`)`
        : `it changes more than ${count(over, "line")} (\`gate.human_approval.over_lines\`)`,
    );
  }
  return `A person needs to approve this pull request: ${why.join("; ")}.`;
}

/** What each hold says in the review body (`renderHeld`). */
const HELD_TEXT: Record<HoldReason, string> = {
  incomplete: "the review of this commit is incomplete",
  prompt_injection: "a prompt-injection attempt was flagged",
  approve_disabled: "approvals are turned off (`gate.approve: false`)",
  draft: "LGTMoose never approves a draft, and decides again once it's marked ready for review",
  full_review_required: "a large PR is approved only after a full review of its head",
  human_approval_required: "LGTMoose leaves the approval to a person",
};

/**
 * Why a review didn't approve, apart from its findings, for the review body (NIC-1715): one
 * sentence naming each hold, then for a full-review hold, the command that starts one, and for a
 * human-approval hold, what the PR matched (`humanApproval`, NIC-1983). The
 * summary is edited in place, so the review carries its own reason. Undefined with no hold.
 */
export function renderHeld(
  holds: readonly HoldReason[],
  slug: string | undefined,
  humanApproval?: HumanApprovalMatch,
  fullReviewTried = false,
  fullReviewByHand = false,
  orFiles?: SummaryInput["fullReviewOrFiles"],
): string | undefined {
  if (holds.length === 0) return undefined;
  const textOf = (hold: HoldReason) =>
    hold === "full_review_required" && orFiles !== undefined
      ? `a${FULL_OR_COUNTS.slice(1)}`
      : HELD_TEXT[hold];
  const sentence = `Approval is held: ${holds.map(textOf).join("; ")}.`;
  if (holds.includes("human_approval_required") && humanApproval !== undefined) {
    return `${sentence} ${humanApprovalText(humanApproval)}`;
  }
  if (!holds.includes("full_review_required")) return sentence;
  return `${sentence} ${fullReviewStartText(slug, fullReviewTried, fullReviewByHand, orFiles)}`;
}

/** The most learning IDs listed in the summary; the rest are counted. */
const LEARNINGS_LISTED = 10;

/** "Applied N learnings" with their IDs, for `@lgtmoose learnings` and `forget <id>`. */
function renderLearningsApplied(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return undefined;
  // IDs are the database's UUIDs, shown as code so they can be copied into `forget <id>`;
  // anything else is escaped as text.
  const listed = ids
    .slice(0, LEARNINGS_LISTED)
    .map((id) => (/^[0-9a-z-]{1,64}$/i.test(id) ? `\`${id}\`` : midLine(clip(id, 64))));
  const more = ids.length > LEARNINGS_LISTED ? ` and ${ids.length - LEARNINGS_LISTED} more` : "";
  return `_Applied ${count(ids.length, "learning")}: ${listed.join(", ")}${more}._`;
}

/** How many batches of one role a run had, for the run details. */
export interface RoleBatches {
  /** As `provider_usage.role` names it. */
  role: string;
  batches: number;
  /** Attempts at them that ran and whose answer wasn't used. */
  abandoned: number;
}

/** What the run details call each role. */
const ROLE_NAMES: ReadonlyMap<string, string> = new Map([
  ["reviewer", "review"],
  ["replyJudge", "reply check"],
  ["ticketChecker", "ticket check"],
  ["namedChecks", "named checks"],
  ["explainer", "explanation"],
  ["recheck", "recheck"],
  ["verifier", "verifier"],
  ["verifyPlanner", "verify plan"],
  ["walkthrough", "walkthrough"],
]);

/** The run's batches by role, with the attempts abandoned on the way, on one line. */
function renderBatches(batches: readonly RoleBatches[]): string | undefined {
  if (batches.length === 0) return undefined;
  const parts = batches.map(({ role, batches: n, abandoned }) => {
    const name = ROLE_NAMES.get(role) ?? midLine(clip(role, 50));
    const extra = abandoned === 0 ? "" : ` (${count(abandoned, "abandoned attempt")})`;
    return `${name} ${n}${extra}`;
  });
  return `_Batches: ${parts.join(" · ")}_`;
}

/** One provider's usage over a run, for the footer. */
export interface ProviderUsage {
  providerId: string;
  /** Runs that produced output. */
  runs: number;
  /** Every input token, cache reads and writes included: the tokens the cost estimate prices. */
  inputTokens: number;
  /** The part of `inputTokens` that was cache reads and writes. */
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Rate limits, used-up plans and rejected credentials. */
  limitHits: number;
  /** Times a run moved past this provider to the next one. */
  fallbacks: number;
  /** Who pays for it, as `payerOf` in @lgtmoose/config labels it. Left out: unknown. */
  payer?: string;
  /**
   * The PR author's own credentials, every personal provider together: shown as "author's
   * credential", with no provider id or payer, as the dashboard shows them to anyone but the
   * author and the org's owners. The summary is public on a public repository, and the payer
   * would say what the author stored. `providerId` and `payer` aren't shown.
   */
  authorCredential?: true;
}

export interface RenderOptions {
  /** Longest comment allowed. Defaults to GitHub's limit. */
  maxLength?: number;
}

/** More files than this and the changes table is grouped by folder. */
export const GROUP_FILES_OVER = 10;

// Every list and text in the status section is capped, so its least detailed form always fits
// well under GitHub's limit however large the PR is.
const LIST_LIMIT = 25;
/** Most mode changes named; the rest are counted. */
const MODES_SHOWN = 10;
const LOCKFILE_LIMIT = 10;
const NOTES_PER_LOCKFILE = 5;
const NO_LONGER_CHANGED_LIMIT = 10;
const LINES_PER_NO_LONGER_CHANGED = 5;
const REASON_LIMIT = 10;
/** How to clear an unknown-host note (NIC-2274). Fixed text: nothing from the lockfile is in it. */
const REGISTRIES_HINT =
  'If you trust the source in a "not a known registry" note, clear the note by adding its host ' +
  "(for most GitHub release or archive downloads, `github.com/owner/repo` is enough) to " +
  "`registries` in `.lgtmoose.yaml` on the base branch, then merging the base branch into this " +
  "pull request.";
/** Longest single item (a path, a note, a reason) shown in a list. */
const ITEM_LENGTH = 200;
/** What's shown of a recheck's reason (NIC-2353). */
const RECHECK_REASON = 300;
/** The walkthrough's caps, whatever its input: rows, paths per row and each text. */
const WALKTHROUGH_ROWS = 8;
const WALKTHROUGH_FILES_SHOWN = 5;
const WALKTHROUGH_SUMMARY = 400;
const WALKTHROUGH_CELL = 200;

const EVENT_TEXT: Record<ReviewEvent, string> = {
  APPROVE: "Approved",
  COMMENT: "Commented, no approval",
  REQUEST_CHANGES: "Changes requested",
};

/** A severity's icon and text, such as "🔴 Blocking". */
function severityLabel(severity: Severity): string {
  return `${SEVERITY_ICON[severity]} ${SEVERITY_TEXT[severity]}`;
}

const DEPTH_TEXT: Record<ReadingDepth, string> = {
  full: "full review",
  mechanical: "imports only",
  move: "moved only",
};

/** The file table's Review column for a planned file whose batch didn't finish (NIC-1733). */
const NOT_REVIEWED_TEXT = "not reviewed";

const SKIP_TEXT: Record<SkipReason, string> = {
  binary: "binary",
  lockfile: "lockfile",
  minified: "minified",
  generated: "generated",
  "build-output": "build output",
  vendored: "vendored",
  config: "skipped by .lgtmoose.yaml",
};

const COVERAGE_TEXT: Record<TicketCoverageLevel, string> = {
  covered: "Covered",
  partial: "Partly covered",
  not_covered: "Not covered",
  unclear: "Unclear",
  not_checked: "Not checked",
};

/** Missing requirements listed per ticket. */
const MISSING_PER_TICKET = 5;

/**
 * The longest the verification plan's section may be. Scenarios past it are counted, not shown;
 * the schema's own caps keep one scenario well under it.
 */
export const VERIFY_PLAN_SECTION_LIMIT = 6_000;

/** How much detail to render; lower levels are tried when the comment is too long. */
interface Detail {
  walkthrough: boolean;
  fileRows: boolean;
  fileTable: boolean;
  findingRows: number;
  verifyPlan: boolean;
}

const DETAIL_LEVELS: readonly Detail[] = [
  {
    walkthrough: true,
    fileRows: true,
    fileTable: true,
    findingRows: Number.POSITIVE_INFINITY,
    verifyPlan: true,
  },
  // The plan is advice: it goes first, before any file row, finding or the walkthrough.
  {
    walkthrough: true,
    fileRows: true,
    fileTable: true,
    findingRows: Number.POSITIVE_INFINITY,
    verifyPlan: false,
  },
  { walkthrough: true, fileRows: false, fileTable: true, findingRows: 100, verifyPlan: false },
  { walkthrough: false, fileRows: false, fileTable: true, findingRows: 25, verifyPlan: false },
  { walkthrough: false, fileRows: false, fileTable: false, findingRows: 0, verifyPlan: false },
];

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * At most `limit` items as list lines, with a line saying how many more there are. Each is
 * escaped text, or with `format` (such as `codeSpan` for paths) shown its way.
 */
function bullets(
  items: readonly string[],
  limit = LIST_LIMIT,
  format: (text: string) => string = inline,
): string[] {
  const shown = items.slice(0, limit).map((item) => `  - ${format(clip(item, ITEM_LENGTH))}`);
  if (items.length > limit) shown.push(`  - …and ${items.length - limit} more`);
  return shown;
}

/**
 * A reason as one line of Markdown: escaped text, but a `MoneyReason`'s `$` is left alone when
 * it's the only one in the line (`dollarSign`).
 */
function reasonText(reason: string | MoneyReason): string {
  if (typeof reason === "string") return inline(clip(reason, ITEM_LENGTH));
  const text = clip(reason.text, ITEM_LENGTH);
  return inline(text).replaceAll("\\$", dollarSign(text.split("$").length > 2));
}

function shortSha(sha: string): string {
  return /^[0-9a-f]{7,64}$/i.test(sha) ? `\`${sha.slice(0, 12)}\`` : inline(sha);
}

function lineCounts(file: FileDiff): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "add") added += 1;
      else if (line.kind === "del") removed += 1;
    }
  }
  return { added, removed };
}

/** A path in a table cell, as code. */
function pathCell(path: string): string {
  return codeSpan(path, { table: true });
}

function pathText(file: FileDiff): string {
  return file.oldPath === undefined || file.oldPath === file.path
    ? pathCell(file.path)
    : `${pathCell(file.oldPath)} → ${pathCell(file.path)}`;
}

const REPOSITORY_ROOT = "(repository root)";

/** A folder `groupOf` gave: its path as code, or our words for the root. */
function folderText(key: string, table: boolean): string {
  return key === REPOSITORY_ROOT ? key : codeSpan(key, { table });
}

/** Which folder a file is listed under when the table is grouped. */
function groupOf(path: string): string {
  const parts = path.split("/");
  if (parts.length === 1) return REPOSITORY_ROOT;
  // In a monorepo, packages/x and apps/y say more than packages alone.
  return parts.length > 2 ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/`;
}

function byPath(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * The open findings as counts, in plain text: "no open findings", "2 blocking findings", or
 * "3 open findings (1 blocking, 1 should fix, 1 nit)". The check run's title uses it too.
 */
export function openFindingsText(counts: FindingCounts): string {
  const total = counts.blocking + counts.should_fix + counts.nit;
  if (total === 0) return "no open findings";
  const present = SEVERITIES.filter((severity) => counts[severity] > 0);
  const only = present.length === 1 ? present[0] : undefined;
  if (only === "nit") return count(total, "nit");
  if (only === "should_fix") return count(total, "should-fix finding");
  if (only === "blocking") return count(total, "blocking finding");
  const parts = present.map(
    (severity) => `${counts[severity]} ${SEVERITY_TEXT[severity].toLowerCase()}`,
  );
  return `${count(total, "open finding")} (${parts.join(", ")})`;
}

function countsOf(findings: readonly Finding[]): FindingCounts {
  const counts: FindingCounts = { blocking: 0, should_fix: 0, nit: 0 };
  for (const finding of findings) {
    if (finding.severity in counts) counts[finding.severity] += 1;
  }
  return counts;
}

/** What follows a decision's one reason when the summary gives others: " (and 2 more reasons)". */
export function moreReasonsText(others: number): string {
  return others === 0 ? "" : ` (and ${count(others, "more reason")})`;
}

/** "2 of 42 files" when the PR's total is known, else "2 files". */
function filesOf(read: number, total: number | undefined): string {
  return total === undefined ? count(read, "file") : `${read} of ${count(total, "file")}`;
}

/**
 * What the run covered, for the first line: the whole PR, the changes since a commit, or none.
 * With files it didn't read (`notReviewed`, NIC-1733), it says what it planned, not reviewed,
 * and claims no re-read of related functions.
 */
function coverageText(
  coverage: SummaryCoverage,
  files: readonly FileDiff[],
  notReviewed: number,
): string {
  if (coverage.kind === "recheck")
    return "decided again on a commit reviewed before, no code reviewed";
  const verb = notReviewed > 0 ? "planned" : "reviewed";
  if (coverage.kind === "full") return `${verb} the whole PR (${count(files.length, "file")})`;
  if (coverage.rest === true) {
    return `${verb} the files earlier reviews of this commit missed (${filesOf(files.length, coverage.prFiles)})`;
  }
  if (coverage.reread === true) {
    return `${verb} again the files that later changes could affect (${filesOf(files.length, coverage.prFiles)})`;
  }
  const since = coverage.since === undefined ? "the last review" : shortSha(coverage.since);
  const related =
    notReviewed === 0 && (coverage.relatedFunctions ?? 0) > 0
      ? ` and re-read ${count(coverage.relatedFunctions ?? 0, "related function")}`
      : "";
  return `${verb} the changes since ${since} (${filesOf(files.length, coverage.prFiles)})${related}`;
}

/**
 * The one line that leads the summary and the review body (NIC-1639): the decision, the open
 * findings by severity, and what the run covered, such as
 * "**Approved** · no open findings · reviewed the changes since `abc1234` (2 of 42 files)".
 *
 * With `reason` (NIC-2089), for the review body only, that comes before the counts, or instead
 * of "no open findings", escaped as the summary's list of reasons is.
 */
export function renderHeadline(
  input: Pick<SummaryInput, "decision" | "findings" | "files" | "coverage" | "notReviewed">,
  reason?: { text: string | MoneyReason; others: number },
): string {
  const parts = [`**${EVENT_TEXT[input.decision.event]}**`];
  if (reason !== undefined)
    parts.push(`${reasonText(reason.text)}${moreReasonsText(reason.others)}`);
  if (reason === undefined || input.findings.length > 0) {
    parts.push(openFindingsText(countsOf(input.findings)));
  }
  const notReviewed = notReviewedOf(input).size;
  if (input.coverage !== undefined) {
    parts.push(coverageText(input.coverage, input.files, notReviewed));
  }
  if (notReviewed > 0) parts.push(`${count(notReviewed, "file")} not reviewed`);
  return parts.join(" · ");
}

/**
 * The summary's first lines: the headline, then why the decision is weaker than the findings
 * alone would give, the label, and findings past the limit. The outcome first: if anything below
 * is ever cut, these lines survive.
 */
function renderHeader(input: SummaryInput): string {
  const lines = [renderHeadline(input), ""];
  // Top-level items, as `bullets` gives them, but each reason is escaped its own way.
  const reasons = input.decision.reasons ?? [];
  for (const reason of reasons.slice(0, REASON_LIMIT)) lines.push(`- ${reasonText(reason)}`);
  if (reasons.length > REASON_LIMIT) lines.push(`- …and ${reasons.length - REASON_LIMIT} more`);
  // Fixed text and a checked slug: not escaped, so the command shows as code.
  if (input.reviewAgain !== undefined) {
    lines.push(`- ${reviewAgainText(input.reviewAgain, input.commandHandle)}`);
  }
  // As below: its paths are code spans already.
  if (input.skippedUnread !== undefined) {
    lines.push(`- ${skippedUnreadText(input.skippedUnread, input.commandHandle)}`);
  }
  if (input.awaitsFullReview === true) {
    const [tried, byHand] = [input.fullReviewTried === true, input.fullReviewByHand === true];
    lines.push(fullReviewWaitText(input.commandHandle, tried, byHand, input.fullReviewOrFiles));
  }
  if (input.fullReviewLast !== undefined) {
    lines.push(fullReviewLastText(input.fullReviewLast, input.commandHandle));
  }
  // Our own text with its paths as code spans, so not escaped again.
  if (input.humanApproval !== undefined) {
    lines.push(`- ${humanApprovalText(input.humanApproval)}`);
  }
  const label = input.decision.label;
  lines.push(
    label === undefined
      ? "- **Label:** unchanged (the review is for an older commit)"
      : `- **Label:** ${midLine(clip(label, ITEM_LENGTH))}`,
  );
  const missing = input.missingLabels ?? [];
  if (missing.length > 0) {
    lines.push(
      `  - The repository has no ${missing.map((label) => midLine(clip(label, ITEM_LENGTH))).join(", ")} ${missing.length === 1 ? "label" : "labels"}. LGTMoose doesn't create labels; add them in the repository's settings.`,
    );
  }
  const over = input.findingsOverLimit ?? 0;
  if (over > 0) {
    lines.push(
      `- ${count(over, "more finding")} past the per-batch limit, least severe first, weren't posted`,
    );
  }
  const readBefore = input.nitsReadBefore ?? 0;
  if (readBefore > 0) {
    lines.push(
      `- ${count(readBefore, "new nit")} on code an earlier review read ${readBefore === 1 ? "was" : "were"} left out`,
    );
  }
  return lines.join("\n");
}

function renderStatus(input: SummaryInput): string {
  const lines = ["### Review status", ""];
  lines.push(`- **Commit:** ${shortSha(input.headSha)}`);

  // A file whose batch didn't finish isn't counted at its planned depth (NIC-1733).
  const notReviewed = notReviewedOf(input);
  const read = input.plan.files.filter((planned) => !notReviewed.has(planned.file.path));
  const depths = new Map<ReadingDepth, number>();
  for (const planned of read) {
    depths.set(planned.depth, (depths.get(planned.depth) ?? 0) + 1);
  }
  const reviewed = (["full", "mechanical", "move"] as const)
    .filter((depth) => (depths.get(depth) ?? 0) > 0)
    .map((depth) => `${depths.get(depth) ?? 0} ${DEPTH_TEXT[depth]}`);
  lines.push(
    `- **Files reviewed:** ${read.length}${reviewed.length > 0 ? ` (${reviewed.join(", ")})` : ""}`,
  );
  const unread = input.plan.files.length - read.length;
  if (unread > 0) {
    lines.push(`- **Files not reviewed:** ${unread} (their review batch didn't complete)`);
  }

  const skipped = input.plan.skipped;
  const reasons = new Map<SkipReason, number>();
  for (const entry of skipped) reasons.set(entry.reason, (reasons.get(entry.reason) ?? 0) + 1);
  const byType = [...reasons]
    .sort(([a], [b]) => byPath(a, b))
    .map(([reason, n]) => `${n} ${SKIP_TEXT[reason]}`);
  lines.push(
    `- **Files skipped:** ${skipped.length}${byType.length > 0 ? ` (${byType.join(", ")})` : ""}`,
  );

  const newCode = skipped.filter((entry) => entry.newCode === true);
  if (newCode.length > 0) {
    lines.push(
      `- **New code, not reviewed:** ${count(newCode.length, "file")} added to vendored, build or generated paths`,
      ...bullets(
        newCode.map((entry) => entry.file.path),
        LIST_LIMIT,
        codeSpan,
      ),
    );
  }

  const noted = skipped.filter(
    (entry): entry is SkippedFile & { notes: string[] } => (entry.notes?.length ?? 0) > 0,
  );
  if (noted.length > 0) {
    lines.push("- **Dependency changes to check:**");
    for (const entry of noted.slice(0, LOCKFILE_LIMIT)) {
      lines.push(`  - ${codeSpan(clip(entry.file.path, ITEM_LENGTH))}`);
      lines.push(...bullets(entry.notes, NOTES_PER_LOCKFILE).map((l) => `  ${l}`));
    }
    if (noted.length > LOCKFILE_LIMIT) {
      lines.push(`  - …and ${noted.length - LOCKFILE_LIMIT} more files`);
    }
    if (noted.some((entry) => entry.notes.some(clearedByRegistries))) {
      lines.push(`  - ${REGISTRIES_HINT}`);
    }
  }

  const dropped = input.noLongerChanged ?? [];
  if (dropped.length > 0) {
    lines.push("- **No longer changed by the PR** (it added these lines at an earlier review):");
    for (const entry of dropped.slice(0, NO_LONGER_CHANGED_LIMIT)) {
      lines.push(`  - ${codeSpan(clip(entry.path, ITEM_LENGTH))}`);
      lines.push(...bullets(entry.lines, LINES_PER_NO_LONGER_CHANGED).map((l) => `  ${l}`));
    }
    if (dropped.length > NO_LONGER_CHANGED_LIMIT) {
      lines.push(`  - …and ${dropped.length - NO_LONGER_CHANGED_LIMIT} more files`);
    }
  }

  const packProblems = input.rulePackProblems ?? [];
  if (packProblems.length > 0) {
    lines.push(
      `- **Rule pack problems** (check \`rulepacks\` in \`.lgtmoose.yaml\` and the files in \`rules/\`): ${count(packProblems.length, "problem")}`,
      ...bullets(packProblems),
    );
  }

  return lines.join("\n");
}

/**
 * Why a finding can't close yet and who can unblock it (NIC-1202), for its row: our own words
 * (`blockerText`), not PR text, so code spans stay; only a pipe could break the table.
 */
function blockerCell(blocker: FindingBlocker | undefined, org: string | undefined): string {
  if (blocker === undefined) return "—";
  const { why, unblock } = blockerText(blocker, org);
  return `${why} ${unblock}`.replaceAll("|", "\\|");
}

/**
 * What the last recheck of a finding said, and of which commit (NIC-2353). Escaped as a finding's
 * title is; a code span keeps its text, so an HTML comment's opening is broken up there. Always
 * last in its cell, so nothing of ours follows it (`trimOwnComment` cuts it to the row's end).
 */
function recheckCell(recheck: RecheckReason | undefined): string | undefined {
  if (recheck === undefined) return undefined;
  const text = inlineWithCode(clip(recheck.text, RECHECK_REASON)).replaceAll("<!--", "<! --");
  return `${RECHECK_SAID} (${shortSha(recheck.sha)}): ${text}`;
}

function renderFindings(
  findings: readonly Finding[],
  rows: number,
  blockers: SummaryInput["blockers"],
  outdated: ReadonlySet<Finding> | undefined,
  org: string | undefined,
): string | undefined {
  if (findings.length === 0 || rows === 0) return undefined;
  const sorted = [...findings].sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      byPath(a.path, b.path) ||
      a.line - b.line,
  );
  // Why each is still open, only when the run worked that out: once above the table when two or
  // more findings all give the same reason, else a column. What a recheck said is each one's own:
  // in that column, or in one for it.
  const reasons =
    blockers !== undefined && blockers.size > 0
      ? sorted.map((finding) => blockerCell(blockers.get(finding), org))
      : [];
  const shared =
    reasons.length > 1 && reasons.every((cell) => cell === reasons[0]) && reasons[0] !== "—";
  const said = sorted.map((finding) => recheckCell(blockers?.get(finding)?.recheck));
  const cells = shared
    ? said.map((text) => text ?? "—")
    : reasons.map((cell, i) => (said[i] === undefined ? cell : `${cell} ${said[i]}`));
  const why = shared ? said.some((text) => text !== undefined) : cells.length > 0;
  const column = shared ? "Last recheck" : "Still open because";
  const lines = ["### Open findings", ""];
  if (shared) lines.push(`**Still open because** (every finding below): ${reasons[0]}`, "");
  lines.push(
    why ? `| Severity | Where | Finding | ${column} |` : "| Severity | Where | Finding |",
    why ? "| --- | --- | --- | --- |" : "| --- | --- | --- |",
  );
  for (const [i, finding] of sorted.slice(0, rows).entries()) {
    const range =
      finding.start_line === undefined || finding.start_line === finding.line
        ? `${finding.line}`
        : `${finding.start_line}-${finding.line}`;
    const where = `${pathCell(finding.path)}:${range}${outdated?.has(finding) === true ? " (outdated)" : ""}`;
    lines.push(
      `| ${severityLabel(finding.severity)} | ${where} | ${codeSpan(finding.rule_category, { table: true })} · ${inlineWithCode(clip(finding.title, 200))} |${why ? ` ${cells[i]} |` : ""}`,
    );
  }
  if (sorted.length > rows) lines.push("", `…and ${count(sorted.length - rows, "more finding")}.`);
  return lines.join("\n");
}

/** Facts about the files, worked out once per render rather than at every detail level. */
interface Context {
  review: Map<string, string>;
  counts: Map<FileDiff, { added: number; removed: number }>;
  /**
   * The line counts' column: each file's whole change in the PR, which on an incremental run
   * isn't the change since the last review, so the column says so there.
   */
  linesHeader: string;
}

function sumCounts(files: readonly FileDiff[], ctx: Context): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    const counts = ctx.counts.get(file);
    added += counts?.added ?? 0;
    removed += counts?.removed ?? 0;
  }
  return { added, removed };
}

function fileRow(file: FileDiff, ctx: Context): string {
  const { added, removed } = ctx.counts.get(file) ?? { added: 0, removed: 0 };
  const lines = file.binary ? "binary" : `+${added} −${removed}`;
  return `| ${pathText(file)} | ${file.status} | ${lines} | ${ctx.review.get(file.path) ?? "not planned"} |`;
}

/**
 * The line over the file table. On an incremental run it says plainly that the table lists only
 * the files whose change moved since the last review, not the whole PR. On a run that reviewed no
 * code, it gives the counts only when they're the whole PR's (`whole`).
 */
function changesLine(
  input: SummaryInput,
  files: number,
  whole: boolean,
  totals: { added: number; removed: number },
): string {
  const lines = `+${totals.added} −${totals.removed}`;
  const coverage = input.coverage;
  if (coverage?.kind === "incremental" && coverage.rest === true) {
    return `Only the files that earlier reviews of this commit missed are listed: ${filesOf(files, coverage.prFiles)} the PR changes. Their whole change in the PR is ${lines}. This run didn't read the PR's other files again.`;
  }
  if (coverage?.kind === "incremental" && coverage.reread === true) {
    return `Only the files read again are listed, those that changes since the last full review could affect: ${filesOf(files, coverage.prFiles)} the PR changes. Their whole change in the PR is ${lines}. This run didn't read the PR's other files again.`;
  }
  if (coverage?.kind === "incremental") {
    const since =
      coverage.since === undefined
        ? "the last review"
        : `the last review (${shortSha(coverage.since)})`;
    return `Only the files whose changes moved since ${since} are listed: ${filesOf(files, coverage.prFiles)} the PR changes. Their whole change in the PR is ${lines}. This run didn't read the PR's other files again.`;
  }
  const changed = `${count(files, "file")} changed, ${lines}.`;
  if (coverage?.kind === "recheck") {
    const line = "This run reviewed no code: it decided again on a commit reviewed before.";
    return whole ? `${line} ${changed}` : line;
  }
  return changed;
}

const KIND_TEXT: Record<FileKind, string> = {
  file: "a regular file",
  executable: "an executable file",
  symlink: "a symbolic link",
  submodule: "a submodule",
};

function modeText({ from, to }: ModeChange): string {
  if (from === undefined) {
    return `is new, and ${to === "executable" ? "executable" : KIND_TEXT[to]}`;
  }
  if (from === "file" && to === "executable") return "is now executable";
  if (from === "executable" && to === "file") return "is no longer executable";
  const before = from === "file" || from === "executable" ? "" : `, not ${KIND_TEXT[from]}`;
  return `is now ${KIND_TEXT[to]}${before}`;
}

/**
 * The PR's file mode changes (NIC-2327), which the diff the reviewer reads doesn't show. Paths
 * that were something else at the base come first, then new ones.
 */
function renderModes(changes: readonly ModeChange[]): string {
  const sorted = [...changes].sort(
    (a, b) => Number(a.from === undefined) - Number(b.from === undefined) || byPath(a.path, b.path),
  );
  const lines = sorted
    .slice(0, MODES_SHOWN)
    .map((change) => `- ${codeSpan(clip(change.path, ITEM_LENGTH))} ${modeText(change)}`);
  if (sorted.length > MODES_SHOWN) lines.push(`- …and ${sorted.length - MODES_SHOWN} more`);
  return ["<details open>", FILE_MODES, "", ...lines, "", "</details>"].join("\n");
}

function renderChanges(input: SummaryInput, ctx: Context, detail: Detail): string {
  const files = [...input.files].sort((a, b) => byPath(a.path, b.path));
  const totals = sumCounts(files, ctx);
  // A run that reviewed no code has the PR's files only when it planned all of them: a few, or
  // none, would read as the whole PR (NIC-2559).
  const whole =
    input.coverage?.kind !== "recheck" ||
    (files.length > 0 && files.length === (input.coverage.prFiles ?? files.length));
  const lines = ["### Changes", "", changesLine(input, files.length, whole, totals)];
  const table = whole && detail.fileTable && files.length > 0 ? fileTable(files, ctx, detail) : [];
  if (table.length === 0) return lines.join("\n");
  // Collapsed, so the open findings below come first however many files changed. The HTML holds
  // only fixed text; the table follows a blank line, so it's Markdown and its escapes apply.
  return [...lines, "", "<details>", "<summary>Files</summary>", ...table, "", "</details>"].join(
    "\n",
  );
}

/**
 * The per-file table as lines, grouped by folder past `GROUP_FILES_OVER` files in more than one
 * folder. A single folder's row would only repeat the line above the table, so its files are
 * listed without one, and not at all when the per-file rows are cut. Empty: no table.
 */
function fileTable(files: readonly FileDiff[], ctx: Context, detail: Detail): string[] {
  const lines: string[] = [];
  const groups = new Map<string, FileDiff[]>();
  for (const file of files) {
    const key = groupOf(file.path);
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  if (files.length <= GROUP_FILES_OVER || groups.size === 1) {
    if (files.length > GROUP_FILES_OVER && !detail.fileRows) return lines;
    lines.push("", `| File | Status | ${ctx.linesHeader} | Review |`, "| --- | --- | --- | --- |");
    for (const file of files) lines.push(fileRow(file, ctx));
    return lines;
  }

  lines.push("", `| Folder | Files | ${ctx.linesHeader} |`, "| --- | --- | --- |");
  for (const [key, members] of [...groups].sort(([a], [b]) => byPath(a, b))) {
    const sum = sumCounts(members, ctx);
    lines.push(`| ${folderText(key, true)} | ${members.length} | +${sum.added} −${sum.removed} |`);
  }
  if (!detail.fileRows) return lines;
  for (const [key, members] of [...groups].sort(([a], [b]) => byPath(a, b))) {
    // A Markdown heading, not a nested <details>: inside an HTML block backslash escapes don't
    // apply, so a folder name in a <summary> could add HTML there.
    lines.push(
      "",
      `#### ${folderText(key, false)} (${count(members.length, "file")})`,
      "",
      `| File | Status | ${ctx.linesHeader} | Review |`,
      "| --- | --- | --- | --- |",
      ...members.map((file) => fileRow(file, ctx)),
    );
  }
  return lines;
}

function renderTickets(tickets: TicketCoverage): string {
  const lines = [`### Ticket coverage (${midLine(clip(tickets.provider, 50))})`, ""];
  if (tickets.tickets.length === 0) {
    lines.push(tickets.notice === undefined ? "No linked tickets." : `_${tickets.notice}_`);
    return lines.join("\n");
  }
  lines.push("| Ticket | Coverage | Notes |", "| --- | --- | --- |");
  for (const ticket of tickets.tickets.slice(0, LIST_LIMIT)) {
    const name = `${link(clip(ticket.key, 50), ticket.url)} ${midLine(clip(ticket.title, 120))}`;
    const missing = ticket.missing ?? [];
    const notes = [
      ...(ticket.note === undefined || ticket.note === "" ? [] : [midLine(clip(ticket.note, 300))]),
      ...missing.slice(0, MISSING_PER_TICKET).map((text) => `Missing: ${midLine(clip(text, 200))}`),
      ...(missing.length > MISSING_PER_TICKET
        ? [`…and ${count(missing.length - MISSING_PER_TICKET, "more missing requirement")}`]
        : []),
    ];
    lines.push(`| ${name} | ${COVERAGE_TEXT[ticket.coverage]} | ${notes.join("<br>")} |`);
  }
  if (tickets.tickets.length > LIST_LIMIT) {
    lines.push("", `…and ${count(tickets.tickets.length - LIST_LIMIT, "more ticket")}.`);
  }
  if (tickets.footnote !== undefined) lines.push("", `_${tickets.footnote}_`);
  return lines.join("\n");
}

const CHECK_RESULT = { pass: "Pass", fail: "Fail", inconclusive: "Inconclusive" } as const;
const CHECK_EFFECT = { blocking: "Blocking", should_fix: "Should fix", none: "—" } as const;

/** A check name as the config allows it, so it can sit in a code span without being escaped. */
const CHECK_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** The named-check table. Reasons are model output, so they're escaped. */
function renderChecks(checks: SummaryChecks, handle: string | undefined): string {
  const lines = ["### Checks", "", "| Check | Result | Counts as |", "| --- | --- | --- |"];
  for (const row of checks.rows) {
    const name = CHECK_NAME.test(row.name) ? `\`${row.name}\`` : "a check";
    const reason = row.reason === "" ? "" : `<br>${midLine(clip(row.reason, 300))}`;
    const counts = row.overridden ? "Overridden" : CHECK_EFFECT[row.effect];
    lines.push(`| ${name} | ${CHECK_RESULT[row.result]}${reason} | ${counts} |`);
  }
  const command =
    handle !== undefined && SLUG.test(handle)
      ? `\`@${handle} override\` and the check's name`
      : "`override` and the check's name";
  lines.push(
    "",
    `_An error check that fails or is inconclusive blocks the merge. A warning check that fails or is inconclusive is a should-fix. Inconclusive never counts as a pass. Someone with write access can clear one with ${command}. The pull request's author can only when \`decline.blocking_by\` lets them decline a blocking finding._`,
  );
  return lines.join("\n");
}

/**
 * The verification plan (NIC-1242): each scenario's goal, whether an existing test covers it,
 * its steps and what to expect. Every piece is model output, so it's escaped as text. The heading
 * and the note say it's a suggested plan that nothing ran, so it can't read as a result. The
 * `verify-plan` command and `lgtmoose plan` (NIC-1284) render the head's plan with it too, so all
 * three show the same text.
 */
export function renderVerifyPlan(plan: VerifyPlan): string {
  const head = [
    "### How to verify (suggested plan)",
    "",
    "_A plan to confirm the change works, suggested from the diff. Nothing here was run, and it doesn't affect the decision._",
  ].join("\n");
  const blocks: string[] = [];
  let length = head.length;
  for (const [i, scenario] of plan.scenarios.entries()) {
    const covered =
      scenario.test === undefined
        ? "manual"
        : `covered by an existing test: ${midLine(clip(scenario.test, 200))}`;
    const block = [
      `${i + 1}. **${midLine(clip(scenario.goal, 200))}** (${covered})`,
      ...scenario.steps.map((step, j) => `   ${j + 1}. ${inline(clip(step, 300))}`),
      "",
      `   _Expected:_ ${midLine(clip(scenario.expected, 300))}`,
    ].join("\n");
    if (length + block.length + 2 > VERIFY_PLAN_SECTION_LIMIT) {
      const left = plan.scenarios.length - i;
      blocks.push(`…and ${count(left, "more scenario")}.`);
      break;
    }
    blocks.push(block);
    length += block.length + 2;
  }
  return [head, ...blocks].join("\n\n");
}

/** The planned files this run didn't read (`SummaryInput.notReviewed`), by path. */
function notReviewedOf(input: Pick<SummaryInput, "notReviewed">): Set<string> {
  return new Set(input.notReviewed ?? []);
}

/**
 * How each file was handled, for the changes table. A planned file whose batch didn't finish is
 * `not reviewed` (NIC-1733), never its planned depth.
 */
function reviewColumn(input: SummaryInput): Map<string, string> {
  const { plan } = input;
  const notReviewed = notReviewedOf(input);
  const review = new Map<string, string>();
  for (const planned of plan.files) {
    review.set(
      planned.file.path,
      notReviewed.has(planned.file.path) ? NOT_REVIEWED_TEXT : DEPTH_TEXT[planned.depth],
    );
  }
  for (const skipped of plan.skipped) {
    review.set(
      skipped.file.path,
      skipped.newCode === true
        ? `skipped (${SKIP_TEXT[skipped.reason]}, new code)`
        : `skipped (${SKIP_TEXT[skipped.reason]})`,
    );
  }
  return review;
}

/** Most providers listed in the usage footer; a deploy config rarely has more. */
const USAGE_LIMIT = 10;

/** `12.3k`, `1.2M`: token counts short enough for a footer line. */
function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${Math.round(n)}`;
}

/**
 * The `$` of a money amount LGTMoose writes (NIC-1716, NIC-1756): escaped only when its paragraph
 * has another `$`, from any text. GitHub reads inline math only between two `$` in one paragraph,
 * so one alone is safe, and it reads cleanly in raw text and email.
 */
function dollarSign(escape: boolean): string {
  return escape ? "\\$" : "$";
}

/** An estimated cost to the cent; one under half a cent isn't shown as nothing. */
function estimate(usd: number, escapeDollar: boolean): string {
  const dollar = dollarSign(escapeDollar);
  if (usd > 0 && usd < 0.005) return `est. < ${dollar}0.01`;
  return `est. ${dollar}${usd.toFixed(2)}`;
}

/** `120.0k in (100.0k cached)`: input with its cached part, when there was one. */
function inputTokens(entry: ProviderUsage): string {
  const cached = entry.cachedInputTokens > 0 ? ` (${compact(entry.cachedInputTokens)} cached)` : "";
  return `${compact(entry.inputTokens)} in${cached}`;
}

/**
 * The footer: per provider, tokens in (cached ones included, and counted on their own) and out,
 * the estimated cost, who pays (not for the author's own credentials), and limit hits and
 * fallbacks when there were any. Provider ids come from the deploy config, but are escaped all
 * the same.
 */
function renderUsage(usage: readonly ProviderUsage[]): string | undefined {
  if (usage.length === 0) return undefined;
  const shown = usage.slice(0, USAGE_LIMIT);
  // The line is one paragraph: another cost, or a `$` in a name it shows, keeps each `$` escaped.
  const escapeDollar =
    shown.length > 1 ||
    shown.some(
      (entry) =>
        entry.authorCredential !== true && `${entry.providerId}${entry.payer ?? ""}`.includes("$"),
    );
  const parts = shown.map((entry) => {
    const details = [
      `${inputTokens(entry)}, ${compact(entry.outputTokens)} out`,
      estimate(entry.costUsd, escapeDollar),
    ];
    if (entry.authorCredential !== true) {
      details.push(entry.payer === undefined ? "payer unknown" : midLine(clip(entry.payer, 50)));
    }
    if (entry.limitHits > 0) details.push(count(entry.limitHits, "limit hit"));
    if (entry.fallbacks > 0) details.push(count(entry.fallbacks, "fallback"));
    const name =
      entry.authorCredential === true ? "author's credential" : midLine(clip(entry.providerId, 50));
    return `${name} (${details.join(", ")})`;
  });
  if (usage.length > USAGE_LIMIT) parts.push(`${usage.length - USAGE_LIMIT} more`);
  // Plain Markdown, not <sub>: inside HTML, backslash escapes may not apply.
  return `_Model usage, costs estimated at configured or list prices: ${parts.join(" · ")}_`;
}

/**
 * Run details (NIC-1639): convention files left out, the learnings applied, batches and model usage, in
 * one collapsed block near the end. The HTML holds only fixed text; what's inside follows a blank
 * line, so it's Markdown and its escapes apply. Left out when there's nothing to put in it.
 */
function renderRunDetails(input: SummaryInput): string | undefined {
  const lines: string[] = [];
  const omitted = input.conventionFilesOmitted ?? [];
  if (omitted.length > 0) {
    lines.push(
      `- **Convention files left out** (over the file count or total size limit): ${count(omitted.length, "file")}`,
      ...bullets(omitted, LIST_LIMIT, codeSpan),
    );
  }
  const copies = input.conventionFilesCopies ?? [];
  if (copies.length > 0) {
    lines.push(
      `- **Convention files skipped as copies** (same rules as a file the review read): ${count(copies.length, "file")}`,
      ...bullets(copies, LIST_LIMIT, codeSpan),
    );
  }

  const parts = lines.length === 0 ? [] : [lines.join("\n")];
  const learnings = renderLearningsApplied(input.learningsApplied ?? []);
  if (learnings !== undefined) parts.push(learnings);
  const batches = renderBatches(input.batches ?? []);
  if (batches !== undefined) parts.push(batches);
  const usage = renderUsage(input.usage ?? []);
  if (usage !== undefined) parts.push(usage);
  if (parts.length === 0) return undefined;
  return [
    "<details>",
    "<summary>Run details</summary>",
    "",
    parts.join("\n\n"),
    "",
    "</details>",
  ].join("\n");
}

/** How many CI signals the summary names before it says "N more". */
const CI_SHOWN = 8;

/** The summary's line for failing CI, and which open findings explain one of them. */
function renderCiSignals(input: SummaryInput): string | undefined {
  const signals = input.ci ?? [];
  if (signals.length === 0) return undefined;
  const shown = signals.slice(0, CI_SHOWN);
  const parts = shown.map((signal) => {
    const where =
      signal.path === undefined
        ? ""
        : ` (${codeSpan(clip(signal.path, 120))}${signal.line === undefined ? "" : `:${signal.line}`})`;
    return `${codeSpan(clip(signal.name, 80))} ${midLine(clip(signal.state, 40))}${where}`;
  });
  if (signals.length > shown.length) parts.push(`${signals.length - shown.length} more`);
  const known = new Set(signals.map((signal) => signal.name));
  const explained = new Map<string, number>();
  for (const finding of input.findings) {
    const name = finding.explains_check;
    if (name === undefined || !known.has(name)) continue;
    explained.set(name, (explained.get(name) ?? 0) + 1);
  }
  const cites = [...explained.entries()].map(([name, n]) => {
    const noun = n === 1 ? "finding explains" : "findings explain";
    return `${n} ${noun} ${codeSpan(clip(name, 80))}`;
  });
  const extra = cites.length === 0 ? "" : ` ${cites.join(", ")}.`;
  return `_CI signals: ${parts.join("; ")}.${extra}_`;
}

function hasWalkthrough(input: SummaryInput): boolean {
  const walkthrough = input.walkthrough;
  return (
    walkthrough !== undefined &&
    (walkthrough.summary.trim() !== "" || walkthrough.groups.some((g) => g.files.length > 0))
  );
}

/**
 * The walkthrough (NIC-1641): its summary as one line of prose, then a table of area, files and
 * what changed. Model text is escaped with `inline`, code spans included. Paths are code
 * (`codeSpan`). The block opens expanded; `trimOwnComment` drops it from the comments later
 * reviews read, as it does the summary's other `<details>` blocks.
 */
function renderWalkthrough(walkthrough: Walkthrough): string {
  const lines = ["<details open>", "<summary>Walkthrough</summary>", ""];
  const summary = inline(clip(walkthrough.summary, WALKTHROUGH_SUMMARY));
  if (summary !== "") lines.push(summary, "");
  const groups = walkthrough.groups.filter((group) => group.files.length > 0);
  if (groups.length > 0) {
    lines.push("| Area | Files | What changed |", "| --- | --- | --- |");
    for (const group of groups.slice(0, WALKTHROUGH_ROWS)) {
      const files = group.files
        .slice(0, WALKTHROUGH_FILES_SHOWN)
        .map((path) => pathCell(clip(path, ITEM_LENGTH)));
      const more = group.files.length - WALKTHROUGH_FILES_SHOWN;
      if (more > 0) files.push(`and ${more} more`);
      lines.push(
        `| ${midLine(clip(group.area, WALKTHROUGH_CELL))} | ${files.join(", ")} | ${midLine(clip(group.change, WALKTHROUGH_CELL))} |`,
      );
    }
    if (groups.length > WALKTHROUGH_ROWS) {
      lines.push("", `…and ${count(groups.length - WALKTHROUGH_ROWS, "more area")}.`);
    }
    lines.push("");
  }
  lines.push("</details>");
  return lines.join("\n");
}

function renderAt(
  input: SummaryInput,
  ctx: Context,
  detail: Detail,
  cut: readonly string[],
): string {
  const sections = ["## LGTMoose review", renderHeader(input)];
  if (detail.walkthrough && input.walkthrough !== undefined && hasWalkthrough(input)) {
    sections.push(renderWalkthrough(input.walkthrough));
  }
  sections.push(renderChanges(input, ctx, detail));
  if ((input.modeChanges?.length ?? 0) > 0) sections.push(renderModes(input.modeChanges ?? []));
  sections.push(renderStatus(input));
  for (const notice of input.notices ?? []) sections.push(`_${midLine(clip(notice, 300))}_`);
  const ci = renderCiSignals(input);
  if (ci !== undefined) sections.push(ci);
  const retired = renderShadowRetired(input.shadowRetired, input.commandHandle);
  if (retired !== undefined) sections.push(retired);
  const findings = renderFindings(
    input.findings,
    detail.findingRows,
    input.blockers,
    input.outdated,
    input.ackOrg,
  );
  if (findings !== undefined) sections.push(findings);
  if (input.threadsUnread !== undefined) {
    sections.push(threadsUnreadText(input.threadsUnread, input.commandHandle));
  }
  if (input.tickets !== undefined) sections.push(renderTickets(input.tickets));
  if (input.checks !== undefined && input.checks.rows.length > 0) {
    sections.push(renderChecks(input.checks, input.commandHandle));
  }
  if (
    detail.verifyPlan &&
    input.verifyPlan !== undefined &&
    input.verifyPlan.scenarios.length > 0
  ) {
    sections.push(renderVerifyPlan(input.verifyPlan));
  }
  const details = renderRunDetails(input);
  if (details !== undefined) sections.push(details);
  const handle = renderCommandHandle(input.commandHandle);
  if (handle !== undefined) sections.push(handle);
  if (cut.length > 0) {
    sections.push(`_Left out to stay under GitHub's comment size limit: ${cut.join(", ")}._`);
  }
  return `${sections.join("\n\n")}\n`;
}

/** What a detail level leaves out compared with the full comment, for the note at the end. */
function cutAt(input: SummaryInput, detail: Detail): string[] {
  const cut: string[] = [];
  if (!detail.walkthrough && hasWalkthrough(input)) cut.push("the walkthrough");
  if (!detail.fileTable) cut.push("the file table");
  else if (!detail.fileRows && input.files.length > GROUP_FILES_OVER) cut.push("the per-file rows");
  if (input.findings.length > detail.findingRows) {
    cut.push(detail.findingRows === 0 ? "the findings list" : "part of the findings list");
  }
  if (!detail.verifyPlan && (input.verifyPlan?.scenarios.length ?? 0) > 0) {
    cut.push("the verification plan");
  }
  return cut;
}

const CUT_NOTE =
  "\n_The rest of this comment was cut to stay under GitHub's comment size limit._\n";

/** Closes a collapsed block the cut left open, so the note after it isn't hidden in it. */
const CLOSE_DETAILS = "\n\n</details>";

/**
 * Last resort when even the least detailed comment is too long (very long ticket lists, say):
 * keeps whole lines from the top, where the headline is, and says the rest was cut. Cutting at a
 * line keeps every escape and table row intact. A `<details>` block the cut opens and doesn't
 * close is closed. Only the renderer's own fixed lines are a bare `<details>` or
 * `<details open>`: untrusted text is
 * escaped.
 */
function cutToFit(text: string, max: number): string {
  const room = max - CUT_NOTE.length - CLOSE_DETAILS.length - 1;
  if (room <= 0) return text.slice(0, Math.max(0, max));
  const end = text.lastIndexOf("\n", room);
  const kept = text.slice(0, end > 0 ? end : room);
  const open =
    (kept.match(/^<details(?: open)?>$/gm)?.length ?? 0) -
    (kept.match(/^<\/details>$/gm)?.length ?? 0);
  return `${kept}${open > 0 ? CLOSE_DETAILS : ""}\n${CUT_NOTE}`;
}

/**
 * Renders the PR's summary comment from review data. It's a pure function of its input, with no
 * hidden markers: the poster finds the comment to edit by the ID it stored, and the same data
 * always gives the same comment. Untrusted text (the walkthrough, paths, finding titles,
 * lockfile notes, ticket titles) is escaped so it can't add HTML, links, images or mentions;
 * code spans in finding titles stay code, the walkthrough's are escaped, and paths are shown as
 * code. `trimOwnComment` knows the `<details>` blocks here by their opening lines.
 *
 * The comment stays under GitHub's limit: when it's too long, the walkthrough, per-file rows and
 * findings list are dropped in turn, and the comment says what was left out.
 */
export function renderSummary(input: SummaryInput, options: RenderOptions = {}): string {
  const max = options.maxLength ?? GITHUB_COMMENT_LIMIT;
  const ctx: Context = {
    review: reviewColumn(input),
    counts: new Map(input.files.map((file) => [file, lineCounts(file)])),
    linesHeader: input.coverage?.kind === "incremental" ? "Lines in PR" : "Lines",
  };
  let last = "";
  for (const detail of DETAIL_LEVELS) {
    last = renderAt(input, ctx, detail, cutAt(input, detail));
    if (last.length <= max) return last;
  }
  return cutToFit(last, max);
}
