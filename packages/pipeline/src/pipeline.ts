import { lstat } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import {
  describeUsedSettings,
  parseRepoConfigYaml,
  VERIFY_APP_NAME,
  VERIFY_APPS_LIMITS,
  type RepoConfig,
  type SettingDescription,
} from "@lgtmoose/config";
import {
  bootstrapOutputSchema,
  citedCode,
  codeOccurrence,
  commentTitle,
  countFindings,
  decide,
  dedupeFindings,
  explanationSchema,
  fingerprint,
  fingerprintParts,
  isMoneyOrSecurity,
  judgementSchema,
  mergeSameIssue,
  normalizeCode,
  placeText,
  recheckOutputSchema,
  reviewerOutputSchema,
  verifierOutputSchema,
  severityRank,
  MAX_TICKET_GAPS,
  codeNames,
  coverageLevel,
  missingCore,
  namedChecksOutputSchema,
  namesNothing,
  ticketCoverageSchema,
  keepPrFiles,
  walkthroughSchema,
  type BootstrapCandidate,
  type Explanation,
  type Finding,
  type FindingBlocker,
  type FindingCounts,
  type DroppedFinding,
  type FindingPlace,
  type MergedFinding,
  type HoldReason,
  type RecheckReason,
  type Judgement,
  type Verdict,
  type NamedChecksOutput,
  type SettledCheck,
  type TicketCoverageResult,
  type VerifyPlan,
  type Walkthrough,
  type FingerprintParts,
  type KnownFinding,
  type ReviewDecision,
  type Severity,
} from "@lgtmoose/core";
import type { CloneOptions, FileDiff, ModeChange, Repo } from "@lgtmoose/git";
import { hasTextAtHead, reviewDiff } from "@lgtmoose/git";
import { HarnessError, type Harness, type HarnessUsage } from "@lgtmoose/harness";
import {
  NO_SCRIPT_OUTPUTS,
  parseGitattributes,
  planReview,
  readHeaders,
  readingDepth,
  scriptOutputMatcher,
  skipClassifier,
  type Batch,
  type GeneratedAttribute,
  type Plan,
  type PlannedFile,
  type ReadingDepth,
  type ScriptOutput,
} from "@lgtmoose/planner";
import {
  BOOTSTRAPPER_TIER,
  EXPLAINER_TIER,
  RECHECK_TIER,
  REPLY_JUDGE_TIER,
  NAMED_CHECKS_TIER,
  TICKET_CHECKER_TIER,
  VERIFIER_TIER,
  VERIFY_PLANNER_TIER,
  WALKTHROUGH_TIER,
  buildReviewerParts,
  buildWalkthroughPrompt,
  buildVerifierPrompt,
  clipBatchNotes,
  codeExcerpt,
  renderBatch,
  selectRulePacks,
  settleFindings,
  verifierRuns,
  verdictsForRun,
  verificationNotice,
  placeFindings,
  quotes,
  relatedCodeIn,
  readDirectoryConventionsAt,
  readReviewConventionsAt,
  scopedConventionsFor,
  verifyPlanAnswerSchema,
  type ConventionFile,
  type GeneratedChange,
  type PromptLearning,
  type PullRequestComment,
  type RelatedCode,
  type RulePack,
} from "@lgtmoose/roles";
import { screenPlannedScenarios, type PlannedScenarios } from "@lgtmoose/verify-scenarios";
import {
  GITHUB_COMMENT_LIMIT,
  SUMMARY_MARKER_ROOM,
  renderHeadline,
  renderFailedChecks,
  renderGuardedHeld,
  renderHeld,
  renderSummary,
  trimOwnComment,
  type HumanApprovalMatch,
  type MoneyReason,
  type ProviderUsage,
  type RoleBatches,
  type SummaryCoverage,
  type SummaryInput,
  type TicketCoverage,
} from "@lgtmoose/summary";
import {
  ciForSummary,
  failedCheckNames,
  linkExplainsCheck,
  redactCiSignals,
  type CiSignal,
} from "./ci.js";
import {
  describeKinds,
  detectInjection,
  type InjectionKind,
  type TextInjection,
} from "./injection.js";
import { humanApprovalMatch } from "./human-approval.js";
import {
  requiredChecksBranch,
  type PullComment,
  type PullReader,
  type PullRequest,
  type PullTarget,
} from "./pull.js";
import {
  isOwnComment,
  reviewerMisses,
  type OtherReviewerFinding,
  type ReviewerMiss,
} from "./other-reviewers.js";
import { relatedCodeByBatch } from "./related-code.js";
import { categoriesOf, withCategories } from "./rule-categories.js";
import {
  MAX_CHECKED_CONFIG,
  REPO_CONFIG_PATH,
  checkChangedConfig,
  configFindingProblems,
} from "./config-check.js";
import {
  detectSecrets,
  isDetectorFinding,
  MAX_SECRET_FINDINGS,
  maskUrlPasswords,
  SECRETS_CATEGORY,
  unquotedTokens,
} from "./secrets.js";

/** Everything a dry run touches outside its own process. Tests pass fakes. */
export interface ReviewDeps {
  github: PullReader;
  /** Clones the PR's repository (see `cloneAtSha` in @lgtmoose/git). */
  clone(options: CloneOptions): Promise<Repo>;
  /** The repository URL to clone, without credentials. */
  cloneUrl(target: PullTarget): string;
  token: string;
  harness: Harness;
  /** A fresh, empty directory for the checkout, and how to remove it. */
  workDir(): Promise<{ dir: string; remove(): Promise<void> }>;
  /** Progress for the person running it, on stderr. Never receives a secret or model output. */
  progress(line: string): void;
  /**
   * The learnings each batch's prompt gets (see `PrepareDeps.learnings`). Left out, prompts have
   * none, as for `lgtmoose review --dry-run`; the learning-speed evals pass their own store.
   */
  learnings?: LearningsForBatch;
}

export interface ReviewOptions {
  target: PullTarget;
  /** Model name or alias for the reviewer, passed to the harness as is. */
  model: string;
  /** Deadline for each batch's run. */
  batchTimeoutMs: number;
  /** Cap on the reviewer's thinking tokens. Unset keeps the model's own thinking. */
  thinkingTokens?: number;
  /** Groups this run's transcripts. */
  runId: string;
  /**
   * The verifier (NIC-1239). Set, and each new finding is checked on the deep tier before the
   * report is built. Unset, findings are posted as the reviewer wrote them.
   */
  verifier?: { harness: Harness; model: string; thinkingTokens?: number; timeoutMs?: number };
  /**
   * Set, a full review also writes the walkthrough (NIC-1641, `wantsWalkthrough`), as the
   * workflow does, on this `model`: a harness ignores a run's tier, so name a fast one. The dry
   * run sets it; the evals don't, so their findings and cost are the review's alone.
   */
  walkthrough?: { model: string };
}

export interface BatchReport {
  index: number;
  files: string[];
  /** Skipped without a model call: every file in it was only moved. */
  skipped?: true;
  /** Skipped without a model call: an earlier run reviewed every file in it already. */
  done?: true;
  /** Why the batch failed. Undefined when it was reviewed. */
  error?: string;
  /**
   * What the reviewer noted for the cross-file pass (`BatchOutcome.notes`), with `files` the
   * input `collectBatchNotes` takes. Model output: leads, not facts.
   */
  notes?: string[];
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

export interface DroppedReport {
  finding: Finding;
  /**
   * `duplicate`: already raised on the PR or in this run. `misplaced`: not on a batch file.
   * `merged` (NIC-1220): the same issue as another of this run's findings, which lists its place.
   * `read_before` (NIC-2365): a new nit on lines an earlier review read, unchanged since.
   */
  reason: "duplicate" | "misplaced" | "merged" | "read_before";
}

/** A new finding to record, with its fingerprint and, when merged (NIC-1220), its other places. */
export interface PostedFinding {
  finding: Finding;
  fingerprint: string;
  /** The other places of the same issue, listed in its body (NIC-1220). Left out: none. */
  alsoAt?: FindingPlace[];
}

export interface ReviewReport {
  target: PullTarget;
  pr: Pick<PullRequest, "title" | "author" | "headSha" | "baseSha" | "baseRef" | "headRef">;
  /** Findings that would be posted as inline comments. */
  inline: Finding[];
  /** Findings that would go in the review body: outside the diff, or quoting the wrong line. */
  body: Finding[];
  dropped: DroppedReport[];
  /** Findings past the per-batch limit, least severe first. */
  overLimit: number;
  decision: ReviewDecision;
  /**
   * Whether every batch was reviewed and nothing the planner flagged (new code it skipped,
   * lockfile notes) is left for a person. False also holds approval.
   */
  complete: boolean;
  batches: BatchReport[];
  /**
   * What the walkthrough's run used (`runReview` with `ReviewOptions.walkthrough`), apart from the
   * batches'. Undefined when it didn't run, failed or reported none.
   */
  walkthroughUsage?: HarnessUsage;
  plan: { reviewed: number; skipped: number };
  /** How many planned files the run didn't read: a batch failed, waited or wasn't run. */
  filesUnread: number;
  /** The summary comment that would be posted. */
  summary: string;
  /**
   * The summary's first line (NIC-1639): the decision, the open findings and what the run
   * covered, for the top of the review body. When no open finding explains the decision and
   * `held` doesn't either, it also gives `decisionReason`, as Markdown (NIC-2089).
   */
  headline: string;
  /**
   * The review body's sentence after the one that says what the review means. On a COMMENT
   * review, why it didn't approve (NIC-1715): the holds (`renderHeld`), then our open money or
   * security findings at should-fix or above (NIC-1766, `renderGuardedHeld`). On an approval,
   * the CI checks prepare read as failed on the head (NIC-1716, `renderFailedChecks`).
   * Undefined for another event, or with nothing to say.
   */
  held?: string;
  /** The open findings `summary` lists, by severity, for the check run's title. */
  openCounts: FindingCounts;
  /**
   * Why the run decided as it did, for the check run's title when no open finding explains it
   * (NIC-1647, NIC-2089): one of the summary's reasons, in plain text, and how many others the
   * summary gives. On a request for changes, it's what blocks. Undefined when it gives none.
   */
  decisionReason?: { text: string; others: number };
  /** Whether the run reviewed only what changed since the last review. */
  kind: "full" | "incremental";
  /**
   * This run's new findings (`inline` and `body`), each with its fingerprint, to record. One
   * merged from several places (NIC-1220) has the others in `alsoAt`.
   */
  posted: PostedFinding[];
  /**
   * Earlier findings the reviewer raised again at a higher severity (a duplicate matched to
   * the finding itself): counted at that severity, and to store with it.
   */
  escalated: { fingerprint: string; severity: Severity }[];
  /**
   * Earlier open findings (by stored fingerprint) one of this run's findings was matched to:
   * the reviewer raised them again at this head. A finding someone says is fixed stays open
   * when it's here.
   */
  reraised: string[];
  /** Files a batch of this run reviewed (not done by blob, not failed). */
  reviewedNow: string[];
  /** File versions this run reviewed, to record so a later run can skip them. */
  reviewedFiles: ReviewedFile[];
  /** Other reviewers' open findings counted in the decision (`FinishOptions.others`). */
  others: number;
  /** Linked tickets' missing core requirements counted as should-fix (`FinishOptions.tickets`). */
  ticketGaps: number;
  /** Other reviewers' findings on files we reviewed that none of ours is near: for evals. */
  misses: ReviewerMiss[];
}

/** A file version a run reviewed, and how closely. */
export interface ReviewedFile {
  path: string;
  blobSha: string;
  /** The base side's version (the merge base's), when there is one. */
  baseBlobSha: string | undefined;
  depth: ReadingDepth;
}

/** A finding an earlier run posted that's still open, with its recorded fingerprint. */
export interface EarlierFinding {
  finding: Finding;
  fingerprint: string;
  /** Its inline review comment's GitHub ID, when it has one: that comment stands for it. */
  commentId?: number;
  /**
   * Its other places (NIC-1220), as followed to this head: a re-raise at any of them is matched
   * to it. Left out: none, or none of them could be followed.
   */
  alsoAt?: readonly FindingPlace[];
  /**
   * False when its place at this head isn't known: its line is gone, or it wasn't followed (a
   * closed finding on a file the PR no longer changes). Today's code at its recorded place says
   * nothing about it, so it's only matched by its stored fingerprint and comment ID. That's
   * also so for one whose commit is gone: it can't be followed exactly.
   */
  followed?: boolean;
}

/** A fingerprint and severity we have stored for one of our findings on the PR. */
export interface StoredSeverity {
  fingerprint: string;
  severity: Severity;
}

export interface FinishOptions {
  /**
   * Findings earlier runs posted that are still open. They count towards the decision and are
   * listed in the summary; a new finding with the same fingerprint isn't posted again.
   */
  earlier?: readonly EarlierFinding[];
  /**
   * Findings a person resolved or declined, followed to this head where their lines can be
   * (see `EarlierFinding.followed`). The person's decision wins: a re-raise matching one (its
   * fingerprint, stored or at its place now, or a duplicate of its comment) is dropped, and
   * doesn't count.
   */
  closed?: readonly EarlierFinding[];
  /**
   * The severity each of our recorded findings is stored at. A new finding with one's
   * fingerprint (an outdated one raised again) is counted at the more severe of the two, as
   * it's stored.
   */
  stored?: readonly StoredSeverity[];
  /**
   * Our findings whose cited line is gone at head (`outdated`, NIC-1124), still unresolved. Most
   * don't count towards the decision. A money or security one at should-fix or above
   * (`isMoneyOrSecurity`, NIC-1769) does, at its own severity, and is listed, until the recheck
   * closes it or a person resolves or declines it. They're only counted: a new finding is never
   * matched to one, and one raised again (the same fingerprint) is counted once, as the new one.
   * One raised again under a new fingerprint (its code moved or changed, NIC-1775) isn't matched,
   * so it's listed and counted twice, as the new one and as the outdated one, until the outdated
   * one closes. The decision is the same, since both hold approval.
   */
  outdated?: readonly EarlierFinding[];
  /**
   * Our comments on findings closed as fixed, left out of the duplicate check so that one raised
   * again reopens. A nit that matches one is posted wherever it is (NIC-2365).
   */
  fixedComments?: readonly PullComment[];
  /**
   * Other reviewers' open findings (`otherReviewerFindings`): they count towards the decision
   * and are listed in the summary, but aren't posted or recorded as ours. Our duplicates of
   * them are already dropped, since their comments are among the PR's.
   */
  others?: readonly OtherReviewerFinding[];
  /**
   * None of the review threads could be read, or `some` weren't, one of `others`' among them: a
   * resolved one may be counted. The summary says so, and `misses` is left empty (NIC-2295).
   */
  threadsUnread?: "all" | "some";
  /**
   * Our blocking or protected findings whose review thread is resolved, but not by someone it
   * counts for (the PR's author, or someone without write access): they stay open, and the
   * summary says why.
   */
  heldResolutions?: number;
  /**
   * Our GitHub App's ID: the prompt-injection detector leaves our own comments out, since they
   * can quote what it flagged.
   */
  ourAppId?: number;
  /** Ticket coverage (NIC-839), when a ticket provider is configured. */
  tickets?: TicketReview;
  /**
   * Named checks from the base branch (NIC-1241), already settled: the model's result, and
   * whether an override cleared it. Empty when the repository configures none.
   */
  checks?: readonly SettledCheck[];
  /**
   * How many verify findings are open and blocking on the PR (NIC-1380): failed scenarios of a
   * verify run with `verify.blocking`. Each counts as a blocking finding, and the summary says
   * why. Verify findings without it never count.
   */
  verifyBlocking?: number;
  /**
   * The verification plan for this head (NIC-1242), on a repository that opted in. Model output,
   * shown in the summary as a plan: nothing in the decision reads it.
   */
  verifyPlan?: VerifyPlan;
  /**
   * The walkthrough (NIC-1641): what the PR does and its changes by area, model output. Files
   * the PR doesn't change are dropped, and so is a row left with none. Shown in the summary only:
   * nothing in the decision reads it.
   */
  walkthrough?: Walkthrough;
  /**
   * Review batches a spend cap kept from running (NIC-1079), and what the summary says about it:
   * which cap and when it resets. They count as not reviewed, so the review is incomplete and
   * their files are reviewed by the next run, but not as failed. The reason is LGTMoose's own
   * text, with no text from users or GitHub: its one amount's `$` isn't escaped (NIC-1756).
   */
  spendCap?: { batches: readonly number[]; reason: string };
  /**
   * Batches that ran on the PR author's own credentials only (`access.whenLimited` of
   * `next-personal` or `wait`) and ended with every one limited, busy or unusable, as the
   * workflow recorded (`runKeys().batchWaitedOnAuthor`): the summary says they wait on the
   * author, and the review is incomplete. Any other batch with no output keeps its own error.
   */
  waitedOnAuthor?: {
    batches: readonly number[];
    /** From when a limited credential of theirs is used again, when that's known (NIC-2560). */
    until?: Date;
  };
  /** Notes for the summary about how the run started (`SummaryInput.notices`), such as CI. */
  notices?: readonly string[];
  /**
   * A large PR whose head no full review has read (NIC-1643): a clean result comments instead of
   * approving (`DecisionContext.fullReviewRequired`), and the summary says to ask for one.
   */
  fullReviewRequired?: boolean;
  /**
   * With `fullReviewRequired`: this commit had a full review already, whatever became of it, so
   * none is queued by itself (NIC-2581). The summary and the review body say so.
   */
  fullReviewTried?: boolean;
  /**
   * With `fullReviewRequired`, where the last full review can still count (NIC-2610): what the
   * summary and the review body say of the review that comes (`SummaryInput.fullReviewOrFiles`).
   */
  fullReviewOrFiles?: { files?: number | "some" };
  /**
   * The PR is large (`review.full_before_approval_lines`): while something else holds approval,
   * the summary says that the full review comes last (NIC-2607). `queues`: LGTMoose would queue
   * that review by itself, so the summary may say so. `byHand`: it queues none for this PR, also
   * once nothing else holds approval. `mayCount`: the last full review can still count when little
   * changed since (NIC-2610), so another one isn't certain.
   */
  largePr?: { queues: boolean; byHand?: true; mayCount?: true };
  /** The PR is a draft now, as GitHub says at the decision (`DecisionContext.draft`). */
  draft?: boolean;
  /**
   * The handle that works here, for the summary's pointer to the commands: the App's slug, else
   * the deployment's first alias (`SummaryInput.commandHandle`).
   */
  commandHandle?: string;
  /** The repository's owner, where the deployment has several tenants (`SummaryInput.ackOrg`). */
  ackOrg?: string;
  /**
   * The run's model usage per provider (NIC-1507), with each one's estimated cost and who pays,
   * for the summary's usage line. Left out, or empty: no usage line.
   */
  usage?: readonly ProviderUsage[];
  /** The run's batches by role (NIC-2612), for the summary's run details. */
  batches?: readonly RoleBatches[];
  /**
   * The fingerprints of the PR's findings retired from shadow mode since its last full review
   * (NIC-1141). The summary counts those this run doesn't raise again (raised again, they're
   * posted now), and says nothing on a full review that ran in full: it's the full review asked
   * for.
   */
  shadowRetired?: readonly string[];
  /**
   * Why each of our open findings can't close yet (NIC-1202), by fingerprint: the summary's
   * findings list says so, and who can unblock it. Left out: it says nothing of the kind.
   * `recheck`: what the last recheck said (NIC-2353), untrusted, for the summary only.
   */
  blockers?: ReadonlyMap<string, FindingBlocker & { recheck?: RecheckReason }>;
  /**
   * For a run that reviews no code at a head reviewed before (a claims-only recheck, NIC-1206):
   * whether that head's review was complete. It changes only findings' states, so an incomplete
   * review stays incomplete: the run neither approves past it nor calls itself complete.
   * `baseChanged`: it's incomplete because the PR's base gave the diff something it didn't see.
   */
  reviewedBefore?: { complete: boolean; baseChanged?: true };
  /**
   * For such a run: the files of the commit that nobody read, since its review skipped them and the
   * plan no longer does (NIC-2604). The summary names them. `holds`: they're why `reviewedBefore`
   * is incomplete, or part of it; not when our approval of the commit stands.
   */
  skippedUnread?: { files: readonly string[]; holds: boolean };
  /**
   * The run read only the files an earlier review of this commit missed (NIC-2568): the summary
   * and the review body say so.
   */
  restOnly?: true;
  /**
   * The run read again only the files that changes since the last full review could affect
   * (NIC-2610): the summary and the review body say so.
   */
  rereadOnly?: true;
  /**
   * The run read only the files an earlier review of this commit missed, and that review no longer
   * counts (NIC-2568): nothing says the other files were read, so this one is incomplete.
   */
  earlierGone?: true;
  /**
   * The PR's last reviewed head, which an incremental review compared with (NIC-1639): the
   * summary and the review body say the run reviewed the changes since it. Ignored on a full
   * review.
   */
  since?: string;
}

/** The walkthrough with only the files the PR changes (`keepPrFiles`), for the summary. */
function prWalkthrough(
  walkthrough: Walkthrough | undefined,
  prepared: Pick<PreparedReview, "files" | "prFiles">,
): { walkthrough?: Walkthrough } {
  if (walkthrough === undefined) return {};
  const kept = keepPrFiles(
    walkthrough,
    new Set((prepared.prFiles ?? prepared.files).map((file) => file.path)),
  );
  return kept === undefined ? {} : { walkthrough: kept };
}

/**
 * What a run covered, for the summary and the review body (NIC-1639): no code on a claims-only
 * recheck, or on a run that compared the reviewed commit with itself and planned no files, such
 * as one for a reply or an `explain` (NIC-2559); else the prepared kind, with the commit an
 * incremental review compared with.
 */
function runCoverage(
  prepared: Pick<PreparedReview, "kind" | "prFiles" | "jobs" | "plan" | "pr">,
  options: Pick<FinishOptions, "reviewedBefore" | "since" | "restOnly" | "rereadOnly">,
): SummaryCoverage {
  const prFiles = prepared.prFiles === undefined ? {} : { prFiles: prepared.prFiles.length };
  if (
    options.reviewedBefore !== undefined ||
    (prepared.kind === "incremental" &&
      options.since === prepared.pr.headSha &&
      prepared.plan.files.length === 0)
  ) {
    return { kind: "recheck", ...prFiles };
  }
  if (prepared.kind === "full") return { kind: "full" };
  // The related code its prompts had (NIC-1657).
  const relatedFunctions = prepared.jobs.reduce(
    (sum, job) => sum + relatedCodeIn(job.prompt ?? ""),
    0,
  );
  return {
    kind: "incremental",
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.restOnly === true ? { rest: true as const } : {}),
    ...(options.rereadOnly === true ? { reread: true as const } : {}),
    ...prFiles,
    ...(relatedFunctions === 0 ? {} : { relatedFunctions }),
  };
}

