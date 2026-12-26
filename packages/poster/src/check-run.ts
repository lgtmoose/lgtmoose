import type { CheckConclusion, Finding, Severity } from "@lgtmoose/core";
import { clip } from "@lgtmoose/summary";

/** The check run's name on every PR. */
export const CHECK_NAME = "LGTMoose";

/** GitHub takes at most this many annotations per create or update request. */
export const ANNOTATIONS_PER_REQUEST = 50;

/** GitHub's limits on check-run output fields. */
const SUMMARY_LIMIT = 65_535;
export const TEXT_LIMIT = 65_535;
const ANNOTATION_TITLE_LIMIT = 255;
const ANNOTATION_MESSAGE_LIMIT = 64 * 1024 - 1;

export type AnnotationLevel = "notice" | "warning" | "failure";

/** One check-run annotation, as GitHub's API takes it. */
export interface Annotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: AnnotationLevel;
  title: string;
  message: string;
}

const LEVEL: Record<Severity, AnnotationLevel> = {
  blocking: "failure",
  should_fix: "warning",
  nit: "notice",
};

/**
 * Annotations for findings on the new version of a file. Annotations point at lines of the head
 * commit, so findings on deleted lines (LEFT) get none. They are plain text in GitHub's UI, so
 * nothing is escaped, only cut to GitHub's limits.
 */
export function annotationsFor(findings: readonly Finding[]): Annotation[] {
  return findings
    .filter((finding) => finding.side === "RIGHT")
    .map((finding) => ({
      path: finding.path,
      start_line: finding.start_line ?? finding.line,
      end_line: finding.line,
      annotation_level: LEVEL[finding.severity],
      title: clip(finding.title, ANNOTATION_TITLE_LIMIT),
      message: clip(finding.body, ANNOTATION_MESSAGE_LIMIT),
    }));
}

export const QUEUED_CHECK_EXTERNAL_ID_PREFIX = "lgtmoose-queue-";

/** The `external_id` of a check run on `headSha` whose ID `closeCheckRun` freed: the queue's, or by `freeId`. */
export function closedCheckExternalId(headSha: string): string {
  return `lgtmoose-closed-${headSha}`;
}

/** Deterministic `external_id` for a queued check run on `headSha` so refreshes update in place. */
export function queuedCheckExternalId(headSha: string): string {
  return `${QUEUED_CHECK_EXTERNAL_ID_PREFIX}${headSha}`;
}

export interface QueuedCheckRunInput {
  headSha: string;
  /** Defaults to `"queued"`; set `"in_progress"` when dequeued for immediate review. */
  status?: "queued" | "in_progress";
  title: string;
  summary: string;
  text?: string;
  existingId?: number;
  externalId?: string;
}

/**
 * Ends the text of a check run `closeCheckRun` completed (NIC-1755), hidden: it holds no decision
 * of its run's, so `checkRunsOn` never lists it as one that finished the head.
 */
export const CLOSED_CHECK_MARKER = "<!-- lgtmoose:closed-without-decision -->";

/**
 * Ends the text of a check run `closeCheckRun` completed with its run's own result (NIC-2106): a
 * later close may show it again, but `checkRunsOn` never lists it, since its run didn't finish.
 */
export const CLOSED_AS_POSTED_MARKER = "<!-- lgtmoose:closed-as-posted -->";

/** The in-progress check run a review run shows while it runs (NIC-1755). */
export interface StartCheckRunInput {
  headSha: string;
  /** The run's own ID, which every later write to its check run names (`CheckRunInput`). */
  externalId: string;
  title: string;
  summary: string;
}

/** How a run that ended without writing its decision closes its in-progress check run. */
export interface CloseCheckRunInput {
  headSha: string;
  /** The run's ID, as `StartCheckRunInput.externalId`. Undefined for one that never had a run. */
  externalId: string | undefined;
  /** Used when the head has no earlier completed check run of ours to show again. */
  conclusion: CheckConclusion;
  title: string;
  summary: string;
  /** Shown under another run's result, when that's what it shows: why it does. */
  note: string;
  /**
   * The run's review is out, and `conclusion` is its result (NIC-2106): used whatever the head's
   * earlier result, and shown again by later closes. Only a newer run's result is shown instead.
   */
  posted?: boolean;
  /**
   * The PR's diff changed since the head's earlier result (NIC-2363): one that passes isn't shown
   * again, by later closes either. `unknown` when the run didn't find out: not shown by this close.
   */
  diffChanged?: true | "unknown";
  /**
   * The run whose approval still stands on the head, by the caller's records (NIC-2392). With
   * `diffChanged`, its pass is still shown on the check run of a run older than it.
   */
  newerApproval?: string;
  /** Also closes the queue's check run on the head when it's still open: no run took it over. */
  queued?: boolean;
  /**
   * Also frees the run's ID on the check run it closes (NIC-2454): the run goes on at another
   * commit, and gets a new check run here if it comes back.
   */
  freeId?: boolean;
}

export interface CheckRunInput {
  headSha: string;
  conclusion: CheckConclusion;
  /** One line, such as "Changes requested: 2 blocking findings". */
  title: string;
  /** Markdown, such as the rendered summary. */
  summary: string;
  text?: string;
  annotations: readonly Annotation[];
  /**
   * Where a person should look, such as the summary comment's URL. Worth giving for
   * `action_required`, which asks someone to act.
   */
  detailsUrl?: string;
  /**
   * A run to complete instead of creating a new one, such as a queued one. Updates add to a
   * run's annotations, so don't pass a run that already has them.
   */
  existingId?: number;
  /**
   * Makes creating the run idempotent: GitHub keeps it as the run's `external_id`, and a run
   * of this check on the head with this ID is reused instead of creating another (say, the
   * post step's run ID, so a retry doesn't add a second check run). The in-progress run
   * `startCheckRun` started under this ID is completed.
   */
  externalId?: string;
}

/**
 * The output object for one request, with at most one page of annotations. `text` is always sent:
 * left out, an update could keep the text the check run had, such as `CLOSED_CHECK_MARKER` on one
 * that now holds a decision.
 */
export function checkOutput(
  input: Pick<CheckRunInput, "title" | "summary" | "text">,
  annotations: readonly Annotation[],
): Record<string, unknown> {
  return {
    title: clip(input.title, ANNOTATION_TITLE_LIMIT),
    summary: clip(input.summary, SUMMARY_LIMIT),
    text: clip(input.text ?? "", TEXT_LIMIT),
    ...(annotations.length === 0 ? {} : { annotations }),
  };
}

/** Splits annotations into the pages GitHub accepts per request. */
export function annotationPages(annotations: readonly Annotation[]): Annotation[][] {
  const pages: Annotation[][] = [];
  for (let i = 0; i < annotations.length; i += ANNOTATIONS_PER_REQUEST) {
    pages.push(annotations.slice(i, i + ANNOTATIONS_PER_REQUEST));
  }
  return pages;
}