/** What a batch a spend cap kept from running reports as its error. */
export const SPEND_CAP_ERROR = "not run: a spend cap was reached";

/** What a batch that ran out of its author's own credentials reports as its error (`waitedOnAuthor`). */
export const AUTHOR_CREDENTIALS_ERROR = "not reviewed: waiting on the author's credentials";

/**
 * The tickets a PR names and how the ticket checker found the PR covers them (NIC-839), for the
 * summary and the decision. The checker's checklists are model output: only their missing core
 * requirements count, as should-fix findings, at most `MAX_TICKET_GAPS` per review.
 */
export interface TicketReview {
  /** The provider's name, such as Linear. */
  provider: string;
  tickets: {
    key: string;
    title: string;
    url?: string;
    /** The checker's checklist. Undefined when the check failed or didn't run (`note` says). */
    coverage?: TicketCoverageResult;
    /** Why there's no checklist, in plain code text. */
    note?: string;
  }[];
  /**
   * Tickets whose text the prompt-injection detector flagged (`scanText`): they hold approval,
   * like a flagged PR description.
   */
  injected: { key: string; kinds: InjectionKind[] }[];
  /**
   * Whether the summary may show ticket text: titles, links, the checker's notes and the missing
   * requirements (which paraphrase the ticket). False on a public repository unless the operator
   * opts in (`tickets.detailsOnPublicRepos`): then only each key, its coverage level and how
   * many core requirements look missing are shown, since the comment is public and the tickets
   * may not be.
   */
  details: boolean;
  /**
   * Why no tickets were read, in plain code text, such as "ticket coverage runs only for pull
   * requests by the repository's owners, members and collaborators". It names no keys.
   */
  notice?: string;
}

/** A ticket key as providers give them; anything else isn't shown in the decision's reasons. */
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/;

/**
 * The ticket review's should-fix gaps (missing core requirements, at most `MAX_TICKET_GAPS`)
 * and its table for the summary.
 */
function ticketParts(tickets: TicketReview | undefined): {
  gaps: number;
  table: TicketCoverage | undefined;
} {
  if (tickets === undefined) return { gaps: 0, table: undefined };
  const missing = tickets.tickets.flatMap((ticket) =>
    ticket.coverage === undefined ? [] : missingCore(ticket.coverage),
  );
  const gaps = Math.min(missing.length, MAX_TICKET_GAPS);
  const { details } = tickets;
  // Ours when there's no checklist; otherwise the checker's summary, if any, and only with
  // details: it paraphrases the ticket. Without details, just how many look missing.
  const noteOf = (ticket: TicketReview["tickets"][number]): { note?: string } => {
    if (ticket.note !== undefined) return { note: ticket.note };
    if (details)
      return ticket.coverage?.summary === undefined ? {} : { note: ticket.coverage.summary };
    const count = ticket.coverage === undefined ? 0 : missingCore(ticket.coverage).length;
    return count === 0
      ? {}
      : {
          note: `${count} core requirement${count === 1 ? "" : "s"} look${count === 1 ? "s" : ""} missing`,
        };
  };
  return {
    gaps,
    table: {
      provider: tickets.provider,
      ...(tickets.notice === undefined ? {} : { notice: tickets.notice }),
      tickets: tickets.tickets.map((ticket) => ({
        key: ticket.key,
        // A public repository's summary names the key only: no title, link or requirement text.
        title: details ? ticket.title : "",
        ...(details && ticket.url !== undefined ? { url: ticket.url } : {}),
        coverage: ticket.coverage === undefined ? "not_checked" : coverageLevel(ticket.coverage),
        ...noteOf(ticket),
        ...(details && ticket.coverage !== undefined
          ? { missing: missingCore(ticket.coverage).map((req) => req.text) }
          : {}),
      })),
      footnote:
        `Coverage is a model's reading of the diff against each ticket, so check it. ` +
        `Each missing core requirement counts as a should-fix finding, up to ${MAX_TICKET_GAPS} per review` +
        (missing.length > MAX_TICKET_GAPS ? ` (${missing.length} found)` : "") +
        "; it never blocks the merge on its own." +
        (details
          ? ""
          : " This repository is public, so tickets' titles and requirements aren't shown."),
    },
  };
}

/** What a ticket gap or a failed warning check counts as: never failing the check (NIC-2364). */
const ONLY_HOLDS = { severity: "should_fix", onlyHolds: true } as const;

/** The summary table for settled named checks, and what they add to the decision. */
function namedCheckParts(checks: readonly SettledCheck[] | undefined): {
  blocking: number;
  shouldFix: number;
  rows: readonly SettledCheck[];
  reasons: string[];
  /** The first of `reasons` that blocks the merge, if any does. */
  blockingReason: string | undefined;
} {
  const rows = checks ?? [];
  const reasonOf = (check: SettledCheck) => {
    const how = check.result === "fail" ? "failed" : "was inconclusive";
    const counts = check.effect === "blocking" ? "which blocks the merge" : "which is a should-fix";
    return `check ${check.name} ${how}, ${counts} (see Checks)`;
  };
  const blocking = rows.filter((check) => check.effect === "blocking");
  return {
    blocking: blocking.length,
    shouldFix: rows.filter((check) => check.effect === "should_fix").length,
    rows,
    reasons: rows.filter((check) => check.effect !== "none").map(reasonOf),
    blockingReason: blocking[0] === undefined ? undefined : reasonOf(blocking[0]),
  };
}

/** A file the PR changes, as `PreparedReview.prFiles` keeps it: enough to list and fetch it. */
export type PrFile = Pick<FileDiff, "path" | "oldPath" | "status" | "submodule"> & {
  oldBlob?: string | undefined;
  newBlob?: string | undefined;
};

/** A repository's own rules as read at the PR's base, within their limits. Untrusted text. */
export interface RepoRules {
  /** The files every batch gets (`readReviewConventionsAt`). */
  conventions: ConventionFile[];
  /**
   * The directory files any batch got, and those above the carried findings' files, once each
   * (`readDirectoryConventionsAt`). `directoryConventionsFor` picks the ones for a file.
   */
  directoryConventions: ConventionFile[];
  /**
   * The files whose front matter names globs, when a file under review matches them.
   * `scopedConventionsFor` picks the ones for a file. Undefined in runs prepared before it was
   * added: those have them in `conventions`.
   */
  scopedConventions?: ConventionFile[];
  /** Its own rule packs (`./rules/*.md`), without the built-in and private ones. */
  rulePacks: RulePack[];
}

/**
 * Everything the review knows once the PR is cloned and planned, before any model runs. It's
 * plain JSON, so the workflow can write it to S3 in the prepare step and read it back in the
 * post step (NIC-811); the dry run keeps it in memory.
 */
export interface PreparedReview {
  target: PullTarget;
  pr: PullRequest;
  comments: PullComment[];
  /** The App's bot login (`PrepareOptions.ownLogin`), when prepare knew it. */
  ownLogin?: string;
  config: RepoConfig;
  /** The PR's merge base, from `reviewDiff`. */
  mergeBase: string;
  files: FileDiff[];
  /**
   * Every file the PR changes against the merge base, whatever `kind` (`ReviewDiff.prFiles`,
   * without hunks): `files` is only part of it on an incremental review. The named checks
   * (NIC-1241) and the ticket checker (NIC-1307) judge the whole PR from these, and the checkout
   * is sealed with their blobs when either runs. Undefined in runs prepared before it was added:
   * `files` stands in.
   */
  prFiles?: PrFile[];
  /**
   * The whole PR's file mode changes (NIC-2327), for the summary: no prompt has them. Undefined
   * in runs prepared before it was added, and when there are none.
   */
  modeChanges?: ModeChange[];
  plan: Plan;
  conventionFilesOmitted: string[];
  /**
   * Convention files left out as copies of one that was read (NIC-1486). Undefined in runs
   * prepared before it was added: those listed copies in `conventionFilesOmitted`.
   */
  conventionFilesCopies?: string[];
  /** Rule-pack entries or rules left out, and why (see `selectRulePacks`). */
  rulePackProblems?: string[];
  /**
   * The repository's own rules the reviewer had, for the verifier step, which has no checkout
   * (NIC-2073). Undefined in runs prepared before it was added: not known, rather than none.
   */
  repoRules?: RepoRules;
  /** One entry per planned batch, in order. */
  jobs: BatchJob[];
  /**
   * The part of every batch's prompt that they all share (the role and the built-in and
   * private rule packs, see `buildReviewerParts`), sent as the harness's `system` so it's
   * prompt-cached. Each job's `prompt` is the rest. Undefined in runs prepared before it was
   * split out, whose prompts are whole.
   */
  reviewerSystem?: string;
  /**
   * Conventions, the PR and its general comments: untrusted, and byte-identical on every batch,
   * so the harness can send it once and read it from the cache (`buildReviewerParts`). Inline
   * comments stay in the batch's `prompt`. Undefined when only one batch reviews: its prompt
   * starts with this text instead.
   */
  reviewerShared?: string;
  /**
   * `incremental`: only the files whose PR change moved since each was last reviewed (see
   * `reviewDiff`). `full`: the whole PR, also when no file has a usable earlier review.
   */
  kind: "full" | "incremental";
  /** Why an incremental review became a full one: the last reviewed commit is gone. */
  fallbackReason?: string;
  /**
   * Planned files that need no model run: an earlier run reviewed the same blob at least as
   * closely (see `PrepareOptions.reviewed` and `resumed`), with the depth it read them at.
   * Their batches leave them out of the prompt.
   */
  done: { path: string; depth: ReadingDepth }[];
  /**
   * Findings earlier, unposted runs found on `done` files, posted with this run's: one entry per
   * resumed batch, with the files of it that are done here, so each is placed on its own files
   * and keeps its own per-batch limit.
   */
  carried: CarriedBatch[];
  /**
   * Files covered at this head without a review: their PR change hasn't moved since they were
   * last reviewed (see `ReviewDiff.unchanged`). Recorded at this head with the depth they were
   * read at, so later runs compare with this head.
   */
  unchanged: ReviewedFile[];
  /**
   * Files of `files` an earlier posted review read in full (`PrepareOptions.earlierReads`,
   * NIC-2365): the lines at head that aren't as it read them, and whether it read the old side's
   * lines too. A file whose earlier read can't be shown isn't listed. Undefined: none can.
   */
  readBefore?: ReadBefore[];
  /**
   * Files the PR no longer changes at all though it did at an earlier review, with the lines it
   * added then and no longer does: reported in the summary, nothing to review in them.
   */
  noLongerChanged: { path: string; lines: string[] }[];
  /**
   * Failing checks and required checks that have not passed, read at prepare (NIC-1240).
   * Capped and redacted. The reviewer sees the text; the summary names the checks. Absent when
   * none were read. The sandbox does not fetch them.
   */
  ci?: CiSignal[];
}

/** What an earlier review read of a file (`PreparedReview.readBefore`). */
export interface ReadBefore {
  path: string;
  /** Lines at head that changed since. Every other line at head was read as it is. */
  changed: number[];
  /** The base side is the version it read, and the PR deletes no line it didn't delete then. */
  oldSide: boolean;
}

/**
 * One batch to review: its prompt, `skipped` when every file in it was only moved, or `done`
 * when an earlier run already reviewed every file in it at the same blob.
 */
export interface BatchJob {
  index: number;
  files: string[];
  /** The reviewer prompt, for the batch's files that aren't done. Undefined otherwise. */
  prompt?: string;
  /** The IDs of the learnings in its prompt, for their findings' outcomes (NIC-1081). */
  learningIds?: string[];
  /**
   * The files the reviewer must touch with a tool call, or its run fails as `shallow`
   * (`mustReadOf`, or `generatedMustRead` for the batch with no files). Undefined: no check.
   */
  mustRead?: string[];
  /** In place of `mustRead`: deleted files, one of which it must search for (`generatedMustSearch`). */
  mustSearch?: string[];
  skipped?: true;
  done?: true;
}

/**
 * Of the files a batch reviews, those the reviewer must touch with a Read, Grep, Glob or Bash
 * call, or its run fails as `shallow` (`HarnessRunOptions.mustTouch`): the ones read at full
 * depth (not moves or mechanical edits, which only need a glance), with text at head
 * (`hasTextAtHead`: not deleted, binary or a submodule) and at least one hunk in the diff (not a
 * mode-only change or an empty new file). Empty when none are: such a batch has no check.
 * Symlinks are left out in the sandbox, which removes them from the checkout (`dropSymlinks`).
 * Files the planner skips (lockfiles, generated, vendored and the like) are in no batch; a PR that
 * changes only those has its own list (`generatedMustRead`).
 */
export function mustReadOf(files: readonly Pick<PlannedFile, "file" | "depth">[]): string[] {
  return files
    .filter(
      (planned) =>
        planned.depth === "full" && hasTextAtHead(planned.file) && planned.file.hunks.length > 0,
    )
    .map((planned) => planned.file.path);
}

/** A resumed batch's findings, and the files of it that are done here. */
export interface CarriedBatch {
  files: string[];
  findings: Finding[];
}

/** A file version an earlier run reviewed, and how closely. */
export interface ReviewedBlob {
  path: string;
  blobSha: string;
  /** The base side's version it was read against; both sides must match to count as read. */
  baseBlobSha: string | undefined;
  depth: ReadingDepth;
  /** The head of the run that recorded it: where the file's PR change was last reviewed. */
  reviewedAt: string;
}

/**
 * One batch a run finished but never posted (it was stopped, superseded or failed later on):
 * the files it covered, at the blobs and depth it saw them, and what it found on them.
 */
export interface ResumedWork {
  files: {
    path: string;
    oldBlob: string | undefined;
    newBlob: string | undefined;
    depth: ReadingDepth;
  }[];
  findings: Finding[];
  /**
   * Its findings on files the PR didn't change (a broken use of a generated file, NIC-1767), with
   * the generated files that run's plan skipped, at their blobs: carried only while each of those
   * is the same here (NIC-1774), so one about an older regeneration isn't posted.
   */
  outside?: { findings: Finding[]; generated: { path: string; newBlob: string | undefined }[] };
}

export interface PrepareOptions {
  /**
   * Each path's latest version a posted run reviewed (see `reviewedBlobOf`). A planned file at
   * that version is done, if it was read at least as closely as this plan reads it; on an
   * incremental review, a PR file outside the range that isn't covered is planned too.
   */
  reviewed?: readonly ReviewedBlob[];
  /**
   * What the reviews posted on the PR read, to leave out new nits on unchanged lines (NIC-2365):
   * `reviewed`, or for a full review nobody asked for, what `reviewed` would be. Left out: every
   * nit is kept, as on a full review a person asks for.
   */
  earlierReads?: readonly ReviewedBlob[];
  /** Unposted runs' finished batches: their files are done and their findings carried over. */
  resumed?: readonly ResumedWork[];
  /**
   * Review threads (by their first comment's ID) left out of the reviewer's context: our
   * findings someone says are fixed. Without our comment, the reviewer isn't told not to raise
   * them again, so it checks the code at head on its own (see `ReviewReport.reraised`). They
   * still count for duplicate checks.
   */
  hiddenThreads?: ReadonlySet<number>;
  /** False for a run that drops the review batches: finds no related code for their prompts. */
  relatedCode?: boolean;
  /** Org-level default rule pack IDs applied when `.lgtmoose.yaml` omits `rulepacks`. */
  defaultRulepacks?: readonly string[];
  /**
   * The App's bot login, `<slug>[bot]`: its comments are ours, and are trimmed as such
   * (`trimOwnComment`), and its replies aren't known findings. Left out, ours are treated as any
   * bot's.
   */
  ownLogin?: string;
}

/** What one batch's reviewer run returned. Findings are placed and checked in `finishReview`. */
export interface BatchOutcome {
  index: number;
  /** The model's findings, validated with `reviewerOutputSchema`. Undefined when it failed. */
  findings?: Finding[];
  /**
   * The reviewer's notes for the cross-file pass, within the soft limits (`clipBatchNotes`).
   * Model output: untrusted, like the findings.
   */
  notes?: string[];
  /** Why the batch failed. */
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/** How many comments of each kind are read for context and duplicate checks. */
const COMMENT_LIMIT = 200;
/** Longest comment body passed to the model as context. */
const COMMENT_BODY_LIMIT = 4000;

/** Holds the summary doesn't get as one of the decision's plain reasons (`holdReasons`). */
type HoldSaidElsewhere = "incomplete" | "full_review_required" | "human_approval_required";

/**
 * Why a run held approval. `incomplete` is spelled out from the batches and the plan instead,
 * `full_review_required` by the summary (`SummaryInput.awaitsFullReview`), with the command, and
 * `human_approval_required` by the summary too (`SummaryInput.humanApproval`), with the paths.
 */
const HOLD_TEXT: Record<Exclude<HoldReason, HoldSaidElsewhere>, string> = {
  prompt_injection: "a prompt-injection attempt was flagged",
  approve_disabled: "approvals are turned off (gate.approve: false)",
  draft: "LGTMoose never approves a draft, and decides again once it's marked ready for review",
};

/** Why a hit outside the diff held approval, for the summary. Logins are shown only if valid. */
function injectionReason(hit: TextInjection): string {
  let where = "the PR's description";
  if (hit.source === "title") where = "the PR's title";
  if (hit.source === "comment") {
    const login = hit.author ?? "";
    // The summary escapes it besides.
    where = `a comment by ${/^[A-Za-z0-9-]+(\[bot\])?$/.test(login) ? login : "an unknown author"}`;
  }
  if (hit.source === "ci") {
    const name = (hit.author ?? "").trim();
    // Names are one line by the time they're stored (`clean`). The summary escapes the rest, so
    // a real check name such as `build (pull_request)` can be shown.
    where =
      name !== "" && name.length <= 100 && !/[\r\n]/.test(name)
        ? `CI output from ${name}`
        : "CI output";
  }
  return `${HOLD_TEXT.prompt_injection} in ${where}: ${describeKinds(hit.kinds)}`;
}

/**
 * The review body's sentence after its meaning (`ReviewReport.held`): a COMMENT review's holds
 * and the money or security findings that hold it, or an approval's failed CI checks. The
 * approval stands either way (NIC-1716).
 */
function heldOf(
  decision: ReviewDecision,
  slug: string | undefined,
  ci: readonly CiSignal[] | undefined,
  ownOpen: readonly Finding[],
  /** Those of `ownOpen` whose cited line is gone at head (NIC-1769). */
  outdated: ReadonlySet<Finding>,
  /** What of `gate.human_approval` the PR matched (NIC-1983). */
  humanApproval: HumanApprovalMatch | undefined,
  /** `FinishOptions.fullReviewTried`. */
  fullReviewTried: boolean,
  /** `FinishOptions.largePr.byHand`. */
  fullReviewByHand: boolean,
  orFiles: FinishOptions["fullReviewOrFiles"],
): { held?: string } {
  if (decision.outcome === "skipped") return {};
  let held: string | undefined;
  if (decision.event === "COMMENT") {
    // Our open money or security findings at should-fix or above (NIC-1766): each holds approval
    // as any should-fix does, and the review names them, outdated ones too (NIC-1769).
    const guarded = renderGuardedHeld(
      ownOpen
        .filter((finding) => finding.severity !== "nit" && isMoneyOrSecurity(finding.rule_category))
        .map((finding) => (outdated.has(finding) ? { ...finding, outdated: true } : finding)),
    );
    const parts = [
      renderHeld(decision.holds, slug, humanApproval, fullReviewTried, fullReviewByHand, orFiles),
      guarded,
    ].filter((part): part is string => part !== undefined);
    held = parts.length === 0 ? undefined : parts.join(" ");
  } else if (decision.event === "APPROVE") held = renderFailedChecks(failedCheckNames(ci ?? []));
  return held === undefined ? {} : { held };
}

/** The summary's lines for a hold: one per flagged text for a prompt-injection hold. */
function holdReasons(hold: HoldReason, injected: readonly TextInjection[]): string[] {
  if (
    hold === "incomplete" ||
    hold === "full_review_required" ||
    hold === "human_approval_required"
  ) {
    return [];
  }
  if (hold === "prompt_injection") return injected.map(injectionReason);
  return [HOLD_TEXT[hold]];
}

/** The blob ID of a path at a commit, when it's a regular file. */
async function blobAt(repo: Repo, sha: string, path: string): Promise<string | undefined> {
  const entry = await repo.git(["ls-tree", "-z", sha, "--", path]);
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(entry);
  return match?.[2];
}

/**
 * The repo config from the base commit, not the PR's head: a PR could otherwise change what is
 * skipped or how it's judged. Defaults when the base has no `.lgtmoose.yaml`.
 */
export async function baseConfig(
  repo: Repo,
  baseSha: string,
  defaultRulepacks?: readonly string[],
): Promise<RepoConfig> {
  const blob = await blobAt(repo, baseSha, ".lgtmoose.yaml");
  const options = defaultRulepacks === undefined ? {} : { defaultRulepacks };
  if (blob === undefined) return parseRepoConfigYaml(undefined, options);
  const content = (await repo.readBlobs([blob])).get(blob);
  return parseRepoConfigYaml(content?.toString("utf8"), options);
}

/**
 * What the settings `.lgtmoose.yaml` uses at any of these commits mean (NIC-2333), for the
 * reviewer and the recheck: our own descriptions, nothing from the file. A copy that's missing,
 * over `MAX_CHECKED_CONFIG` bytes or can't be read adds none. Never fails.
 */
export async function repoSettingsAt(
  repo: Repo,
  commits: readonly string[],
): Promise<SettingDescription[]> {
  const texts = new Map<string, string>();
  for (const commit of new Set(commits)) {
    try {
      const blob = await blobAt(repo, commit, REPO_CONFIG_PATH);
      if (blob === undefined || texts.has(blob)) continue;
      // Its size first, so a huge one is never read into memory.
      const size = Number((await repo.git(["cat-file", "-s", blob])).trim());
      if (!(size <= MAX_CHECKED_CONFIG)) continue;
      texts.set(blob, (await repo.readBlobs([blob])).get(blob)?.toString("utf8") ?? "");
    } catch {
      // Its settings go undescribed; the review goes on.
    }
  }
  return describeUsedSettings([...texts.values()]);
}

/** The root `.gitattributes` from the base commit (NIC-1201), for `linguist-generated`. */
async function baseGitattributes(repo: Repo, baseSha: string): Promise<GeneratedAttribute> {
  const blob = await blobAt(repo, baseSha, ".gitattributes");
  if (blob === undefined) return parseGitattributes(undefined);
  const content = (await repo.readBlobs([blob])).get(blob);
  return parseGitattributes(content?.toString("utf8"));
}

/** The most `package.json` files read for script outputs; a bigger repo reads none. */
const MAX_PACKAGE_MANIFESTS = 500;

/**
 * The files the base commit's `package.json` scripts write (NIC-1201), such as a codegen's
 * `-o ./src/generated.d.ts`. Never fails: a tree or manifest that can't be read adds nothing.
 */
async function baseScriptOutputs(repo: Repo, baseSha: string): Promise<ScriptOutput> {
  try {
    const listing = await repo.git(["ls-tree", "-r", "-z", baseSha]);
    const manifests: { dir: string; blob: string }[] = [];
    for (const entry of listing.split("\0")) {
      const match = /^(?:100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
      if (match === null) continue;
      const path = match[2] as string;
      if (path !== "package.json" && !path.endsWith("/package.json")) continue;
      if (path.split("/").includes("node_modules")) continue;
      manifests.push({
        dir: path.slice(0, -"package.json".length).replace(/\/$/, ""),
        blob: match[1] as string,
      });
    }
    if (manifests.length === 0 || manifests.length > MAX_PACKAGE_MANIFESTS) {
      return NO_SCRIPT_OUTPUTS;
    }
    const blobs = await repo.readBlobs(manifests.map((manifest) => manifest.blob));
    const packages = manifests.flatMap(({ dir, blob }) => {
      try {
        const parsed = JSON.parse(blobs.get(blob)?.toString("utf8") ?? "{}") as {
          scripts?: unknown;
        };
        const scripts = parsed.scripts;
        if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) return [];
        return [{ dir, scripts: scripts as Record<string, unknown> }];
      } catch {
        return [];
      }
    });
    return scriptOutputMatcher(packages);
  } catch {
    return NO_SCRIPT_OUTPUTS;
  }
}

/** What the planner reads from the base to tell generated files (NIC-1201). */
interface BaseClassifiers {
  generatedAttribute: GeneratedAttribute;
  scriptOutput: ScriptOutput;
}

/** Each clone's classifier inputs by base SHA, read once in a process that runs every stage. */
const classifiersByRepo = new WeakMap<Repo, Map<string, Promise<BaseClassifiers>>>();

/**
 * `linguist-generated` from the base's `.gitattributes` and what the base's package.json scripts
 * write, both from the base so a PR can't hide its own files by marking them generated. Read
 * once per clone and base: `finishReview` reuses what `prepareReview` read on the same `repo`.
 */
function baseClassifiers(repo: Repo, baseSha: string): Promise<BaseClassifiers> {
  let byBase = classifiersByRepo.get(repo);
  if (byBase === undefined) {
    byBase = new Map();
    classifiersByRepo.set(repo, byBase);
  }
  let classifiers = byBase.get(baseSha);
  if (classifiers === undefined) {
    classifiers = Promise.all([
      baseGitattributes(repo, baseSha),
      baseScriptOutputs(repo, baseSha),
    ]).then(([generatedAttribute, scriptOutput]) => ({ generatedAttribute, scriptOutput }));
    byBase.set(baseSha, classifiers);
  }
  return classifiers;
}

/**
 * Reads file contents from git blobs (never the working tree, where a path can be a symlink).
 * Blobs in `known` were read already and aren't read again.
 */
function lineReader(
  repo: Repo,
  known: ReadonlyMap<string, Buffer> = new Map(),
): (blob: string | undefined) => Promise<string[]> {
  const cache = new Map<string, Promise<string[]>>();
  return (blob) => {
    if (blob === undefined) return Promise.resolve([]);
    let lines = cache.get(blob);
    if (lines === undefined) {
      const content = known.get(blob);
      lines =
        content === undefined
          ? repo
              .readBlobs([blob])
              .then((blobs) => (blobs.get(blob)?.toString("utf8") ?? "").split("\n"))
          : Promise.resolve(content.toString("utf8").split("\n"));
      cache.set(blob, lines);
    }
    return lines;
  };
}

/**
 * The line that opens the prompt for AI agents at the end of LGTMoose's own inline comments
 * (`agentPromptBlock` in @lgtmoose/poster, NIC-1640).
 */
const OWN_AGENT_PROMPT = "<details>\n<summary>🤖 Prompt for AI agents</summary>";

/** A comment's body, trimmed as LGTMoose's own. Undefined when it isn't ours (`isOwnComment`). */
function ownCommentBody(comment: PullComment, ownLogin: string | undefined): string | undefined {
  return isOwnComment(comment, ownLogin) ? trimOwnComment(comment.body) : undefined;
}

/**
 * A bot comment's finding is the sentence before its collapsible detail. The `<details>` block
 * and HTML comments are the same text on every batch and are most of a busy PR's prompt, so
 * they are dropped before the length cut. A person's comment is left as they wrote it. The
 * prompt for AI agents of another LGTMoose, or of ours when `ownLogin` isn't known, is always
 * last in its comment and quotes the finding's text, which can hold a `</details>` of its own,
 * so everything from its opening line on is dropped first.
 */
function trimBotCommentBody(author: string, body: string): string {
  if (!author.endsWith("[bot]")) return body;
  const prompt = body.indexOf(OWN_AGENT_PROMPT);
  return (prompt === -1 ? body : body.slice(0, prompt))
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, "")
    .trim();
}

function contextComments(
  comments: readonly PullComment[],
  ownLogin: string | undefined,
): PullRequestComment[] {
  const kept: PullRequestComment[] = [];
  for (const comment of comments) {
    const body = (
      ownCommentBody(comment, ownLogin) ?? trimBotCommentBody(comment.author, comment.body)
    ).slice(0, COMMENT_BODY_LIMIT);
    if (body.trim() === "") continue;
    kept.push({
      author: comment.author,
      body,
      ...(comment.path === undefined ? {} : { path: comment.path }),
      ...(comment.line === undefined ? {} : { line: comment.line }),
    });
  }
  return kept;
}

/**
 * The PR's comments as the verifier gets them: the first 40, each cut to 2,000 characters. Our own
 * lose their prompt for AI agents and the rest `trimOwnComment` drops first (NIC-1654); anyone
 * else's, a bot's included, is as they wrote it, since it may answer a finding.
 */
export function verifierComments(
  prepared: Pick<PreparedReview, "comments" | "ownLogin">,
): PullRequestComment[] {
  return prepared.comments.slice(0, 40).map((comment) => ({
    author: comment.author,
    body: (ownCommentBody(comment, prepared.ownLogin) ?? comment.body).slice(0, 2000),
    ...(comment.path === undefined ? {} : { path: comment.path }),
    ...(comment.line === undefined ? {} : { line: comment.line }),
  }));
}

/** General comments, plus inline comments on one of the batch's paths (its name or its old one). */
function commentsForBatch(
  general: readonly PullRequestComment[],
  inline: readonly PullRequestComment[],
  batch: Batch,
): PullRequestComment[] {
  const paths = new Set<string>();
  for (const planned of batch.files) {
    paths.add(planned.file.path);
    if (planned.file.oldPath !== undefined) paths.add(planned.file.oldPath);
  }
  return [
    ...general,
    ...inline.filter((comment) => comment.path !== undefined && paths.has(comment.path)),
  ];
}

/** A comment as a known finding, with the code its title names unless it's ours on a finding. */
type KnownComment = KnownFinding & { names?: ReadonlySet<string> };

/**
 * Fingerprints for the comments already on the PR's diff, from anyone, so a finding someone
 * already raised isn't raised again. Comments on lines no longer in the diff are left out:
 * their code may have changed. So are our own replies: we only ever raise a finding in a
 * thread's first comment, and a reply that answers someone can be worded like another problem on
 * its line. Anyone else's reply stays, since a person can raise a second problem in one. A
 * comment that names nothing ("Why?", "Done.") is left out too, unless it's ours on an earlier
 * finding: it raises no problem, and would match any finding on the same code.
 */
async function knownFindings(
  comments: readonly PullComment[],
  files: ReadonlyMap<string, FileDiff>,
  readLines: (blob: string | undefined) => Promise<string[]>,
  ours: readonly EarlierFinding[],
  ownLogin: string | undefined,
): Promise<KnownComment[]> {
  const known: KnownComment[] = [];
  for (const comment of comments) {
    if (comment.inReplyTo !== undefined && isOwnComment(comment, ownLogin)) continue;
    if (comment.path === undefined || comment.line === undefined) continue;
    const file = files.get(comment.path);
    if (file === undefined) continue;
    const lines = await readLines(comment.side === "LEFT" ? file.oldBlob : file.newBlob);
    const start = comment.startLine ?? comment.line;
    const title = commentTitle(comment.body);
    const code = citedCode(lines, comment.line, start);
    const parts = fingerprintParts({
      path: comment.path,
      title,
      code,
      occurrence: codeOccurrence(lines, comment.line, start),
    });
    // Our comment on an earlier finding (by its GitHub ID) stands for it.
    const own =
      comment.id === undefined ? undefined : ours.find((entry) => entry.commentId === comment.id);
    if (own === undefined && namesNothing(title, code)) continue;
    if (own !== undefined) known.push({ fingerprint: own.fingerprint, parts });
    else known.push({ fingerprint: fingerprint(parts), parts, names: codeNames(title, code) });
  }
  return known;
}

/**
 * Our recorded findings as known findings for the duplicate check. Each is known under its
 * stored fingerprint, and, when its line was followed to this head, under the one at its place
 * now (a rename changes it), with its code there for fuzzy matches; protected categories only
 * ever match exactly. One that couldn't be followed is known by its stored fingerprint only:
 * the code at its recorded place may be something else now. `storedOf` gets each current
 * fingerprint that differs from the stored one, mapped to the stored one.
 *
 * A merged finding (NIC-1220) is also known at each of its other places followed to this head,
 * under the fingerprint at that place, mapped to its stored one: a re-raise of the same issue at
 * any of its places matches it instead of opening a new finding.
 */
async function recordedKnown(
  entries: readonly EarlierFinding[],
  partsOf: (finding: Finding) => Promise<FingerprintParts>,
  storedOf: Map<string, string>,
): Promise<KnownFinding[]> {
  const known = await Promise.all(
    entries.map(async (entry): Promise<KnownFinding[]> => {
      if (entry.followed === false) return [{ fingerprint: entry.fingerprint }];
      const at = async (finding: Finding): Promise<KnownFinding[]> => {
        const parts = await partsOf(finding);
        const here = fingerprint(parts);
        if (here === entry.fingerprint) return [{ fingerprint: here, parts }];
        storedOf.set(here, entry.fingerprint);
        return [
          { fingerprint: entry.fingerprint, parts },
          { fingerprint: here, parts },
        ];
      };
      const places = await Promise.all(
        (entry.alsoAt ?? []).map((place) => {
          // The same finding at that place: its own range, not the primary's.
          const there: Finding = {
            ...entry.finding,
            path: place.path,
            line: place.line,
            side: place.side,
          };
          delete there.start_line;
          if (place.start_line !== undefined) there.start_line = place.start_line;
          return at(there);
        }),
      );
      return [...(await at(entry.finding)), ...places.flat()];
    }),
  );
  return known.flat();
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function errorText(error: unknown): string {
  if (error instanceof HarnessError) return `${error.kind}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * The team's learnings for one batch: its files and its rendered diff, to rank against (see
 * `retrieveLearnings` in @lgtmoose/learnings, which the caller binds to the PR's org and repo).
 */
export type LearningsForBatch = (batch: {
  paths: readonly string[];
  diff: string;
}) => Promise<readonly PromptLearning[]>;

export interface PrepareDeps {
  github: PullReader;
  progress(line: string): void;
  /**
   * The learnings each batch's prompt gets. Left out, prompts have none. A retrieval that fails
   * is logged and the batch goes without: a review never fails for its learnings.
   */
  learnings?: LearningsForBatch;
}

/**
 * The skipped generated files the PR changes, not lockfiles, vendored or binary ones (NIC-1765):
 * the reviewers check the code that uses them.
 */
function generatedChanges(plan: Plan): GeneratedChange[] {
  return plan.skipped
    .filter((entry) => entry.reason === "generated")
    .map((entry) => ({
      path: entry.file.path,
      ...(entry.file.oldPath === undefined ? {} : { oldPath: entry.file.oldPath }),
      status: entry.file.status,
    }));
}

/**
 * The batch, with no files, that checks the code using the generated files when the PR changes
 * only skipped files (NIC-1768). It isn't in the plan: `finishReview` places its findings on it.
 */
function generatedUsesBatch(index: number): Batch {
  return { index, files: [], changedLines: 0 };
}

/** Most files a must-read list names: `batchInputSchema` takes no more. */
const MAX_MUST_READ = 1000;

/**
 * The files the reviewer of `generatedUsesBatch` must touch one of (NIC-1802): the changed
 * generated files with text at head. That shows it opened what the PR changed, not that it looked
 * for the code using it. Empty when none can be opened: see `generatedMustSearch`.
 */
function generatedMustRead(plan: Plan): string[] {
  return plan.skipped
    .filter((entry) => entry.reason === "generated" && hasTextAtHead(entry.file))
    .slice(0, MAX_MUST_READ)
    .map((entry) => entry.file.path);
}

/** The deleted generated files, one to search for when `generatedMustRead` is empty (NIC-2142). */
function generatedMustSearch(plan: Plan): string[] {
  return plan.skipped
    .filter((entry) => entry.reason === "generated" && entry.file.status === "deleted")
    .slice(0, MAX_MUST_READ)
    .map((entry) => entry.file.path);
}

/** Bytes looked at for a NUL, as git does, to tell a binary file. */
const BINARY_PROBE_BYTES = 8000;

/** How much of a file's start is kept for the generated-header check (as `readHeaders`). */
const HEADER_BYTES = 2048;

/**
 * Whether a path is written as the diff writes one: relative, `/`-separated, with no empty, `.`
 * or `..` segment and no backslash. `ls-tree` would read `./a.ts` or `a/../a.ts` as `a.ts`, so
 * another spelling of a file the PR changes could pass for an unchanged one.
 */
function isCanonicalPath(path: string): boolean {
  if (path.includes("\\")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Whether `text` names `path` as a whole path: after its start, whitespace, a backtick, a quote,
 * `(`, `[`, `<` or a `*` or `_` that opens emphasis, and not followed by more of a path (a sentence's
 * closing `.` or emphasis's closing `_` is fine). So `types.ts` isn't named by `src/types.ts`,
 * nor `gen.ts` by `gen.tsx`.
 */
export function namesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    const before = at === 0 ? "" : text.charAt(at - 1);
    // `*` or `_` only where it opens emphasis, so `api_types.ts` doesn't name `types.ts`.
    const opener = at < 2 ? "" : text.charAt(at - 2);
    const opens = /[*_]/.test(before) && (opener === "" || /[\s([*_]/.test(opener));
    const after = text.slice(at + path.length);
    if (
      (before === "" || opens || /[\s`'"([<]/.test(before)) &&
      /^(?:$|[^\w./-]|[._](?:$|[^\w/-]))/.test(after)
    ) {
      return true;
    }
  }
  return false;
}

/** The blob of a regular file at exactly `path` at `sha`, or undefined (missing, or an error). */
async function exactBlobAt(repo: Repo, sha: string, path: string): Promise<string | undefined> {
  try {
    const entry = await repo.git(["ls-tree", "-z", "--full-tree", sha, "--", `:(literal)${path}`]);
    const match = /^(?:100644|100755) blob ([0-9a-f]{40,64})\t([^\0]*)\0?$/.exec(entry);
    return match?.[2] === path ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

/** A text's line count: a final newline ends the last line rather than starting another. */
function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Whether a finding may be a broken use of a generated file the PR changes, in a hand-written
 * file the PR doesn't change (NIC-1767): it's on the new side of a path written as the diff
 * writes one, the PR doesn't change that path, and its title or body names one of those
 * generated files by its path (or old path). `generatedUsesOutsideDiff` decides which of these
 * go in the body; the verifier gets an excerpt of the file at head for each (NIC-1777).
 */
export function outsideDiffCandidate(
  prepared: Pick<PreparedReview, "plan" | "prFiles" | "files">,
): (finding: Finding) => boolean {
  const names = generatedChanges(prepared.plan).flatMap((file) =>
    file.oldPath === undefined ? [file.path] : [file.path, file.oldPath],
  );
  const changed = new Set(
    (prepared.prFiles ?? prepared.files).flatMap((file) =>
      file.oldPath === undefined ? [file.path] : [file.path, file.oldPath],
    ),
  );
  return (finding) =>
    finding.side === "RIGHT" &&
    isCanonicalPath(finding.path) &&
    !changed.has(finding.path) &&
    names.some((name) => namesPath(finding.title, name) || namesPath(finding.body, name));
}

/**
 * The findings, of those no batch could place, that are a broken use of a generated file the PR
 * changes in a hand-written file the PR doesn't change (NIC-1767), with the blob each is on at
 * head. They go in the review body. One qualifies when it's on the new side of a regular text
 * file at head that the PR doesn't change and the planner wouldn't skip, its title or body
 * names one of those generated files by its path (or old path), and its line is in the file.
 * Of several on the same line, from different batches say, the most severe is kept and the
 * others are `duplicates`.
 */
async function generatedUsesOutsideDiff(
  repo: Repo,
  prepared: PreparedReview,
  unplaced: readonly Finding[],
): Promise<{
  findings: Finding[];
  duplicates: Finding[];
  blobs: Map<string, string>;
  /** What was read of each blob, so it isn't read again. */
  contents: Map<string, Buffer>;
}> {
  const blobs = new Map<string, string>();
  const candidates = unplaced.filter(outsideDiffCandidate(prepared));
  if (candidates.length === 0) return { findings: [], duplicates: [], blobs, contents: new Map() };
  const { baseSha, headSha } = prepared.pr;
  const { generatedAttribute, scriptOutput } = await baseClassifiers(repo, baseSha);
  const paths = [...new Set(candidates.map((finding) => finding.path))];
  const shas = await Promise.all(paths.map((path) => exactBlobAt(repo, headSha, path)));
  const contents = await repo.readBlobs(shas.filter((sha) => sha !== undefined));
  const headers = new Map<string, string>();
  for (const [sha, content] of contents) {
    headers.set(sha, content.subarray(0, HEADER_BYTES).toString("utf8"));
  }
  const skipOf = skipClassifier(prepared.config.skip, {
    include: prepared.config.include,
    headers,
    generatedAttribute,
    scriptOutput,
  });
  const lineCounts = new Map<string, number>();
  paths.forEach((path, i) => {
    const sha = shas[i];
    const content = sha === undefined ? undefined : contents.get(sha);
    if (sha === undefined || content === undefined) return;
    const file: FileDiff = {
      path,
      status: "modified",
      oldBlob: sha,
      newBlob: sha,
      submodule: false,
      moved: false,
      mechanical: false,
      binary: content.subarray(0, BINARY_PROBE_BYTES).includes(0),
      hunks: [],
    };
    if (skipOf(file) !== undefined) return;
    blobs.set(path, sha);
    lineCounts.set(path, lineCount(content.toString("utf8")));
  });
  const byLine = new Map<string, Finding>();
  const duplicates: Finding[] = [];
  for (const finding of candidates) {
    if (finding.line > (lineCounts.get(finding.path) ?? 0)) continue;
    const key = `${finding.path}:${finding.line}`;
    const kept = byLine.get(key);
    if (kept === undefined || severityRank(finding.severity) < severityRank(kept.severity)) {
      byLine.set(key, finding);
      if (kept !== undefined) duplicates.push(kept);
    } else {
      duplicates.push(finding);
    }
  }
  return { findings: [...byLine.values()], duplicates, blobs, contents };
}

/**
 * Reads the PR's comments, config and conventions, plans it and builds each batch's prompt.
 * `repo` is the PR's head, cloned with the base SHA (see `runReview`); it isn't cloned here.
 */
export async function prepareReview(
  deps: PrepareDeps,
  target: PullTarget,
  repo: Repo,
  pr: PullRequest,
  options: PrepareOptions = {},
): Promise<PreparedReview> {
  const comments = await deps.github.comments(target, COMMENT_LIMIT);
  const config = await baseConfig(repo, pr.baseSha, options.defaultRulepacks);
  // With records, each file is compared with its own last review: a file whose batch failed
  // keeps the commit it was last reviewed at, so what changed since then is still reviewed.
  const reviewed = new Map((options.reviewed ?? []).map((entry) => [entry.path, entry]));
  const diff = await reviewDiff(repo, {
    baseSha: pr.baseSha,
    reviewedAt: new Map([...reviewed].map(([path, entry]) => [path, entry.reviewedAt])),
    // At the commit it was reviewed at, a file's change is told by its version on the base side.
    wasReviewedAs: (path, change) => {
      const entry = reviewed.get(path);
      return (
        entry?.blobSha === ((change && reviewedBlobOf(change)) ?? NOT_CHANGED) &&
        entry.baseBlobSha === change?.oldBlob
      );
    },
  });
  if (diff.fallbackReason !== undefined) deps.progress(diff.fallbackReason);
  const { files } = diff;
  const prFiles = new Map(diff.prFiles.map((file) => [file.path, file]));
  const unchanged = diff.unchanged.map((path) => {
    const file = prFiles.get(path);
    return {
      path,
      // The PR doesn't change the path at all now.
      blobSha: (file === undefined ? undefined : reviewedBlobOf(file)) ?? NOT_CHANGED,
      baseBlobSha: file?.oldBlob,
      // Every covered path has a record; without one, the lowest depth claims the least.
      depth: reviewed.get(path)?.depth ?? ("move" as const),
    };
  });
  const plan = await planFiles(repo, pr.baseSha, files, config);
  const conventions = await readReviewConventionsAt(
    repo,
    pr.baseSha,
    plan.files.map((planned) => planned.file.path),
    config.conventions,
  );
  const selected = await selectRulePacks(config.rulepacks, { repo, baseSha: pr.baseSha });
  for (const note of [...selected.warnings, ...selected.problems]) {
    deps.progress(`Rule packs: ${note}`);
  }
  const rulePacks = selected.packs;
  // A file whose earlier review can't be compared with (its commit is gone) is reviewed afresh,
  // as on a first review: an earlier record of its blob doesn't make it done. Duplicates of what
  // that review posted are dropped against our comments on the PR.
  const gone = new Set(diff.baselineGone ?? []);
  const read = readBefore(
    files.filter((file) => !gone.has(file.path)),
    options.earlierReads ?? [],
  );
  const { done, carried } = doneFiles(plan, {
    ...options,
    reviewed: (options.reviewed ?? []).filter((entry) => !gone.has(entry.path)),
  });
  deps.progress(
    `${count(plan.files.length, "file")} to review in ${count(plan.batches.length, "batch", "batches")}, ${plan.skipped.length} skipped${done.size > 0 ? `, ${done.size} already reviewed` : ""}.`,
  );

  const visible = contextComments(
    comments.filter((comment) => {
      const hidden = options.hiddenThreads;
      if (hidden === undefined) return true;
      const root = comment.inReplyTo ?? comment.id;
      return root === undefined || !hidden.has(root);
    }),
    options.ownLogin,
  );
  const generalComments = visible.filter((comment) => comment.path === undefined);
  const inlineComments = visible.filter((comment) => comment.path !== undefined);
  const ci = await readCiEvidence(deps, target, pr);
  const generated = generatedChanges(plan);
  const context = {
    pr: {
      title: pr.title,
      body: pr.body,
      author: pr.author,
      baseRef: pr.baseRef,
      headRef: pr.headRef,
    },
    conventions: conventions.shared,
    someScoped: conventions.scoped.length > 0,
    rulePacks,
    ...(ci.length === 0 ? {} : { ci }),
    ...(generated.length === 0 ? {} : { generated }),
  };
  const related =
    options.relatedCode === false
      ? new Map<number, RelatedCode[]>()
      : await relatedCodeByBatch(
          repo,
          { kind: diff.kind, config, plan, done: new Set(done.keys()) },
          (line) => deps.progress(line),
        );
  if (related.size > 0) {
    const fns = [...related.values()].reduce((sum, list) => sum + list.length, 0);
    deps.progress(`Related code to re-read: ${count(fns, "function")}.`);
  }
  // The same for every batch: it doesn't depend on the batch's files.
  let reviewerSystem: string | undefined;
  let reviewerShared: string | undefined;
  const jobs: BatchJob[] = [];
  // Any batch's directory convention files count, once each: a file one batch left out is listed
  // even when another batch got it.
  const omitted = new Set(conventions.omitted);
  const copies = new Set(conventions.copies);
  const directoryConventions = new Map<string, ConventionFile>();
  const keepDirectoryFiles = (read: readonly ConventionFile[]) => {
    for (const file of read) {
      // The total limit can cut a file shorter in one batch than in another: keep the longest.
      const kept = directoryConventions.get(file.path);
      if (kept === undefined || kept.text.length < file.text.length) {
        directoryConventions.set(file.path, file);
      }
    }
  };
  // One batch at a time: retrieval may call an embeddings provider.
  for (const batch of plan.batches) {
    const paths = batch.files.map((planned) => planned.file.path);
    if (batch.files.every((planned) => planned.depth === "move")) {
      jobs.push({ index: batch.index, files: paths, skipped: true });
      continue;
    }
    const todo = batch.files.filter((planned) => !done.has(planned.file.path));
    if (todo.every((planned) => planned.depth === "move")) {
      jobs.push({ index: batch.index, files: paths, done: true });
      continue;
    }
    const batchRelated = related.get(batch.index);
    const reviewBatch = {
      ...batch,
      files: todo,
      ...(batchRelated === undefined ? {} : { related: batchRelated }),
    };
    const todoPaths = todo.map((planned) => planned.file.path);
    const directory = await readDirectoryConventionsAt(repo, pr.baseSha, todoPaths, {
      globs: config.conventions,
      root: conventions.shared,
    });
    for (const path of directory.omitted) omitted.add(path);
    for (const path of directory.copies) copies.add(path);
    keepDirectoryFiles(directory.files);
    const learnings = await batchLearnings(deps, reviewBatch);
    // The keys at head, and those at the merge base for what the diff removes.
    const repoSettings = todo.some(
      ({ file }) => file.path === REPO_CONFIG_PATH || file.oldPath === REPO_CONFIG_PATH,
    )
      ? await repoSettingsAt(repo, [pr.headSha, diff.mergeBase])
      : [];
    const { system, shared, prompt } = buildReviewerParts({
      ...context,
      directoryConventions: directory.files,
      scopedConventions: scopedConventionsFor(conventions.scoped, todoPaths),
      comments: commentsForBatch(generalComments, inlineComments, reviewBatch),
      ...(learnings.length === 0 ? {} : { learnings }),
      ...(repoSettings.length === 0 ? {} : { repoSettings }),
      batch: reviewBatch,
    });
    reviewerSystem = system;
    reviewerShared = shared;
    const learningIds = learnings.flatMap((learning) =>
      learning.id === undefined ? [] : [learning.id],
    );
    const mustRead = mustReadOf(todo);
    jobs.push({
      index: batch.index,
      files: paths,
      prompt,
      ...(learningIds.length === 0 ? {} : { learningIds }),
      ...(mustRead.length === 0 ? {} : { mustRead }),
    });
  }
  // Carried findings are on files no batch reviews here, and the verifier checks them too.
  const underReview = new Set(plan.files.map((entry) => entry.file.path));
  for (const entry of carried) {
    const paths = entry.findings
      .map((finding) => finding.path)
      .filter((path) => underReview.has(path));
    const directory = await readDirectoryConventionsAt(repo, pr.baseSha, paths, {
      globs: config.conventions,
      root: conventions.shared,
    });
    keepDirectoryFiles(directory.files);
  }
  // Every file the PR changes is skipped, and some are generated (NIC-1768): one batch with no
  // files searches for the code that uses those, which no batch would check otherwise. Its
  // findings are on files outside the diff, so they go in the body (`generatedUsesOutsideDiff`).
  // Every file of the PR, not of this run: on an incremental run, files reviewed before are left
  // out of the plan, while skipped ones are planned again.
  const skippedPaths = new Set(plan.skipped.map((entry) => entry.file.path));
  const onlySkipped = diff.prFiles.every((file) => skippedPaths.has(file.path));
  if (onlySkipped && generated.length > 0) {
    const { system, shared, prompt } = buildReviewerParts({
      ...context,
      comments: generalComments,
      batch: generatedUsesBatch(0),
    });
    reviewerSystem = system;
    reviewerShared = shared;
    const mustRead = generatedMustRead(plan);
    const mustSearch = mustRead.length === 0 ? generatedMustSearch(plan) : [];
    jobs.push({
      index: 0,
      files: [],
      prompt,
      ...(mustRead.length === 0 ? {} : { mustRead }),
      ...(mustSearch.length === 0 ? {} : { mustSearch }),
    });
    deps.progress(
      `Only skipped files changed: one batch checks the code that uses ${count(generated.length, "generated file")}.`,
    );
  }
  // With one batch, no later batch reads the shared turn's cache, so the turn only adds cost.
  const reviewing = jobs.filter((job) => job.prompt !== undefined);
  if (reviewing.length === 1 && reviewing[0] !== undefined && reviewerShared !== undefined) {
    reviewing[0].prompt = `${reviewerShared}\n\n${reviewing[0].prompt}`;
    reviewerShared = undefined;
  }
  return {
    target,
    pr,
    comments,
    ...(options.ownLogin === undefined ? {} : { ownLogin: options.ownLogin }),
    config,
    mergeBase: diff.mergeBase,
    files,
    prFiles: diff.prFiles.map((file) => ({
      path: file.path,
      ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
      status: file.status,
      ...(file.oldBlob === undefined ? {} : { oldBlob: file.oldBlob }),
      ...(file.newBlob === undefined ? {} : { newBlob: file.newBlob }),
      submodule: file.submodule,
    })),
    ...(diff.modeChanges.length === 0 ? {} : { modeChanges: diff.modeChanges }),
    plan,
    conventionFilesOmitted: [...omitted],
    conventionFilesCopies: [...copies],
    rulePackProblems: selected.problems,
    repoRules: {
      conventions: conventions.shared,
      directoryConventions: [...directoryConventions.values()],
      scopedConventions: conventions.scoped,
      rulePacks: rulePacks.filter((pack) => pack.source === "repo"),
    },
    jobs,
    ...(reviewerSystem === undefined ? {} : { reviewerSystem }),
    ...(reviewerShared === undefined ? {} : { reviewerShared }),
    kind: diff.kind,
    ...(diff.fallbackReason === undefined ? {} : { fallbackReason: diff.fallbackReason }),
    done: [...done].map(([path, depth]) => ({ path, depth })),
    carried,
    unchanged,
    ...(read.length === 0 ? {} : { readBefore: read }),
    noLongerChanged: diff.noLongerChanged,
    ...(ci.length === 0 ? {} : { ci }),
  };
}

/** Plans `files`, by what the base branch says of them. */
async function planFiles(
  repo: Repo,
  baseSha: string,
  files: readonly FileDiff[],
  config: RepoConfig,
): Promise<Plan> {
  // `linguist-generated` from the base's `.gitattributes` and what the base's package.json
  // scripts write (NIC-1201), as with the config: a PR can't hide its own files by marking them
  // generated.
  const { generatedAttribute, scriptOutput } = await baseClassifiers(repo, baseSha);
  const headers = await readHeaders(repo, files, {
    skip: config.skip,
    include: config.include,
    generatedAttribute,
    scriptOutput,
  });
  return planReview(files, config, { headers, generatedAttribute, scriptOutput });
}

/** What a full review of the PR would read, with no prompts built and nothing asked of GitHub. */
export async function planWholePr(
  repo: Repo,
  baseSha: string,
  config: RepoConfig,
): Promise<Pick<PreparedReview, "mergeBase" | "plan">> {
  const { mergeBase, files } = await reviewDiff(repo, { baseSha });
  return { mergeBase, plan: await planFiles(repo, baseSha, files, config) };
}

/**
 * CI evidence for the reviewer (NIC-1240). A failure to read it, or to read which checks are
 * required, never fails the review: the run continues without those signals.
 */
async function readCiEvidence(
  deps: PrepareDeps,
  target: PullTarget,
  pr: PullRequest,
): Promise<CiSignal[]> {
  if (deps.github.ciEvidence === undefined) return [];
  let required: string[] = [];
  try {
    required = (await deps.github.requiredChecks?.(target, requiredChecksBranch(pr))) ?? [];
  } catch (error) {
    deps.progress(
      `Required checks unread (${errorText(error)}); CI evidence uses failed checks only.`,
    );
  }
  try {
    const signals = redactCiSignals(await deps.github.ciEvidence(target, pr.headSha, required));
    if (signals.length > 0) {
      deps.progress(`CI evidence: ${signals.map((signal) => signal.name).join(", ")}.`);
    }
    return signals;
  } catch (error) {
    deps.progress(`CI evidence unread (${errorText(error)}).`);
    return [];
  }
}

/** A batch's learnings from `deps.learnings`; none when there's no retriever or it fails. */
async function batchLearnings(
  deps: PrepareDeps,
  batch: Parameters<typeof renderBatch>[0],
): Promise<readonly PromptLearning[]> {
  if (deps.learnings === undefined) return [];
  try {
    return await deps.learnings({
      paths: batch.files.map((planned) => planned.file.path),
      diff: renderBatch(batch),
    });
  } catch (error) {
    deps.progress(
      `Learnings left out of a batch: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

/** What `files_reviewed` records for a path the PR doesn't change at a head it was covered at. */
export const NOT_CHANGED = "not-changed";

/**
 * What the planner flagged for a person: new code it skipped, and lockfile changes it couldn't
 * review. No findings there doesn't mean nothing is wrong, so they hold approval. Skipped files
 * are never recorded as reviewed, so an incremental plan has every one the PR still changes.
 */
export function unreviewedReasons(skipped: Plan["skipped"]): string[] {
  return [
    ...(skipped.some((entry) => entry.newCode === true)
      ? ["new code in vendored, build or generated paths wasn't reviewed"]
      : []),
    ...(skipped.some((entry) => (entry.notes?.length ?? 0) > 0)
      ? ["dependency changes in lockfiles need a person to check them"]
      : []),
  ];
}

/**
 * The version of a file a review reads, as `files_reviewed` records it: the blob at head, or
 * for a deleted file, the version it deletes (marked, so it never matches a file at head).
 * Undefined when there's neither.
 */
export function reviewedBlobOf(file: {
  oldBlob: string | undefined;
  newBlob: string | undefined;
}): string | undefined {
  if (file.newBlob !== undefined) return file.newBlob;
  return file.oldBlob === undefined ? undefined : `deleted:${file.oldBlob}`;
}

/** How closely a depth reads a file: a file read this closely is read at any lower depth too. */
const DEPTH_RANK: Record<ReadingDepth, number> = { move: 0, mechanical: 1, full: 2 };

/**
 * Whether an earlier read of a file covers reading it now: the same versions on both sides of
 * the diff (head and merge base), read as closely.
 */
function covers(
  earlier: { blobSha: string; baseBlobSha: string | undefined; depth: ReadingDepth } | undefined,
  file: FileDiff,
  depth: ReadingDepth = readingDepth(file),
): boolean {
  const blob = reviewedBlobOf(file);
  return (
    earlier !== undefined &&
    blob !== undefined &&
    earlier.blobSha === blob &&
    earlier.baseBlobSha === file.oldBlob &&
    DEPTH_RANK[earlier.depth] >= DEPTH_RANK[depth]
  );
}

/**
 * Planned files an earlier run reviewed at the same version, at least as closely as this plan
 * would, with the depth they were read at, and the findings unposted runs made on them. A
 * finding on the old side is carried only when the old blob matches too. Files with lines
 * removed since the last review are always reviewed: the removal is what's left to look at.
 */
function doneFiles(
  plan: Plan,
  options: PrepareOptions,
): { done: Map<string, ReadingDepth>; carried: CarriedBatch[] } {
  const reviewed = new Map((options.reviewed ?? []).map((entry) => [entry.path, entry]));
  const candidates = plan.files.filter(
    ({ file }) => (file.removedSinceLastReview?.length ?? 0) === 0,
  );
  const done = new Map<string, ReadingDepth>();
  const mark = (path: string, depth: ReadingDepth) => {
    const known = done.get(path);
    if (known === undefined || DEPTH_RANK[depth] > DEPTH_RANK[known]) done.set(path, depth);
  };
  const carried: CarriedBatch[] = [];
  // The generated files this plan skips, at their blobs (NIC-1774).
  const generatedBlob = new Map(
    plan.skipped
      .filter((entry) => entry.reason === "generated")
      .map((entry) => [entry.file.path, entry.file.newBlob]),
  );
  for (const { file, depth } of candidates) {
    const earlier = reviewed.get(file.path);
    if (earlier !== undefined && covers(earlier, file, depth)) mark(file.path, earlier.depth);
  }
  for (const work of options.resumed ?? []) {
    const seen = new Map(work.files.map((entry) => [entry.path, entry]));
    const same = new Map<string, { oldSide: boolean }>();
    for (const { file, depth } of candidates) {
      const entry = seen.get(file.path);
      const blobSha = entry === undefined ? undefined : reviewedBlobOf(entry);
      if (entry === undefined || blobSha === undefined) continue;
      if (!covers({ blobSha, baseBlobSha: entry.oldBlob, depth: entry.depth }, file, depth)) {
        continue;
      }
      mark(file.path, entry.depth);
      same.set(file.path, { oldSide: entry.oldBlob === file.oldBlob });
    }
    const findings = work.findings.filter((finding) => {
      const match = same.get(finding.path);
      return match !== undefined && (finding.side === "RIGHT" || match.oldSide);
    });
    // Its findings outside the diff (NIC-1774), while the generated files it was told about are
    // the same here: `finishReview` keeps them as it keeps a batch's own (NIC-1767).
    const outside = work.outside;
    if (
      outside !== undefined &&
      same.size > 0 &&
      outside.generated.length > 0 &&
      outside.generated.every(
        (file) => generatedBlob.has(file.path) && generatedBlob.get(file.path) === file.newBlob,
      )
    ) {
      findings.push(...outside.findings);
    }
    if (findings.length > 0) carried.push({ files: [...same.keys()], findings });
  }
  return { done, carried };
}

export interface RunBatchOptions {
  /** The checkout the model may read. */
  cwd: string;
  model: string;
  timeoutMs: number;
  /** Groups this batch's transcripts, such as `<run id>-batch-<index>`. */
  runId: string;
  /** The prompt part every batch shares (`PreparedReview.reviewerSystem`). */
  system?: string;
  /** Conventions and the PR, sent once so later batches read them from the cache. */
  shared?: string;
  /** Cap on the model's thinking tokens. Unset keeps the model's own thinking. */
  thinkingTokens?: number;
}

/**
 * The files earlier reviews read in full, with what isn't as they read it (NIC-2365). A file is
 * listed only when that's known: it's the same version on both sides, or it was compared with its
 * last review line by line (`FileDiff.notAsLastReviewed`). So a file never read, renamed since,
 * read against another base version or at a commit that's gone isn't.
 */
function readBefore(files: readonly FileDiff[], reads: readonly ReviewedBlob[]): ReadBefore[] {
  const readAt = new Map(reads.map((entry) => [entry.path, entry]));
  return files.flatMap((file) => {
    const earlier = readAt.get(file.path);
    if (earlier?.depth !== "full" || file.alsoReviewedAs !== undefined) return [];
    if (covers(earlier, file)) return [{ path: file.path, changed: [], oldSide: true }];
    if (file.notAsLastReviewed === undefined) return [];
    const oldSide =
      earlier.baseBlobSha === file.oldBlob && (file.deletedSinceLastReview ?? []).length === 0;
    return [{ path: file.path, changed: file.notAsLastReviewed, oldSide }];
  });
}

/** A failed run's outcome, for every role. Its usage, when it reported any, was paid for. */
function failedOutcome(
  index: number,
  error: unknown,
): { index: number; error: string; transcriptKeys: string[]; usage?: HarnessUsage } {
  const failure = error instanceof HarnessError ? error : undefined;
  return {
    index,
    error: errorText(error),
    transcriptKeys: failure === undefined ? [] : [...failure.transcriptKeys],
    ...(failure?.usage === undefined ? {} : { usage: failure.usage }),
  };
}

/** Runs the reviewer on one batch. A failed run is an outcome with `error`, never a throw. */
export async function runBatch(
  harness: Harness,
  job: BatchJob,
  options: RunBatchOptions,
): Promise<BatchOutcome> {
  if (job.prompt === undefined) return { index: job.index, findings: [], transcriptKeys: [] };
  try {
    const result = await harness.run({
      prompt: job.prompt,
      ...(options.system === undefined ? {} : { system: options.system }),
      ...(options.shared === undefined ? {} : { shared: options.shared }),
      cwd: options.cwd,
      schema: reviewerOutputSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      ...(job.mustRead === undefined ? {} : { mustTouch: job.mustRead }),
      ...(job.mustSearch === undefined ? {} : { mustSearch: job.mustSearch }),
    });
    const notes = clipBatchNotes(result.output.notes ?? []);
    return {
      index: job.index,
      findings: result.output.findings,
      ...(notes.length === 0 ? {} : { notes }),
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the reply judge's run on one batch came to: a judgement, or why it failed. */
export interface JudgeOutcome {
  index: number;
  judgement?: Judgement;
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the reply judge on one reply (its prompt from `buildReplyJudgePrompt`), on the fast tier.
 * A failed run is an outcome with `error`, never a throw.
 */
export async function runJudge(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<JudgeOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: judgementSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: REPLY_JUDGE_TIER,
    });
    return {
      index: job.index,
      judgement: result.output,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the recheck's run came to (NIC-1120): its verdicts, or why it failed. */
export interface RecheckOutcome {
  index: number;
  verdicts?: Verdict[];
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the recheck on our open findings the new commits may have fixed (its prompt from
 * `buildRecheckPrompt`), on the fast tier. A failed run is an outcome with `error`, never a
 * throw.
 */
export async function runRecheck(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<RecheckOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: recheckOutputSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: RECHECK_TIER,
    });
    return {
      index: job.index,
      verdicts: result.output.verdicts,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/**
 * Runs the verifier on one group of new findings (its prompt from `buildVerifierPrompt`), on
 * the deep tier. A failed run is an outcome with `error`, never a throw: the findings stay,
 * marked unverified.
 */
export async function runVerifier(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<RecheckOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: verifierOutputSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: VERIFIER_TIER,
    });
    return {
      index: job.index,
      verdicts: result.output.verdicts,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the ticket checker's run on one ticket came to: a checklist, or why it failed. */
export interface TicketOutcome {
  index: number;
  coverage?: TicketCoverageResult;
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the ticket checker on one ticket (its prompt from `buildTicketCoveragePrompt`), on the
 * fast tier. A failed run is an outcome with `error`, never a throw.
 */
export async function runTicketCheck(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<TicketOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: ticketCoverageSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: TICKET_CHECKER_TIER,
    });
    return {
      index: job.index,
      coverage: result.output,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the named-check batch came to: a result per check, or why it failed. */
export interface CheckOutcome {
  index: number;
  checks?: NamedChecksOutput;
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the named checks (their prompt from `buildNamedChecksPrompt`) on the fast tier. A failed
 * run is an outcome with `error`, never a throw: every check stays inconclusive.
 */
export async function runNamedChecks(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<CheckOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: namedChecksOutputSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: NAMED_CHECKS_TIER,
    });
    return {
      index: job.index,
      checks: result.output,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the verification planner's run came to: a plan, or why it failed. */
export interface VerifyPlanOutcome {
  index: number;
  plan?: VerifyPlan;
  /**
   * The scenarios for verify runs the planner wrote with the plan (NIC-1322), screened: the ones
   * that pass the scenario schema and the caps, and a note for each one dropped. Left out when
   * it wrote none.
   */
  scenarios?: PlannedScenarios;
  /**
   * The scenarios it wrote for each app of a `verify.apps` block (NIC-1873), by app name, each
   * screened like `scenarios`. Left out when it wrote none.
   */
  scenariosByApp?: Record<string, PlannedScenarios>;
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * The planner's `run_scenarios_by_app` (NIC-1873), each app's scenarios screened on their own
 * (`screenPlannedScenarios`, its caps per app), with that app's own sign-in names
 * (`appLoginNames`, NIC-1885): an app with none is screened in scenario format 1, and a scenario
 * that fills from a name not in its own app's list, another app's included, is dropped. Model
 * output: an answer that isn't an object gives none, and a name that isn't an app name
 * `verify.apps` allows is dropped, as are names past its cap on apps.
 */
export function screenScenariosByApp(
  raw: unknown,
  appLoginNames: Readonly<Record<string, readonly string[]>> = {},
): Record<string, PlannedScenarios> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const named = Object.entries(raw).filter(([name]) => VERIFY_APP_NAME.test(name));
  return Object.fromEntries(
    named.slice(0, VERIFY_APPS_LIMITS.apps).map(([name, written]) => {
      const loginNames = Object.hasOwn(appLoginNames, name) ? appLoginNames[name] : undefined;
      return [name, screenPlannedScenarios(written, { loginNames: loginNames ?? [] })];
    }),
  );
}

/**
 * The plan with each scenario's `test` kept only when its file (`path > name`, or a bare path)
 * is a regular file in `dir`, the checkout at head: the planner may name a test it never read.
 * One that isn't there shows as manual. A path outside the checkout never counts.
 */
export async function keepExistingTests(plan: VerifyPlan, dir: string): Promise<VerifyPlan> {
  const exists = async (test: string): Promise<boolean> => {
    const path = normalize((test.split(" > ")[0] ?? "").trim());
    if (path === "" || path === "." || isAbsolute(path) || path.split(sep).includes("..")) {
      return false;
    }
    try {
      return (await lstat(join(dir, path))).isFile();
    } catch {
      return false;
    }
  };
  const scenarios = await Promise.all(
    plan.scenarios.map(async (scenario) => {
      if (scenario.test === undefined || (await exists(scenario.test))) return scenario;
      const manual = { ...scenario };
      delete manual.test;
      return manual;
    }),
  );
  return { ...plan, scenarios };
}

/**
 * Runs the verification planner (NIC-1242) on the pull request (its prompt from
 * `buildVerifyPlanPrompt`), on the fast tier, in the checkout at head (`cwd`). A test it names
 * that isn't a file there is dropped (`keepExistingTests`). Scenarios for verify runs it wrote
 * with the plan (NIC-1322) are screened (`screenPlannedScenarios`), for each app on their own with
 * `verify.apps` (NIC-1873): one that fails the scenario schema or the caps, or fills from a
 * variable not in `job.loginNames` (NIC-1874), is dropped with a note, never run. Each app's are
 * screened with its own names in `job.appLoginNames` (NIC-1885), in scenario format 1 when it has
 * none. A failed run is an outcome with `error`, never a throw.
 */
export async function runVerifyPlan(
  harness: Harness,
  job: {
    index: number;
    prompt: string;
    loginNames?: readonly string[];
    appLoginNames?: Readonly<Record<string, readonly string[]>>;
  },
  options: Omit<RunBatchOptions, "system">,
): Promise<VerifyPlanOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: verifyPlanAnswerSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: VERIFY_PLANNER_TIER,
    });
    const { run_scenarios: written, run_scenarios_by_app: byApp, ...plan } = result.output;
    const scenariosByApp =
      byApp === undefined ? undefined : screenScenariosByApp(byApp, job.appLoginNames);
    return {
      index: job.index,
      plan: await keepExistingTests(plan, options.cwd),
      ...(written === undefined
        ? {}
        : { scenarios: screenPlannedScenarios(written, { loginNames: job.loginNames ?? [] }) }),
      ...(scenariosByApp === undefined ? {} : { scenariosByApp }),
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** How long the walkthrough's run may take (NIC-1641), at most: it reads no files. */
export const WALKTHROUGH_TIMEOUT_MS = 5 * 60_000;

/**
 * Whether a run writes the walkthrough (NIC-1641): a review of the whole PR (a first or full
 * one, not an incremental one) on a repository that didn't turn it off at its base.
 */
export function wantsWalkthrough(prepared: Pick<PreparedReview, "kind" | "config">): boolean {
  return prepared.kind === "full" && prepared.config.walkthrough.enabled;
}

/**
 * The walkthrough's prompt for a full review: the PR's title and body, and its files with their
 * added and removed lines. A full review's `files` are every file the PR changes.
 */
export function walkthroughPrompt(prepared: Pick<PreparedReview, "pr" | "files">): string {
  return buildWalkthroughPrompt({
    prTitle: prepared.pr.title,
    prBody: prepared.pr.body,
    files: prepared.files.map((file) => {
      let added = 0;
      let removed = 0;
      for (const line of file.hunks.flatMap((hunk) => hunk.lines)) {
        if (line.kind === "add") added += 1;
        else if (line.kind === "del") removed += 1;
      }
      return { path: file.path, status: file.status, added, removed };
    }),
  });
}

/** What the walkthrough's run came to: the walkthrough, or why it failed. */
export interface WalkthroughOutcome {
  index: number;
  walkthrough?: Walkthrough;
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the walkthrough (NIC-1641) on the pull request (its prompt from `walkthroughPrompt`), on
 * the fast tier. A failed run, or output that doesn't match `walkthroughSchema`, is an outcome
 * with `error`, never a throw: the summary then has no walkthrough.
 */
export async function runWalkthrough(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<WalkthroughOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: walkthroughSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: WALKTHROUGH_TIER,
    });
    return {
      index: job.index,
      walkthrough: result.output,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the explainer's run on one finding came to: an answer, or why it failed. */
export interface ExplainOutcome {
  index: number;
  explanation?: Explanation;
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the explainer on one finding (its prompt from `buildExplainPrompt`), on the fast tier. A
 * failed run is an outcome with `error`, never a throw.
 */
export async function runExplain(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<ExplainOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: explanationSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: EXPLAINER_TIER,
    });
    return {
      index: job.index,
      explanation: result.output,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What the bootstrapper's run on one batch of comments came to: candidates, or why it failed. */
export interface BootstrapOutcome {
  index: number;
  candidates?: BootstrapCandidate[];
  error?: string;
  transcriptKeys: string[];
  usage?: HarnessUsage;
}

/**
 * Runs the bootstrapper (NIC-1080) on one batch of past review comments (its prompt from
 * `buildBootstrapPrompt`), on the fast tier. A failed run is an outcome with `error`, never a
 * throw.
 */
export async function runBootstrap(
  harness: Harness,
  job: { index: number; prompt: string },
  options: Omit<RunBatchOptions, "system">,
): Promise<BootstrapOutcome> {
  try {
    const result = await harness.run({
      prompt: job.prompt,
      cwd: options.cwd,
      schema: bootstrapOutputSchema,
      model: options.model,
      timeoutMs: options.timeoutMs,
      runId: options.runId,
      ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
      tier: BOOTSTRAPPER_TIER,
    });
    return {
      index: job.index,
      candidates: result.output.candidates,
      transcriptKeys: result.transcriptKeys ?? [result.transcriptKey],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  } catch (error) {
    return failedOutcome(job.index, error);
  }
}

/** What a new blocking or should-fix finding says when an earlier review read its lines (NIC-2365). */
const READ_BEFORE_NOTE = "An earlier review already read this code.";

/**
 * What the summary says of our approval beside files the commit's review skipped (NIC-2604). It
 * stands only when this run approves too: one that requests changes, or leaves the approval to a
 * person, says nothing of it.
 */
function skippedApproval(
  holds: boolean,
  event: ReviewDecision["event"],
): "waits" | "stands" | undefined {
  if (holds) return "waits";
  return event === "APPROVE" ? "stands" : undefined;
}

/**
 * Places, deduplicates and decides on the batches' findings, and renders the summary: what would
 * be posted. `repo` is read for the cited code (blobs only, so a partial clone without a checkout
 * is enough); `latestHeadSha` is the PR's head now, to tell whether it moved during the run. A
 * batch with no outcome, or one that failed, makes the review incomplete.
 */
export async function finishReview(
  repo: Repo,
  prepared: PreparedReview,
  outcomes: readonly BatchOutcome[],
  latestHeadSha: string,
  options: FinishOptions = {},
): Promise<ReviewReport> {
  const { pr, plan, config } = prepared;
  const byIndex = new Map(outcomes.map((outcome) => [outcome.index, outcome]));
  const capped = new Set(options.spendCap?.batches ?? []);
  const waitedOnAuthor = new Set(options.waitedOnAuthor?.batches ?? []);
  const batches: BatchReport[] = [];
  const inline: Finding[] = [];
  const body: Finding[] = [];
  const misplaced: Finding[] = [];
  let overLimit = 0;
  // Files whose findings weren't all kept: not recorded as reviewed, so they're read again
  // next time rather than the cut findings being lost.
  const unsettled = new Set<string>();
  const cited = (finding: Finding) => linkExplainsCheck(prepared.ci ?? [], finding);
  const place = (findings: readonly Finding[], batch: Batch) => {
    const placed = placeFindings(findings, batch);
    inline.push(...placed.inline);
    body.push(...placed.outsideDiff);
    misplaced.push(...placed.dropped);
    overLimit += placed.overLimit;
    // Past the per-batch limit, the dropped ones could be on any of its files.
    if (placed.overLimit > 0) for (const planned of batch.files) unsettled.add(planned.file.path);
    for (const finding of placed.dropped) unsettled.add(finding.path);
  };
  // Carried findings are placed on the PR's diff now, which may differ from the earlier run's.
  // Each resumed batch on its own files, so it keeps its own per-batch limit, and going over it
  // unsettles only its files.
  for (const carried of prepared.carried) {
    const own = new Set(carried.files);
    const files = plan.files.filter((planned) => own.has(planned.file.path));
    place(carried.findings.map(cited), { index: -1, files, changedLines: 0 });
  }
  for (const job of prepared.jobs) {
    if (job.skipped === true) {
      batches.push({ index: job.index, files: job.files, skipped: true, transcriptKeys: [] });
      continue;
    }
    if (job.done === true) {
      batches.push({ index: job.index, files: job.files, done: true, transcriptKeys: [] });
      continue;
    }
    if (capped.has(job.index)) {
      batches.push({
        index: job.index,
        files: job.files,
        error: SPEND_CAP_ERROR,
        transcriptKeys: [],
      });
      continue;
    }
    const outcome = byIndex.get(job.index);
    const report: BatchReport = {
      index: job.index,
      files: job.files,
      transcriptKeys: outcome?.transcriptKeys ?? [],
      ...(outcome?.usage === undefined ? {} : { usage: outcome.usage }),
    };
    const batch =
      job.files.length === 0
        ? generatedUsesBatch(job.index)
        : plan.batches.find((candidate) => candidate.index === job.index);
    if (outcome?.findings === undefined || batch === undefined) {
      const error = waitedOnAuthor.has(job.index)
        ? AUTHOR_CREDENTIALS_ERROR
        : (outcome?.error ?? "the batch produced no result");
      batches.push({ ...report, error });
      continue;
    }
    place(outcome.findings.map(cited), batch);
    batches.push(outcome.notes === undefined ? report : { ...report, notes: outcome.notes });
  }

  // A broken use of a generated file the PR changes, in a file the PR doesn't change, goes in
  // the body (NIC-1767): no batch has that file, so none could place it.
  const outside = await generatedUsesOutsideDiff(repo, prepared, misplaced);
  const moved = new Set([...outside.findings, ...outside.duplicates]);
  misplaced.splice(0, misplaced.length, ...misplaced.filter((finding) => !moved.has(finding)));
  body.push(...outside.findings);

  // The prompt-injection detector, in plain code over what the reviewer read: a hit on an added
  // line is a blocking finding there; one in the title, body or a comment holds approval.
  const injection = detectInjection(prepared, {
    allow: (config as Partial<RepoConfig>).injection?.allow ?? [],
    ...(options.ourAppId === undefined ? {} : { ourAppId: options.ourAppId }),
  });
  inline.push(...injection.findings);
  // The credential detector, also plain code: a blocking finding on each added line with one.
  const secrets = detectSecrets(prepared.files, {
    allow: (config as Partial<RepoConfig>).secrets?.allow ?? [],
    // Room for the ones a person closed, which are raised again and dropped below.
    limit:
      MAX_SECRET_FINDINGS +
      (options.closed ?? []).filter((e) => e.finding.rule_category === SECRETS_CATEGORY).length,
  });
  inline.push(...secrets);
  // The PR's own `.lgtmoose.yaml`, only checked: `config` is the base's (NIC-2112). Read as the
  // base's is, so a symlink isn't followed.
  const ownConfig = prepared.files.find((file) => file.path === REPO_CONFIG_PATH);
  const ownBlob =
    ownConfig === undefined ? undefined : await blobAt(repo, pr.headSha, REPO_CONFIG_PATH);
  if (ownConfig !== undefined && ownBlob !== undefined) {
    const text = (await repo.readBlobs([ownBlob])).get(ownBlob)?.toString("utf8") ?? "";
    for (const invalid of checkChangedConfig(ownConfig, text)) {
      (invalid.inline ? inline : body).push(invalid.finding);
    }
  }

  const statuses = batchFileStatuses(prepared, batches);

  // Duplicates: anything already raised on the PR, or twice in this run.
  const byPath = new Map(prepared.files.map((file) => [file.path, file]));
  const readLines = lineReader(repo, outside.contents);
  const partsOf = async (finding: Finding, withTokens: boolean) => {
    const file = byPath.get(finding.path);
    const newBlob = file?.newBlob ?? outside.blobs.get(finding.path);
    const read = await readLines(finding.side === "LEFT" ? file?.oldBlob : newBlob);
    // A fingerprint is a one-way hash, but a short password could be guessed from one, so a
    // password in a URL never goes into a `secrets` finding's.
    const lines = finding.rule_category === SECRETS_CATEGORY ? read.map(maskUrlPasswords) : read;
    const start = finding.start_line ?? finding.line;
    const { rule_category: ruleCategory, path, title } = finding;
    const cited = read[finding.line - 1] ?? "";
    const tokens = withTokens ? unquotedTokens(cited, []) : [];
    if (tokens.length > 0) {
      // The token tells its line apart, so the line is hashed alone, however short: its neighbours
      // may differ where it moves to (NIC-2081). Only earlier lines with the same code and tokens
      // count, so moving it past a similar one with another value changes nothing either.
      const alone = (text: string) => {
        const own = normalizeCode([maskUrlPasswords(text)]);
        return [...own, ...unquotedTokens(text, own)];
      };
      const code = alone(cited);
      const same = code.join(" ");
      const occurrence = read
        .slice(0, finding.line - 1)
        .filter((text) => tokens.every((token) => text.includes(token)))
        .filter((text) => alone(text).join(" ") === same).length;
      const own = [maskUrlPasswords(cited)];
      return { ...fingerprintParts({ ruleCategory, path, title, code: own }), code, occurrence };
    }
    // Each of the config check's findings is told apart by the bad keys it lists, wherever they are.
    const problems = configFindingProblems(finding);
    if (problems !== undefined) {
      return { ...fingerprintParts({ ruleCategory, path, title, code: [] }), code: [problems] };
    }
    return fingerprintParts({
      ruleCategory,
      path,
      title,
      code: citedCode(lines, finding.line, start),
      occurrence: codeOccurrence(lines, finding.line, start),
    });
  };
  // The credential detector's findings also hash an unquoted token (NIC-1995), so another one on
  // the same line, or on a similar line above, is a new finding.
  // One stored under a rule's id is compared under that rule's category, as this run's are, so a
  // re-raise is matched to it (NIC-2563). What's stored doesn't change.
  const categoryOf = await categoriesOf(prepared);
  const recordedParts = (finding: Finding) =>
    partsOf(
      { ...finding, rule_category: categoryOf(finding.rule_category) },
      isDetectorFinding(finding),
    );
  // Our earlier open findings join the duplicate check ahead of the PR's comments, and our own
  // comment on one stands for it, so a re-raise is matched to the finding itself.
  const ours = options.earlier ?? [];
  const closed = options.closed ?? [];
  // A re-raise is matched to the fingerprint it's stored under (`storedOf` maps the others).
  const storedOf = new Map<string, string>();
  const oursKnown = await recordedKnown(ours, recordedParts, storedOf);
  const closedKnown = await recordedKnown(closed, recordedParts, storedOf);
  const comments = await knownFindings(
    prepared.comments,
    byPath,
    readLines,
    [...ours, ...closed],
    prepared.ownLogin,
  );
  // A title with no key nouns ("`userId` is wrong") would match any comment on identical code, so
  // someone else's comment must name the same code to stand for it.
  const knownTo = ({ title }: Finding, { nouns }: FingerprintParts) => {
    const said = comments.filter(({ names }) => {
      if (nouns.length > 0 || names === undefined) return true;
      return [...codeNames(commentTitle(title), [...names])].some((name) => names.has(name));
    });
    return [...oursKnown, ...closedKnown, ...said];
  };
  // NIC-1220: each place is checked against what's already on the PR before anything is merged,
  // so a known match drops that place only: the same issue's new places are still posted, merged
  // among themselves, at the most specific of them.
  const raisedHere = [...inline, ...body];
  const fromDetector = new Set(secrets);
  const partsByFinding = new Map(
    await Promise.all(
      raisedHere.map(
        async (finding) => [finding, await partsOf(finding, fromDetector.has(finding))] as const,
      ),
    ),
  );
  const partsFor = (finding: Finding) => partsByFinding.get(finding) as FingerprintParts;
  const knownDropped: DroppedFinding<Finding>[] = [];
  const fresh = new Set<Finding>();
  for (const finding of raisedHere) {
    const parts = partsFor(finding);
    const [match] = dedupeFindings([{ finding, parts }], knownTo(finding, parts)).dropped;
    if (match === undefined) fresh.add(finding);
    else knownDropped.push(match);
  }
  // The reviewer's new `secrets` finding on just a line the credential detector raised is the same
  // issue: the detector's stands for it, blocking and without the value. Only when that one is
  // posted now or still open: one a person closed says nothing about what else is on the line.
  const ourPrints = new Set(ours.map((entry) => entry.fingerprint));
  const matchedPrint = new Map(knownDropped.map((entry) => [entry.finding, entry.matched]));
  const detected = new Map<string, string>();
  for (const finding of secrets) {
    const matched = matchedPrint.get(finding);
    if (matched !== undefined && !ourPrints.has(storedOf.get(matched) ?? matched)) continue;
    // The detector's limit counts only these: new, or still open.
    if (detected.size >= MAX_SECRET_FINDINGS) fresh.delete(finding);
    else detected.set(placeText(finding), matched ?? fingerprint(partsFor(finding)));
  }
  for (const finding of fresh) {
    if (finding.rule_category !== SECRETS_CATEGORY || fromDetector.has(finding)) continue;
    const matched = detected.get(placeText(finding));
    if (matched === undefined) continue;
    fresh.delete(finding);
    knownDropped.push({ finding, reason: "exact", matched });
  }
  // Findings about the same issue, from any batch, merged into one at its most specific place,
  // which stays inline or in the body as it was placed; the others are listed in its body and
  // kept as its `alsoAt`.
  const wasInline = new Set(inline);
  const merges = mergeSameIssue(raisedHere.filter((finding) => fresh.has(finding)));
  const mergedAway = merges.flatMap((entry) => entry.merged);
  const othersOf = new Map(
    merges.flatMap((entry) => (entry.merged.length === 0 ? [] : [[entry.finding, entry] as const])),
  );
  inline.splice(
    0,
    inline.length,
    ...merges.filter((entry) => wasInline.has(entry.primary)).map((entry) => entry.finding),
  );
  body.splice(
    0,
    body.length,
    ...merges.filter((entry) => !wasInline.has(entry.primary)).map((entry) => entry.finding),
  );
  // Its parts are its primary's (the merge changes only its body and severity).
  const entryOf = new Map(merges.map((entry) => [entry.finding, entry]));
  const candidates = [...inline, ...body].map((finding) => {
    const entry = entryOf.get(finding) as MergedFinding;
    return {
      finding,
      parts: partsFor(entry.primary),
      ...(entry.merged.length === 0 ? {} : { others: entry.merged.map(partsFor) }),
    };
  });
  // Every place was checked against what's on the PR above: only against each other now.
  const dedupedHere = dedupeFindings(candidates, []);
  const deduped = { ...dedupedHere, dropped: [...knownDropped, ...dedupedHere.dropped] };
  // Earlier findings stay open until their lines go (outdated) or a person resolves or declines
  // them: the reviewer is told not to repeat our comments, so its silence doesn't clear one.
  // One raised again more severely (dedupe matched it to the finding itself, never by line
  // alone) counts at the higher severity.
  const raisedTo = new Map<string, Severity>();
  // Every earlier finding matched at all, at any severity.
  const reraisedPrints = new Set<string>();
  for (const dropped of deduped.dropped) {
    const { finding } = dropped;
    // One of our open findings stands for itself, also when a closed one stored under a rule's id is
    // now read as the same (NIC-2563).
    const matched = ourPrints.has(dropped.matched)
      ? dropped.matched
      : (storedOf.get(dropped.matched) ?? dropped.matched);
    if (!ourPrints.has(matched)) continue;
    reraisedPrints.add(matched);
    const known =
      raisedTo.get(matched) ?? ours.find((e) => e.fingerprint === matched)?.finding.severity;
    if (known === undefined || severityRank(finding.severity) < severityRank(known)) {
      raisedTo.set(matched, finding.severity);
    }
  }
  const reraised = [...reraisedPrints];
  const escalated = ours.flatMap((entry) => {
    const severity = raisedTo.get(entry.fingerprint);
    return severity === undefined || severity === entry.finding.severity
      ? []
      : [{ fingerprint: entry.fingerprint, severity }];
  });
  const severityOf = new Map(escalated.map((entry) => [entry.fingerprint, entry.severity]));
  const earlier = ours.map((entry) => {
    const severity = severityOf.get(entry.fingerprint);
    return severity === undefined ? entry.finding : { ...entry.finding, severity };
  });
  // A new finding with the fingerprint of one we recorded before (outdated, say) is stored at
  // the more severe of the two, never lower: it's posted and counted at that severity too.
  const storedSeverity = new Map(
    (options.stored ?? []).map((entry) => [entry.fingerprint, entry.severity]),
  );
  const raised = new Map<Finding, Finding>();
  // NIC-2365: a new finding whose every place an earlier review read, unchanged since. A nit is
  // left out, neither recorded nor counted; a more severe one says so. One recorded before
  // (outdated, or closed as fixed) isn't new.
  const readFiles = new Map((prepared.readBefore ?? []).map((entry) => [entry.path, entry]));
  const wasRead = async (place: Finding) => {
    const read = readFiles.get(place.path);
    if (read === undefined) return false;
    const start = place.start_line ?? place.line;
    if (
      place.side === "LEFT"
        ? !read.oldSide
        : read.changed.some((n) => n >= start && n <= place.line)
    )
      return false;
    // One that quotes other text may have the wrong line number: where it belongs isn't known.
    const file = byPath.get(place.path);
    const lines = await readLines(place.side === "LEFT" ? file?.oldBlob : file?.newBlob);
    return quotes(lines.slice(start - 1, place.line).join("\n"), place.evidence);
  };
  const fixedKnown =
    readFiles.size === 0
      ? []
      : await knownFindings(options.fixedComments ?? [], byPath, readLines, [], prepared.ownLogin);
  // One that another finding of this run was dropped against stands for it too: kept.
  const standsFor = new Set(dedupedHere.dropped.map((entry) => entry.matched));
  const leftOut = new Set<Finding>();
  for (const { finding, fingerprint: print } of deduped.kept) {
    const severity = storedSeverity.get(print);
    if (severity !== undefined) {
      if (severityRank(severity) < severityRank(finding.severity)) {
        raised.set(finding, { ...finding, severity });
      }
      continue;
    }
    const { primary, merged } = entryOf.get(finding) as MergedFinding;
    const places = await Promise.all([primary, ...merged].map(wasRead));
    if (places.includes(false)) continue;
    if (finding.severity !== "nit") {
      raised.set(finding, { ...finding, body: `${finding.body}\n\n${READ_BEFORE_NOTE}` });
      continue;
    }
    if (standsFor.has(print)) continue;
    const parts = partsFor(primary);
    if (dedupeFindings([{ finding, parts }], fixedKnown).dropped.length === 0) leftOut.add(finding);
  }
  const keptNow = deduped.kept.filter((entry) => !leftOut.has(entry.finding));
  const final = (finding: Finding) => raised.get(finding) ?? finding;
  const posted = keptNow.map((entry): PostedFinding => {
    const alsoAt = othersOf.get(entry.finding)?.alsoAt ?? [];
    return { ...entry, finding: final(entry.finding), ...(alsoAt.length === 0 ? {} : { alsoAt }) };
  });
  const kept = new Set(keptNow.map((entry) => entry.finding));
  const keptOf = (findings: readonly Finding[]) =>
    findings.filter((finding) => kept.has(finding)).map(final);
  // The earlier ones count once, as themselves; other reviewers' ones count too, but are ours
  // to neither post nor record.
  const others = options.others ?? [];
  // Outdated money or security ones at should-fix or above still count (NIC-1769), unless this
  // run raised the same one again.
  const keptPrints = new Set(keptNow.map((entry) => entry.fingerprint));
  const heldOutdated = (options.outdated ?? []).filter(
    (entry) =>
      entry.finding.severity !== "nit" &&
      isMoneyOrSecurity(entry.finding.rule_category) &&
      !keptPrints.has(entry.fingerprint),
  );
  const outdatedHeld = heldOutdated.map((entry) => entry.finding);
  const ownOpen = [...keptOf(inline), ...keptOf(body), ...earlier, ...outdatedHeld];
  const open = [...ownOpen, ...others.map((entry) => entry.finding)];
  // Why each of ours can't close yet (NIC-1202), by the finding the summary lists.
  const blockerOf = new Map<Finding, FindingBlocker & { recheck?: RecheckReason }>();
  if (options.blockers !== undefined) {
    const by = options.blockers;
    const add = (finding: Finding | undefined, fingerprint: string) => {
      const blocker = by.get(fingerprint);
      if (finding !== undefined && blocker !== undefined) blockerOf.set(finding, blocker);
    };
    for (const entry of posted) add(entry.finding, entry.fingerprint);
    ours.forEach((entry, i) => add(earlier[i], entry.fingerprint));
    for (const entry of heldOutdated) add(entry.finding, entry.fingerprint);
  }

  const unreviewed = unreviewedReasons(plan.skipped);
  const cappedBatches = batches.filter((batch) => batch.error === SPEND_CAP_ERROR).length;
  const waitingBatches = batches.filter((batch) => batch.error === AUTHOR_CREDENTIALS_ERROR).length;
  const failedBatches =
    batches.filter((batch) => batch.error !== undefined).length - cappedBatches - waitingBatches;
  // The files those failed batches held (NIC-1733), so the summary says how many weren't read.
  const failedFiles = new Set(
    batches
      .filter(
        (batch) =>
          batch.error !== undefined &&
          batch.error !== SPEND_CAP_ERROR &&
          batch.error !== AUTHOR_CREDENTIALS_ERROR,
      )
      .flatMap((batch) => batch.files),
  ).size;
  // Every planned file this run didn't read, whatever stopped its batch: the summary shows each
  // as not reviewed, never at its planned depth (NIC-1733).
  const notReviewed = [
    ...new Set(statuses.flatMap(({ file, status }) => (status === "failed" ? [file.path] : []))),
  ];
  const until = options.waitedOnAuthor?.until;
  const waitsUntil = until === undefined ? {} : { until };
  const incompleteBefore = options.reviewedBefore?.complete === false;
  const complete =
    failedBatches === 0 &&
    cappedBatches === 0 &&
    waitingBatches === 0 &&
    unreviewed.length === 0 &&
    options.earlierGone !== true &&
    !incompleteBefore;
  // Retired from shadow mode and not raised again by this run (NIC-1141); none to mention on a
  // full review that reviewed everything: the one the note asks for. Post records the same test
  // as the run's `complete`.
  const raisedNow = new Set(posted.map((entry) => entry.fingerprint));
  const shadowRetired =
    prepared.kind === "full" && complete && options.spendCap === undefined
      ? 0
      : (options.shadowRetired ?? []).filter((fingerprint) => !raisedNow.has(fingerprint)).length;

  // A ticket's missing core requirements count as should-fix findings, capped: model judgement,
  // so they can hold approval but never block on their own.
  const tickets = ticketParts(options.tickets);
  const checks = namedCheckParts(options.checks);
  const ticketsInjected = options.tickets?.injected ?? [];
  const verifyBlocking = options.verifyBlocking ?? 0;
  // From the whole PR, whatever this run read, so every kind of run decides alike (NIC-1983).
  const humanApproval = humanApprovalMatch(prepared);
  const decision = decide(
    [
      ...open,
      ...Array.from({ length: tickets.gaps }, () => ({ ...ONLY_HOLDS })),
      ...Array.from({ length: checks.blocking }, () => ({ severity: "blocking" as const })),
      ...Array.from({ length: checks.shouldFix }, () => ({ ...ONLY_HOLDS })),
      ...Array.from({ length: verifyBlocking }, () => ({ severity: "blocking" as const })),
    ],
    {
      complete,
      // Text in the title, body, comments, CI output or linked tickets aimed at the reviewer.
      // Hits on added lines are blocking findings instead, which hold approval on their own.
      injectionFlagged: injection.text.length > 0 || ticketsInjected.length > 0,
      headMoved: latestHeadSha !== pr.headSha,
      ...(options.draft === true ? { draft: true } : {}),
      ...(options.fullReviewRequired === true ? { fullReviewRequired: true } : {}),
      ...(humanApproval === undefined ? {} : { humanApprovalRequired: true }),
    },
    config,
  );
  // A finding on a full review's own commit needs a new commit, so a new full review too. A draft
  // with nothing else to settle only waits to be marked ready.
  const fullReviewLast =
    options.largePr !== undefined &&
    decision.outcome !== "skipped" &&
    !decision.holds.includes("full_review_required") &&
    !decision.holds.includes("draft") &&
    (options.fullReviewRequired === true ||
      decision.counts.blocking + decision.counts.should_fix > 0);
  const queuedOn =
    options.fullReviewRequired === true && options.fullReviewTried !== true
      ? ("this_commit" as const)
      : ("new_commit" as const);
  const verifyReason =
    verifyBlocking > 0
      ? `${verifyBlocking === 1 ? "a failed verify scenario blocks" : `${verifyBlocking} failed verify scenarios block`} the merge: raised by a verify run with verify.blocking: true, see its comment`
      : undefined;
  const reasons = [
    ...(decision.outcome === "skipped" ? ["the PR's head moved during the run"] : []),
    ...(failedBatches > 0 ? [failedBatchesText(failedBatches, failedFiles)] : []),
    // Said only when nothing else says why it's incomplete.
    ...(incompleteBefore &&
    options.skippedUnread === undefined &&
    failedBatches === 0 &&
    cappedBatches === 0 &&
    waitingBatches === 0 &&
    unreviewed.length === 0 &&
    options.spendCap === undefined
      ? [
          options.reviewedBefore?.baseChanged === true
            ? "the pull request's base changed since this commit's review, and this run only decided again: ask for a full review"
            : "the review of this commit was incomplete, and this run only decided again: ask for a review",
        ]
      : []),
    ...(options.skippedUnread?.holds === true && decision.outcome !== "skipped"
      ? [
          `${count(options.skippedUnread.files.length, "file")} of this commit ${options.skippedUnread.files.length === 1 ? "isn't" : "aren't"} reviewed yet`,
        ]
      : []),
    ...(options.earlierGone === true && decision.outcome !== "skipped"
      ? [
          "this run read only the files an earlier review of this commit missed, and another review was posted or the pull request changed since: ask for a review again",
        ]
      : []),
    ...(waitingBatches > 0
      ? [
          `${count(waitingBatches, "batch", "batches")} waiting on the author's own credentials: every one they stored was limited or unavailable`,
        ]
      : []),
    ...(cappedBatches > 0 || (options.spendCap !== undefined && decision.outcome !== "skipped")
      ? [
          // LGTMoose's own text, so its amount's `$` needn't be escaped (NIC-1756).
          options.spendCap === undefined
            ? `${count(cappedBatches, "batch", "batches")} weren't run: a spend cap was reached`
            : ({ text: options.spendCap.reason, money: true } satisfies MoneyReason),
        ]
      : []),
    ...(decision.outcome === "skipped" ? [] : unreviewed),
    ...decision.holds.flatMap((hold) => holdReasons(hold, injection.text)),
    ...(decision.holds.includes("prompt_injection")
      ? ticketsInjected.map(
          (hit) =>
            `${HOLD_TEXT.prompt_injection} in ${TICKET_KEY.test(hit.key) ? `ticket ${hit.key}` : "a linked ticket"}${hit.kinds.length === 0 ? "" : `: ${describeKinds(hit.kinds)}`}`,
        )
      : []),
    ...(tickets.gaps > 0
      ? [
          `${tickets.gaps === 1 ? "a linked ticket's core requirement looks" : `${tickets.gaps} of the linked tickets' core requirements look`} missing (see Ticket coverage)`,
        ]
      : []),
    ...checks.reasons,
    ...(verifyReason === undefined ? [] : [verifyReason]),
    ...((options.heldResolutions ?? 0) > 0
      ? [
          `${options.heldResolutions === 1 ? "a resolved review thread still counts" : `${options.heldResolutions} resolved review threads still count`}: a blocking or protected finding counts as resolved only when someone other than the PR's author, with write access, resolves it, or once a recheck finds it fixed`,
        ]
      : []),
  ];
  // What blocks first: a failed batch, say, comes before it in the summary but only holds approval.
  const blockingReason =
    decision.event === "REQUEST_CHANGES" ? (checks.blockingReason ?? verifyReason) : undefined;
  const mainReason = blockingReason ?? reasons[0];
  const openCounts = countFindings(open);
  const coverage = runCoverage(prepared, options);
  const summaryInput: SummaryInput = {
    headSha: pr.headSha,
    // The files to read again only: prepare also lists files no review reads, such as lockfiles.
    files: options.rereadOnly === true ? plan.files.map(({ file }) => file) : prepared.files,
    ...(prepared.modeChanges === undefined ? {} : { modeChanges: prepared.modeChanges }),
    coverage,
    plan,
    ...(notReviewed.length === 0 ? {} : { notReviewed }),
    decision: {
      event: decision.event,
      ...(decision.label === undefined ? {} : { label: decision.label }),
      reasons,
    },
    findings: open,
    conventionFilesOmitted: prepared.conventionFilesOmitted,
    conventionFilesCopies: prepared.conventionFilesCopies ?? [],
    rulePackProblems: prepared.rulePackProblems ?? [],
    findingsOverLimit: overLimit,
    ...(leftOut.size === 0 ? {} : { nitsReadBefore: leftOut.size }),
    noLongerChanged: prepared.noLongerChanged,
    ...(tickets.table === undefined ? {} : { tickets: tickets.table }),
    ...(checks.rows.length === 0
      ? {}
      : {
          checks: {
            rows: checks.rows.map((check) => ({
              name: check.name,
              result: check.result,
              effect: check.effect,
              overridden: check.overridden,
              reason: check.reason,
            })),
          },
        }),
    ...(options.verifyPlan === undefined ? {} : { verifyPlan: options.verifyPlan }),
    ...prWalkthrough(options.walkthrough, prepared),
    // The team's learnings this run's prompts had (NIC-1081), so people see them at work.
    learningsApplied: [...new Set(prepared.jobs.flatMap((job) => job.learningIds ?? []))],
    ...(options.notices === undefined || options.notices.length === 0
      ? {}
      : { notices: options.notices }),
    ...(prepared.ci === undefined || prepared.ci.length === 0
      ? {}
      : { ci: ciForSummary(prepared.ci) }),
    ...(options.commandHandle === undefined ? {} : { commandHandle: options.commandHandle }),
    ...(options.ackOrg === undefined ? {} : { ackOrg: options.ackOrg }),
    // What to do next (NIC-2560). A spend cap's reason says what helps itself.
    ...(notReviewed.length > 0 &&
    (options.spendCap === undefined || options.rereadOnly === true) &&
    decision.outcome !== "skipped"
      ? {
          reviewAgain: {
            ...(waitingBatches > 0 ? { author: waitsUntil } : {}),
            ...(options.rereadOnly === true ? { full: true as const } : {}),
          },
        }
      : {}),
    ...(options.skippedUnread === undefined || decision.outcome === "skipped"
      ? {}
      : {
          skippedUnread: {
            files: options.skippedUnread.files,
            approval: skippedApproval(options.skippedUnread.holds, decision.event),
          },
        }),
    ...(decision.holds.includes("full_review_required")
      ? {
          awaitsFullReview: true,
          ...(options.fullReviewTried === true ? { fullReviewTried: true } : {}),
          ...(options.largePr?.byHand === true ? { fullReviewByHand: true } : {}),
          ...(options.fullReviewOrFiles === undefined
            ? {}
            : { fullReviewOrFiles: options.fullReviewOrFiles }),
        }
      : {}),
    ...(fullReviewLast
      ? {
          fullReviewLast: {
            ...(options.largePr?.queues === true ? { queued: queuedOn } : {}),
            ...(options.largePr?.mayCount === true ? { mayCount: true as const } : {}),
          },
        }
      : {}),
    ...(humanApproval !== undefined && decision.holds.includes("human_approval_required")
      ? { humanApproval }
      : {}),
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    ...(options.batches === undefined ? {} : { batches: options.batches }),
    ...(shadowRetired > 0 ? { shadowRetired } : {}),
    ...(options.threadsUnread !== undefined && others.length > 0
      ? { threadsUnread: options.threadsUnread }
      : {}),
    ...(blockerOf.size === 0 ? {} : { blockers: blockerOf }),
    ...(outdatedHeld.length === 0 ? {} : { outdated: new Set(outdatedHeld) }),
  };
  const summary = renderSummary(summaryInput, {
    maxLength: GITHUB_COMMENT_LIMIT - SUMMARY_MARKER_ROOM,
  });

  const held = heldOf(
    decision,
    options.commandHandle,
    prepared.ci,
    ownOpen,
    new Set(outdatedHeld),
    humanApproval,
    options.fullReviewTried === true,
    options.largePr?.byHand === true,
    options.fullReviewOrFiles,
  );
  // The review body gives the reason itself when no open finding is what blocks or holds
  // approval (NIC-2089). Not in `held`: post compares that to decide whether to post a review.
  // With nothing blocking counted at all, the open should-fix findings are what does (NIC-2364).
  const unexplained =
    decision.event === "REQUEST_CHANGES"
      ? openCounts.blocking === 0 && decision.counts.blocking > 0
      : decision.event === "COMMENT" && open.length === 0 && held.held === undefined;

  return {
    target: prepared.target,
    pr: {
      title: pr.title,
      author: pr.author,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
      baseRef: pr.baseRef,
      headRef: pr.headRef,
    },
    inline: keptOf(inline),
    body: keptOf(body),
    dropped: [
      ...misplaced.map((finding) => ({ finding, reason: "misplaced" as const })),
      ...outside.duplicates.map((finding) => ({ finding, reason: "duplicate" as const })),
      ...mergedAway.map((finding) => ({ finding, reason: "merged" as const })),
      ...deduped.dropped.map(({ finding }) => ({
        finding,
        reason: "duplicate" as const,
      })),
      ...[...leftOut].map((finding) => ({ finding, reason: "read_before" as const })),
    ],
    overLimit,
    decision,
    complete,
    batches,
    plan: { reviewed: plan.files.length, skipped: plan.skipped.length },
    filesUnread: notReviewed.length,
    summary,
    headline: renderHeadline(
      summaryInput,
      unexplained && mainReason !== undefined
        ? { text: mainReason, others: reasons.length - 1 }
        : undefined,
    ),
    ...held,
    openCounts,
    ...(mainReason === undefined
      ? {}
      : {
          decisionReason: {
            text: typeof mainReason === "string" ? mainReason : mainReason.text,
            others: reasons.length - 1,
          },
        }),
    kind: prepared.kind,
    posted,
    escalated,
    reraised,
    // Not a file with findings cut past the limit: one of those could have been the re-raise.
    reviewedNow: statuses.flatMap(({ file, status }) =>
      status === "reviewed" && !unsettled.has(file.path) ? [file.path] : [],
    ),
    reviewedFiles: reviewedFiles(prepared, statuses, unsettled),
    others: others.length,
    ticketGaps: tickets.gaps,
    misses: reviewerMisses(
      // One already resolved may be no problem at all: none counts as missed then.
      options.threadsUnread === undefined ? others : [],
      new Set(
        statuses.flatMap(({ file, status }) =>
          status === "reviewed" || status === "done" ? [file.path] : [],
        ),
      ),
      // Ours, open or closed, and those dropped as duplicates of a comment: all caught.
      [
        ...ownOpen,
        ...closed.map((entry) => entry.finding),
        ...deduped.dropped.map((entry) => entry.finding),
        ...mergedAway,
        ...leftOut,
      ],
    ),
  };
}

/**
 * What the summary says of failed batches (NIC-1733): how many, and how many files they held,
 * which weren't reviewed. Such as "2 batches failed: the 9 files in them weren't reviewed".
 */
function failedBatchesText(batches: number, files: number): string {
  const failed = `${count(batches, "batch", "batches")} failed`;
  if (files === 0) return failed;
  if (batches === 1) {
    return files === 1
      ? `${failed}: its file wasn't reviewed`
      : `${failed}: the ${count(files, "file")} in it weren't reviewed`;
  }
  return `${failed}: the ${count(files, "file")} in them weren't reviewed`;
}

/** A planned file, with how its batch went: `failed` when it produced no result. */
interface BatchFileStatus {
  file: FileDiff;
  depth: ReadingDepth;
  status: "reviewed" | "done" | "skipped" | "failed";
}

/**
 * Every planned file with how its batch went, in one walk of the plan. A file an earlier run
 * already reviewed is `done` (it wasn't in the prompt), read at the closer of the two depths.
 */
function batchFileStatuses(
  prepared: PreparedReview,
  batches: readonly BatchReport[],
): BatchFileStatus[] {
  const reports = new Map(batches.map((batch) => [batch.index, batch]));
  const doneDepth = new Map(prepared.done.map((entry) => [entry.path, entry.depth]));
  return prepared.plan.batches.flatMap((batch) => {
    const report = reports.get(batch.index);
    const failed = report === undefined || report.error !== undefined;
    return batch.files.map(({ file, depth }): BatchFileStatus => {
      const done = doneDepth.get(file.path);
      if (failed) return { file, depth, status: "failed" };
      // A done file keeps the closer depth it was read at before, also in a skipped batch.
      if (done !== undefined) return { file, depth: done, status: "done" };
      if (report.skipped === true) return { file, depth, status: "skipped" };
      return { file, depth, status: report.done === true ? "done" : "reviewed" };
    });
  });
}

/**
 * The file versions this run reviewed, to record: the files of batches that produced a result,
 * were done already, or only moved files, unless some of their findings were cut. Files whose
 * PR change hasn't moved since they were reviewed are covered at this head too, whatever
 * happened to the batches. Deleted files have no blob at head and aren't listed.
 */
function reviewedFiles(
  prepared: PreparedReview,
  statuses: readonly BatchFileStatus[],
  unsettled: ReadonlySet<string>,
): ReviewedFile[] {
  return [
    ...prepared.unchanged,
    ...statuses.flatMap(({ file, depth, status }) => {
      if (status === "failed" || unsettled.has(file.path)) return [];
      const blobSha = reviewedBlobOf(file);
      // Its earlier names (it was renamed since) are reviewed with it: the PR doesn't change
      // them any more.
      const names = (file.alsoReviewedAs ?? []).map((path) => ({
        path,
        blobSha: NOT_CHANGED,
        baseBlobSha: undefined,
        depth,
      }));
      return blobSha === undefined
        ? names
        : [{ path: file.path, blobSha, baseBlobSha: file.oldBlob, depth }, ...names];
    }),
  ];
}

/** Adds one run's usage onto a batch, so a later total still counts it. */
function addUsage(batch: BatchOutcome, extra: HarnessUsage | undefined): void {
  if (extra === undefined) return;
  const usage = batch.usage;
  const sum = (left: number | undefined, right: number | undefined) => (left ?? 0) + (right ?? 0);
  batch.usage = {
    inputTokens: sum(usage?.inputTokens, extra.inputTokens),
    outputTokens: sum(usage?.outputTokens, extra.outputTokens),
    cacheReadTokens: sum(usage?.cacheReadTokens, extra.cacheReadTokens),
    cacheWriteTokens: sum(usage?.cacheWriteTokens, extra.cacheWriteTokens),
    costUsd: sum(usage?.costUsd, extra.costUsd),
  };
}

/**
 * Checks this run's new findings with the verifier and writes the survivors back onto the
 * batches and the carried findings. A run that fails keeps its findings, marked unverified.
 */
async function verifyPrepared(
  deps: ReviewDeps,
  repo: Repo,
  prepared: PreparedReview,
  outcomes: readonly BatchOutcome[],
  verifier: NonNullable<ReviewOptions["verifier"]>,
  cwd: string,
  runId: string,
): Promise<{ carried: PreparedReview["carried"]; notice?: string }> {
  const collected: Finding[] = [];
  const slots: { kind: "batch" | "carried"; index: number; findingIndex: number }[] = [];
  for (const outcome of outcomes) {
    for (const [findingIndex, finding] of (outcome.findings ?? []).entries()) {
      collected.push(finding);
      slots.push({ kind: "batch", index: outcome.index, findingIndex });
    }
  }
  prepared.carried.forEach((carried, index) => {
    carried.findings.forEach((finding, findingIndex) => {
      collected.push(finding);
      slots.push({ kind: "carried", index, findingIndex });
    });
  });
  if (collected.length === 0) return { carried: prepared.carried };

  const byPath = new Map(prepared.files.map((file) => [file.path, file]));
  const read = lineReader(repo);
  const outside = outsideDiffCandidate(prepared);
  const blobOf = async (finding: Finding) => {
    const file = byPath.get(finding.path);
    // A finding on a file outside the diff (NIC-1767) is read from that file at head.
    if (file === undefined && outside(finding)) {
      return exactBlobAt(repo, prepared.pr.headSha, finding.path);
    }
    return finding.side === "LEFT" ? file?.oldBlob : file?.newBlob;
  };
  const excerpts = await Promise.all(
    collected.map(async (finding) => {
      const lines = await read(await blobOf(finding));
      return lines.length === 0 ? undefined : codeExcerpt(lines, finding);
    }),
  );
  const conventions = await readReviewConventionsAt(
    repo,
    prepared.pr.baseSha,
    prepared.plan.files.map((planned) => planned.file.path),
    prepared.config.conventions,
  );
  const selected = await selectRulePacks(prepared.config.rulepacks, {
    repo,
    baseSha: prepared.pr.baseSha,
  });
  const comments = verifierComments(prepared);
  const files = prepared.plan.files.map((planned) => ({
    file: planned.file,
    depth: planned.depth,
  }));
  const pr = {
    title: prepared.pr.title,
    body: prepared.pr.body,
    author: prepared.pr.author,
    baseRef: prepared.pr.baseRef,
    headRef: prepared.pr.headRef,
  };
  const verdicts: Verdict[] = [];
  const runs = verifierRuns(collected);
  for (const [index, targets] of runs.entries()) {
    const count = targets.length;
    deps.progress(`Verifying ${count} ${count === 1 ? "finding" : "findings"}…`);
    // A finding may cite a rule from its directory's own files, or from one whose globs match its
    // file. Its path is the model's, so only a file under review is looked up.
    const cited = targets.map((target) => target.finding.path).filter((path) => byPath.has(path));
    const directory = await readDirectoryConventionsAt(repo, prepared.pr.baseSha, cited, {
      globs: prepared.config.conventions,
      root: conventions.shared,
    });
    const prompt = buildVerifierPrompt({
      pr,
      comments,
      conventions: conventions.shared,
      directoryConventions: directory.files,
      scopedConventions: scopedConventionsFor(conventions.scoped, cited),
      someScoped: conventions.scoped.length > 0,
      rulePacks: selected.packs,
      files,
      targets: targets.map((target) => {
        const at = Number(target.id.slice(1)) - 1;
        const excerpt = excerpts[at];
        return excerpt === undefined ? target : { ...target, excerpt };
      }),
    });
    const checked = await runVerifier(
      verifier.harness,
      { index, prompt },
      {
        cwd,
        model: verifier.model,
        timeoutMs: verifier.timeoutMs ?? 20 * 60_000,
        runId: `${runId}-verify-${index}`,
        ...(verifier.thinkingTokens === undefined
          ? {}
          : { thinkingTokens: verifier.thinkingTokens }),
      },
    );
    const host = outcomes.find((outcome) => outcome.usage !== undefined) ?? outcomes[0];
    if (host !== undefined) addUsage(host, checked.usage);
    if (checked.verdicts === undefined) {
      deps.progress("A verifier run failed; those findings stay unverified.");
      continue;
    }
    verdicts.push(
      ...verdictsForRun(
        checked.verdicts,
        targets.map((target) => target.id),
      ),
    );
  }
  const settled = settleFindings(collected, verdicts);
  const byBatch = new Map<number, Finding[]>();
  for (const outcome of outcomes) {
    if (outcome.findings !== undefined) byBatch.set(outcome.index, []);
  }
  const carried = prepared.carried.map((entry) => ({ ...entry, findings: [] as Finding[] }));
  settled.findings.forEach((finding, index) => {
    if (finding === undefined) return;
    const slot = slots[index];
    if (slot === undefined) return;
    if (slot.kind === "batch") byBatch.get(slot.index)?.push(finding);
    else carried[slot.index]?.findings.push(finding);
  });
  for (const outcome of outcomes) {
    const next = byBatch.get(outcome.index);
    if (next !== undefined) outcome.findings = next;
  }
  return { carried, notice: verificationNotice(settled.stats) };
}

/**
 * Reviews one PR on this machine and returns what would be posted, without posting anything:
 * clone, plan, a reviewer run per batch, placement, duplicate checks and the decision. The
 * review workflow (NIC-811) runs the same stages in separate tasks: `prepareReview`, `runBatch`
 * per batch in a sandbox, then `finishReview`. With `options.verifier`, new findings are checked
 * first.
 */
export async function runReview(deps: ReviewDeps, options: ReviewOptions): Promise<ReviewReport> {
  const { target } = options;
  const pr = await deps.github.pull(target);
  const work = await deps.workDir();
  try {
    deps.progress(`Cloning ${target.owner}/${target.repo} at ${pr.headSha.slice(0, 12)}…`);
    const repo = await deps.clone({
      url: deps.cloneUrl(target),
      dir: work.dir,
      headSha: pr.headSha,
      otherShas: [pr.baseSha],
      token: deps.token,
    });
    const prepared = await prepareReview(deps, target, repo, pr);
    // The walkthrough (NIC-1641) runs beside the review's batches; a failed one is left out.
    const walkthrough =
      options.walkthrough !== undefined && wantsWalkthrough(prepared)
        ? runWalkthrough(
            deps.harness,
            { index: prepared.jobs.length, prompt: walkthroughPrompt(prepared) },
            {
              cwd: work.dir,
              model: options.walkthrough.model,
              timeoutMs: Math.min(options.batchTimeoutMs, WALKTHROUGH_TIMEOUT_MS),
              runId: `${options.runId}-walkthrough`,
            },
          )
        : undefined;
    const categoryOf = await categoriesOf(prepared);
    const outcomes: BatchOutcome[] = [];
    for (const job of prepared.jobs) {
      if (job.prompt === undefined) continue;
      deps.progress(`Reviewing batch ${job.index + 1} of ${prepared.jobs.length}…`);
      const outcome = await runBatch(deps.harness, job, {
        cwd: work.dir,
        model: options.model,
        timeoutMs: options.batchTimeoutMs,
        runId: `${options.runId}-batch-${job.index}`,
        ...(options.thinkingTokens === undefined ? {} : { thinkingTokens: options.thinkingTokens }),
        ...(prepared.reviewerSystem === undefined ? {} : { system: prepared.reviewerSystem }),
        ...(prepared.reviewerShared === undefined ? {} : { shared: prepared.reviewerShared }),
      });
      outcomes.push(withCategories(outcome, categoryOf));
    }
    const verified =
      options.verifier === undefined
        ? undefined
        : await verifyPrepared(
            deps,
            repo,
            prepared,
            outcomes,
            { ...options.verifier, timeoutMs: options.batchTimeoutMs },
            work.dir,
            options.runId,
          );
    const walked = await walkthrough;
    if (walked?.error !== undefined) deps.progress("The walkthrough failed; the summary has none.");
    const latest = await deps.github.pull(target);
    const report = await finishReview(
      repo,
      verified === undefined ? prepared : { ...prepared, carried: verified.carried },
      outcomes,
      latest.headSha,
      {
        ...(latest.draft === true ? { draft: true } : {}),
        ...(verified?.notice === undefined ? {} : { notices: [verified.notice] }),
        ...(walked?.walkthrough === undefined ? {} : { walkthrough: walked.walkthrough }),
      },
    );
    return walked?.usage === undefined ? report : { ...report, walkthroughUsage: walked.usage };
  } finally {
    await work.remove();
  }
}
