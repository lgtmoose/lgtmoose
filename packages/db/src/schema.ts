import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/**
 * Embedding size for learnings. 1024 fits Amazon Titan Text Embeddings v2 by default and
 * OpenAI text-embedding-3 with `dimensions: 1024`.
 */
export const EMBEDDING_DIMENSIONS = 1024;

// GitHub comment IDs are already above 2^31, so they are stored as bigint. `mode: "number"` is
// safe: JavaScript numbers are exact up to 2^53.

/**
 * Default tenant ID for self-hosted deployments and rows migrated before multi-tenancy (NIC-1547).
 */
export const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000000";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const tenantPlan = pgEnum("tenant_plan", [
  "open_source",
  "trial",
  "pro",
  "business",
  "enterprise",
  "self_hosted",
]);
export const tenantStatus = pgEnum("tenant_status", [
  "pending",
  "trial",
  "active",
  "suspended",
  "deleted",
]);

/**
 * Tenants (NIC-1547): a GitHub App installation / customer workspace, or the default self-hosted
 * tenant (`DEFAULT_TENANT_ID`).
 */
export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    githubInstallationId: bigint("github_installation_id", { mode: "number" }),
    githubAccountId: bigint("github_account_id", { mode: "number" }),
    login: text("login").notNull(),
    accountType: text("account_type").notNull(),
    plan: tenantPlan("plan").notNull().default("trial"),
    status: tenantStatus("status").notNull().default("active"),
    limits: jsonb("limits").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("tenants_github_installation_id_key")
      .on(t.githubInstallationId)
      .where(sql`${t.githubInstallationId} is not null`),
    index("tenants_github_account_idx").on(t.githubAccountId),
    index("tenants_status_idx").on(t.status),
  ],
);

const tenantId = () =>
  uuid("tenant_id")
    .notNull()
    .default(DEFAULT_TENANT_ID)
    .references(() => tenants.id);

export const severity = pgEnum("severity", ["blocking", "should_fix", "nit"]);
export const diffSide = pgEnum("diff_side", ["LEFT", "RIGHT"]);
/**
 * Who raised a finding: our review (`self`), another reviewer (`bot`, `human`), or a verify run
 * (`verify`, NIC-1323): a failed scenario, with no line.
 */
export const findingSource = pgEnum("finding_source", ["self", "bot", "human", "verify"]);
export const findingStatus = pgEnum("finding_status", [
  "open",
  "fixed",
  "declined",
  "disputed",
  "resolved_by_human",
  "outdated",
  // Raised in shadow mode and never answered: retired by the first live run (NIC-1141), since it
  // has no thread anyone could see, reply to or resolve. Neither fixed nor declined.
  "shadow",
]);
export const findingEventType = pgEnum("finding_event_type", [
  "raised",
  "replied",
  "fixed",
  "declined",
  "dispute_answered",
  "resolved",
  "outdated",
  // Raised again more severely: the finding now has the higher severity.
  "escalated",
  // A person unresolved the finding's review thread after resolving it: open again.
  "unresolved",
  // A person said it's fixed, from the CLI or the dashboard (NIC-1140): rechecked first, and
  // closed only on the recheck's word.
  "fix_claimed",
  // Raised in shadow mode, unanswered, and retired by the first live run (NIC-1141).
  "shadow_retired",
]);
export const runKind = pgEnum("run_kind", ["first", "incremental", "comments", "full"]);
export const runStatus = pgEnum("run_status", [
  "queued",
  "running",
  "succeeded",
  "failed",
  "superseded",
  // Posted nothing: another run's review already covered its head. Its head counts as
  // reviewed, but it never counts as a newer run that posted.
  "covered",
  // Never reviewed because its gate said no (NIC-1221): its trigger, the wait for CI or a spend
  // cap turned it away in the prepare step. `turned_away` on the run says which. Counted like a
  // superseded run everywhere: it reviewed nothing and posted nothing.
  "turned_away",
]);
export const reviewDepth = pgEnum("review_depth", ["full", "move", "mechanical", "skipped"]);
export const learningKind = pgEnum("learning_kind", [
  "accepted_pattern",
  "correction",
  "convention",
  "scoping",
]);
export const learningStatus = pgEnum("learning_status", ["pending", "active", "retired"]);
/**
 * What happened to a learning: proposed (stored, pending or active), applied (active as
 * proposed: its author had the access), approved (a pending one made active by someone with
 * the access), retired (`forget`). From outcomes (NIC-1081): reinforced (a finding whose prompt
 * had it was fixed), not_followed (a finding it should have covered was declined anyway, for a
 * person to sharpen or retire it).
 */
export const learningEventType = pgEnum("learning_event_type", [
  "proposed",
  "applied",
  "approved",
  "retired",
  "reinforced",
  "not_followed",
]);
export const reaction = pgEnum("reaction", ["+1", "-1"]);

export const pullRequests = pgTable(
  "pull_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    installationId: integer("installation_id").notNull(),
    /** owner/name */
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    author: text("author").notNull(),
    /**
     * The author's numeric GitHub user ID (`pull_request.user.id`, NIC-1230), which a rename
     * doesn't change: personal tokens are keyed by it. Null for PRs recorded before it was kept.
     */
    authorId: bigint("author_id", { mode: "number" }),
    headSha: text("head_sha").notNull(),
    baseSha: text("base_sha").notNull(),
    lastReviewedSha: text("last_reviewed_sha"),
    commentsThrough: timestamp("comments_through", { withTimezone: true }),
    statusLabel: text("status_label"),
    summaryCommentId: bigint("summary_comment_id", { mode: "number" }),
    /**
     * The event of the last review we posted (APPROVE, COMMENT or REQUEST_CHANGES), so a run
     * with nothing new can tell whether the review on GitHub still says the right thing.
     */
    lastReviewEvent: text("last_review_event"),
    /** That review's GitHub ID, to tell whether an approval was dismissed since. */
    lastReviewId: bigint("last_review_id", { mode: "number" }),
    /**
     * Why that review said approval is held (NIC-1771): its body's held sentence, or null with
     * none. A run with nothing new posts again when its own differs.
     */
    lastReviewHeld: text("last_review_held"),
    paused: boolean("paused").notNull().default(false),
    /**
     * Whether the review and label recorded above came from a run in shadow mode (NIC-1141):
     * then they were never on GitHub, and a live run doesn't go by them. Null: not known, so
     * not trusted either.
     */
    reviewShadow: boolean("review_shadow"),
    /**
     * Whether the reconciler last saw the open PR as one LGTMoose doesn't review: a draft, or
     * labelled `skip-lgtmoose` (`outOfReview`). The dashboard's Waiting on credentials list leaves
     * such PRs out, as the reconciler does. False until a sweep sees it so.
     */
    outOfReview: boolean("out_of_review").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("pull_requests_repo_number_key").on(t.tenantId, t.repo, t.number)],
);

export const reviewRuns = pgTable(
  "review_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    pullRequestId: uuid("pull_request_id")
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    headSha: text("head_sha").notNull(),
    /**
     * The PR's base commit when the run started (NIC-2363): tells a later run at the same head
     * whether the base changed since. Null for runs from before it was kept.
     */
    baseSha: text("base_sha"),
    fromSha: text("from_sha"),
    kind: runKind("kind").notNull(),
    status: runStatus("status").notNull().default("queued"),
    executionArn: text("execution_arn"),
    filesTotal: integer("files_total"),
    filesDone: integer("files_done").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }),
    error: text("error"),
    /**
     * When the event the run reviews happened (the dispatcher's job time, the PR's
     * `updated_at`): runs of a PR are ordered by it, not by when their rows were made.
     */
    eventAt: timestamp("event_at", { withTimezone: true }),
    /**
     * Whether the run reviews the code (NIC-1204), set as its prepare step plans it: false for one
     * that only judges replies or answers explains because its trigger kept it from the code.
     * Null until planned.
     */
    reviewsCode: boolean("reviews_code"),
    /**
     * When the run's prepare step took the PR's pending replies and explains (NIC-1288), set just
     * before it takes them. From then on it takes no more, so a reply that arrives after is
     * answered by a run beside it. Null until then, and for runs that take none.
     */
    repliesTakenAt: timestamp("replies_taken_at", { withTimezone: true }),
    /**
     * Whether the run wrote PR-level state (summary, label, the PR's record): set when it
     * succeeds, and when a covered run writes the PR's outputs. Older runs defer to such a run.
     */
    wrotePr: boolean("wrote_pr").notNull().default(false),
    /**
     * What a run that wrote PR-level state set there: the status label, and the review it posted
     * (event and GitHub ID). The reconciler puts the PR back to these when its head returns to
     * this run's head (a force-push back to a reviewed commit).
     */
    statusLabel: text("status_label"),
    reviewEvent: text("review_event"),
    reviewId: bigint("review_id", { mode: "number" }),
    /**
     * That review's held sentence, as `last_review_held` (NIC-1800). Null with none, for a run
     * that posted no review, and for runs from before it was kept: restored as none.
     */
    reviewHeld: text("review_held"),
    /**
     * The spend cap that kept batches of this run from running (NIC-1079): `pr_runs`, `pr_cost`,
     * `repo_monthly` or `monthly`. A run with one doesn't count as having reviewed its head, so
     * `@lgtmoose review` or the next push reviews it.
     */
    spendCap: text("spend_cap"),
    /**
     * Why a `turned_away` run never reviewed (NIC-1221): `trigger` (it waits for a trigger),
     * `not_a_trigger` (its event doesn't start reviews), `checks` (it waits for CI),
     * `spend_cap`, `credentials_required` (its author stored no personal credential: the access
     * gate), `bot_or_fork` (the access gate skips those) or `conversation_credentials` (a run for
     * replies or `explain` the access gate turned away, which leaves its PR as it was) or
     * `credentials_reviewed_head` (a review command on a reviewed head the gate turned away, which
     * leaves it as it was too) or `nothing_to_recheck` (a claims-only recheck with no fix claim it
     * could check, NIC-1206, which leaves it as it was too) or `full_review_done` (the approval
     * gate's full review of a head that has one, NIC-1738). Plain text, so a new reason needs no
     * migration. Null for every other run, and for runs from before it was kept, which were
     * recorded as superseded.
     */
    turnedAway: text("turned_away"),
    /**
     * For a run the access gate turned away for its author's credentials (`credentials_required`):
     * what its job was, so the review the reconciler queues once they store one is the same: the
     * job's kind (`pr_updated`, `pr_labeled`, ...) and what a person asked for (`review`,
     * `full_review`, ...). For a run a spend cap or a plan's size limit turned away (`spend_cap`,
     * `size_limit`), only what was asked for, if anything: one that only answers leaves a base
     * change to be reviewed (NIC-2390, NIC-2404). Null for every other run, and for runs from
     * before they were kept.
     */
    turnedAwayKind: text("turned_away_kind"),
    turnedAwayRequested: text("turned_away_requested"),
    /**
     * Who the turned-away run's job came from (its `actor`: who commented a review command, say),
     * so a requested review queued again is still theirs, and lifts the PR's caps only when they
     * may. Null for every other run, and for runs from before it was kept.
     */
    turnedAwayActor: text("turned_away_actor"),
    /**
     * When the reconciler queued a run for this turned-away run, once its author stored a
     * credential: one per turned-away run, so a job that was dropped (on a paused PR, say) isn't
     * queued again every reconcile.
     */
    credentialsRequeuedAt: timestamp("credentials_requeued_at", { withTimezone: true }),
    /**
     * Whether the run's post was in shadow mode, so wrote nothing to GitHub (NIC-1141). The post
     * step sets it, holding its claims, before it writes its review and saves findings. Shadow by
     * default: runs from before it was kept, and runs of older control code still finishing during
     * a deploy, were all in shadow mode (an install that went live sets its live ones, see
     * docs/upgrading.md).
     */
    shadow: boolean("shadow").notNull().default(true),
    /**
     * The run reviewed everything it set out to (NIC-1141): no failed or spend-capped batch and
     * no file left unreviewed. Set when it succeeds; null for runs from before it was kept. Only
     * a complete full review counts as the full review that clears findings retired from shadow
     * mode.
     */
    complete: boolean("complete"),
    /**
     * What the run decided (NIC-1145): `approve`, `request_changes` or `comment`, and the open
     * findings it counted, by severity. `skipped` when its head moved before it decided, which
     * is never shown as a decision: it tells a run of this version from an older one. Set by every run that succeeds, a quiet one included (it
     * posts no new review, but still decides); unlike `review_event`, which is only the review a
     * run posted or recorded. Null for a covered, superseded, turned away or failed run, and for runs from
     * before it was kept that recorded no review.
     */
    decision: text("decision"),
    decisionBlocking: integer("decision_blocking"),
    decisionShouldFix: integer("decision_should_fix"),
    decisionNits: integer("decision_nits"),
    /**
     * What kept the decision from approving, apart from findings: `incomplete`,
     * `prompt_injection`, `approve_disabled`, `draft` (NIC-2113), `full_review_required` (NIC-1643) or
     * `human_approval_required` (NIC-1983). Empty when nothing did; null when not kept. Beside them,
     * also on an approval, `skipped_file_unread` (NIC-2604) is a mark for the next `review`, no hold.
     */
    decisionHolds: text("decision_holds").array(),
    /**
     * How many of the findings it counted were other reviewers' comments (NIC-2270): with any,
     * `review` on that head decides again. Null when not known, for runs from before it was kept.
     */
    decisionOthers: integer("decision_others"),
    /**
     * What a run that only decides again on this head needs from this review once its files
     * expired (NIC-2408): the merge base it read the diff from, how many missing core ticket
     * requirements it counted, and whether a linked ticket's text was flagged as a prompt
     * injection. No ticket text. Null for a run that reviewed no code, and for runs from before
     * they were kept: that head's review then counts as incomplete.
     */
    mergeBase: text("merge_base"),
    ticketGaps: integer("ticket_gaps"),
    ticketsInjected: boolean("tickets_injected"),
    /**
     * With `head_sha`, `base_sha` and `merge_base`, what tells whether this full review still counts
     * at a later head once its files expired (NIC-2418): the PR's base branch, and a SHA-256 of the
     * repository's config the review went by, never the config itself. Null as for those above:
     * approval then waits for a full review.
     */
    baseRef: text("base_ref"),
    configSha256: text("config_sha256"),
    /**
     * For a run that read only the files an incomplete review of its head missed (NIC-2568): the
     * first or full review that chain of runs started from. Once such a run is complete, they read
     * the whole pull request between them, so it counts as a full review. Null for every other run,
     * for one whose earlier review no longer counted when it posted, and for one recorded by code
     * from before it was kept: neither counts as a full review.
     */
    restOfRunId: uuid("rest_of_run_id").references((): AnyPgColumn => reviewRuns.id, {
      onDelete: "set null",
    }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("review_runs_pull_request_idx").on(t.tenantId, t.pullRequestId, t.createdAt),
    // An execution's run, looked up by its ARN and joined from its dispatch (NIC-2100).
    index("review_runs_execution_idx").on(t.tenantId, t.executionArn),
  ],
);

export const filesReviewed = pgTable(
  "files_reviewed",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    runId: uuid("run_id")
      .notNull()
      .references(() => reviewRuns.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    blobSha: text("blob_sha").notNull(),
    /**
     * The version on the base side of the PR's diff (the merge base's), when there is one: a
     * file is only reviewed already when both sides match.
     */
    baseBlobSha: text("base_blob_sha"),
    depth: reviewDepth("depth").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("files_reviewed_run_path_key").on(t.tenantId, t.runId, t.path)],
);

export const findings = pgTable(
  "findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    pullRequestId: uuid("pull_request_id")
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => reviewRuns.id, { onDelete: "set null" }),
    fingerprint: text("fingerprint").notNull(),
    ruleCategory: text("rule_category").notNull(),
    severity: severity("severity").notNull(),
    path: text("path"),
    // The file's name on the base side of the PR's diff when the finding was raised: the file an
    // old-side (LEFT) line is in. Followed through the base's renames, never the head's.
    basePath: text("base_path"),
    line: integer("line"),
    startLine: integer("start_line"),
    side: diffSide("side"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    raisedAtSha: text("raised_at_sha").notNull(),
    source: findingSource("source").notNull().default("self"),
    /** Login of the other reviewer, for findings with source bot or human. */
    sourceLogin: text("source_login"),
    status: findingStatus("status").notNull().default("open"),
    githubCommentId: bigint("github_comment_id", { mode: "number" }),
    /**
     * The review whose comments the re-link looked through without finding this one's (NIC-1821).
     * It isn't tried again until a later run posts it in another review.
     */
    relinkTriedReviewId: bigint("relink_tried_review_id", { mode: "number" }),
    githubThreadId: text("github_thread_id"),
    /**
     * When the reactions on this finding's inline comment were last read into `feedback`
     * (NIC-841). The reconciler reads the least recently checked first, a few per run.
     */
    feedbackCheckedAt: timestamp("feedback_checked_at", { withTimezone: true }),
    /**
     * The learnings in the prompt of the batch that raised it (NIC-1081): reinforced when it's
     * fixed, and recorded as not followed when it's declined against one of them.
     */
    learningIds: text("learning_ids").array(),
    /**
     * When a person last said it's fixed, from the CLI or the dashboard (NIC-1140), and who. The
     * next run's recheck takes it first and clears this once it has looked; only the recheck
     * closes it.
     */
    fixClaimedAt: timestamp("fix_claimed_at", { withTimezone: true }),
    fixClaimedBy: text("fix_claimed_by"),
    /**
     * The head a recheck last checked the fix claim at without settling it (NIC-1201): the claim
     * isn't checked again at that head. A new claim clears it.
     */
    fixClaimCheckedSha: text("fix_claim_checked_sha"),
    /**
     * Why it can't close yet (NIC-1202): one of `BLOCKER_REASONS` in @lgtmoose/core, with its
     * detail, as the run that last considered it recorded, at that run's head and when. Shown in
     * the summary, `lgtmoose findings` and the dashboard. Null until a run has.
     */
    blocker: text("blocker"),
    blockerDetail: text("blocker_detail"),
    blockerSha: text("blocker_sha"),
    blockerAt: timestamp("blocker_at", { withTimezone: true }),
    /**
     * What the last recheck that kept it open said, and the head it looked at (NIC-2353):
     * redacted and cut, but untrusted. Cleared when a recheck says it's gone, or it's raised
     * again or reopened. Null: none.
     */
    recheckReason: jsonb("recheck_reason").$type<{ sha: string; text: string }>(),
    /**
     * The other places of the same issue (NIC-1220), when the run that raised it merged findings
     * about one issue into this one: `[{ path, line, start_line?, side }]`, line numbers at
     * `raised_at_sha`. Its body lists them too. A re-raise at any of them matches this finding,
     * and its recheck considers them all. Null: one place.
     */
    alsoAt:
      jsonb("also_at").$type<
        { path: string; line: number; start_line?: number | undefined; side: "LEFT" | "RIGHT" }[]
      >(),
    /**
     * For a `verify` finding (NIC-1323): the verify run that last raised or closed it, and its
     * scenario's ID. A later verify run on the PR that passes the same scenario ID closes it. Null otherwise.
     */
    verifyRunId: uuid("verify_run_id").references(() => verifyRuns.id, { onDelete: "set null" }),
    scenarioId: text("scenario_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("findings_pull_request_fingerprint_key").on(
      t.tenantId,
      t.pullRequestId,
      t.fingerprint,
    ),
    index("findings_open_idx")
      .on(t.tenantId, t.pullRequestId)
      .where(sql`${t.status} = 'open'`),
  ],
);

export const findingEvents = pgTable(
  "finding_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => findings.id, { onDelete: "cascade" }),
    type: findingEventType("type").notNull(),
    actor: text("actor").notNull(),
    /** For a person's event: their GitHub login, when it's known (who resolved a thread, say). */
    actorLogin: text("actor_login"),
    /**
     * A person's event (it has a login), worked out by the database (NIC-1141): what the
     * dashboard reads to tell an answered finding, without reading who answered it.
     */
    human: boolean("human").generatedAlwaysAs(sql`actor_login is not null`),
    /**
     * For a `resolved` event: false when the resolution didn't count, and the finding stayed
     * open (a blocking or protected finding resolved by the PR's author, or by someone whose
     * write access isn't checked yet). Null otherwise.
     */
    counted: boolean("counted"),
    sha: text("sha"),
    githubCommentId: bigint("github_comment_id", { mode: "number" }),
    /**
     * For a `declined` event given from the CLI or the dashboard (NIC-1140), with no GitHub reply
     * behind it: the person's reason. Untrusted text, as a reply's body is. For a `raised` event
     * of a verify finding: that the run lowered it from blocking, and which run (NIC-2105).
     */
    reason: text("reason"),
    /**
     * True while outcome learning hasn't read this answer yet (NIC-1140): the reconciler learns
     * from it and clears it. Null for events that never wait.
     */
    learnPending: boolean("learn_pending"),
    /**
     * How often outcome learning failed on this answer. The reconciler reads the least tried
     * first, and gives up (clearing `learn_pending`) after a few, so one repository whose
     * learning keeps failing never holds up the rest.
     */
    learnAttempts: integer("learn_attempts").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("finding_events_finding_idx").on(t.tenantId, t.findingId, t.createdAt),
    index("finding_events_learn_pending_idx")
      .on(t.tenantId, t.createdAt)
      .where(sql`${t.learnPending}`),
  ],
);

export const pendingReplyStatus = pgEnum("pending_reply_status", [
  // Waiting for a run to judge it.
  "pending",
  // Judged, and acted on.
  "judged",
  // Left alone: a later reply on the same thread took its place, or the judge failed too often.
  "skipped",
]);

export const pendingReplyKind = pgEnum("pending_reply_kind", [
  // A reply on one of our findings' threads, for the reply judge.
  "reply",
  // `@lgtmoose explain` in a finding's thread: answered there by the explainer.
  "explain",
  // `@lgtmoose explain path:line` elsewhere: answered on the PR by the explainer.
  "explain_pr",
]);

/**
 * People's replies on our findings' review threads, waiting for the reply judge (NIC-833), and
 * `@lgtmoose explain` requests, waiting for the explainer (NIC-1053; `kind`). The conversation
 * handler records them; the next run takes up to its limits, oldest first, and the post step
 * acts on each answer. The body is the comment's text as GitHub had it, with credentials and
 * personal data redacted before it's stored. It's untrusted.
 */
export const pendingReplies = pgTable(
  "pending_replies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    pullRequestId: uuid("pull_request_id")
      .notNull()
      .references(() => pullRequests.id, { onDelete: "cascade" }),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => findings.id, { onDelete: "cascade" }),
    /** The reply's review comment ID. */
    githubCommentId: bigint("github_comment_id", { mode: "number" }).notNull(),
    author: text("author").notNull(),
    body: text("body").notNull(),
    kind: pendingReplyKind("kind").notNull().default("reply"),
    status: pendingReplyStatus("status").notNull().default("pending"),
    /** Runs that tried to judge it and got no judgement. */
    attempts: integer("attempts").notNull().default(0),
    /**
     * The run that took it to answer (NIC-1210). Another run takes it only once that run has
     * ended. Null until a run takes it.
     */
    claimedBy: uuid("claimed_by").references(() => reviewRuns.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("pending_replies_comment_key").on(t.tenantId, t.githubCommentId),
    index("pending_replies_pull_request_idx").on(
      t.tenantId,
      t.pullRequestId,
      t.status,
      t.createdAt,
    ),
  ],
);

/**
 * Named-check overrides (NIC-1241): `@lgtmoose override <check>` on a pull request. One row per
 * PR and check, replaced when the check is overridden again. It applies while the check's
 * instruction and mode on the base branch are the ones recorded here. Kept in the database, not
 * the artifact bucket, whose objects expire. `repo` is `owner/name` in lowercase.
 */
export const namedCheckOverrides = pgTable(
  "named_check_overrides",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    /** The check's name, as the config gives it (lowercase). */
    name: text("name").notNull(),
    instruction: text("instruction").notNull(),
    /** `warning` or `error`: the check's mode when it was overridden. */
    mode: text("mode").notNull(),
    /** Who overrode it. */
    login: text("login").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("named_check_overrides_pr_name_key").on(t.tenantId, t.repo, t.prNumber, t.name),
  ],
);

/**
 * The named checks as the pull request's last posted decision settled them (NIC-1241), one row
 * per check, replaced by each decision posted: the commit and base, the run, the result, and
 * whether an override cleared it. `override` reads it to refuse a check that passed, and a claims-only run (NIC-1206)
 * to tell whether the overrides now clear a different set of checks at that commit.
 */
export const namedCheckDecisions = pgTable(
  "named_check_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    /**
     * The base the decision's checks were asked against: its merge base and base branch. A
     * claims-only run falls back on a row only for the same base.
     */
    base: text("base").notNull(),
    /**
     * The run that posted the decision. A run that posts later than a newer run doesn't replace
     * that run's rows (by `review_runs.created_at`). Null once the run is deleted.
     */
    runId: uuid("run_id").references(() => reviewRuns.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    instruction: text("instruction").notNull(),
    mode: text("mode").notNull(),
    /** `pass`, `fail` or `inconclusive`. */
    result: text("result").notNull(),
    overridden: boolean("overridden").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("named_check_decisions_pr_name_key").on(t.tenantId, t.repo, t.prNumber, t.name),
  ],
);

export const learnings = pgTable(
  "learnings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** GitHub org or user the learning belongs to. */
    org: text("org").notNull(),
    /** owner/name, or null for an org-wide learning. */
    repo: text("repo"),
    /** Limits the learning to matching paths. Null applies to the whole repo. */
    pathGlob: text("path_glob"),
    kind: learningKind("kind").notNull(),
    /**
     * The finding category it's about, if any. Never a protected category for a kind that can
     * suppress findings (see @lgtmoose/learnings).
     */
    category: text("category"),
    /** Redacted before it's stored: no secrets, tokens or personal data. */
    text: text("text").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    /**
     * The embeddings model `embedding` came from. Vectors are only compared with ones from the
     * same model, so a change of provider re-embeds rather than comparing unlike vectors.
     */
    embeddingModel: text("embedding_model"),
    status: learningStatus("status").notNull().default("pending"),
    sourceRepo: text("source_repo"),
    sourcePr: integer("source_pr"),
    sourceCommentId: bigint("source_comment_id", { mode: "number" }),
    /**
     * For a learning made from findings people rejected (NIC-1081): their rule category and
     * title nouns, so the same pattern isn't proposed twice. Null otherwise.
     */
    patternKey: text("pattern_key"),
    author: text("author").notNull(),
    /** The author's repo permission when they proposed it: admin, maintain, write, triage, read. */
    authorPermission: text("author_permission").notNull(),
    hits: integer("hits").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("learnings_scope_idx").on(t.tenantId, t.org, t.repo, t.status),
    // One learning per source comment, so a retried proposal isn't stored twice.
    uniqueIndex("learnings_source_comment_key").on(t.tenantId, t.sourceRepo, t.sourceCommentId),
  ],
);

/** A learning's history: kept when it's retired; a learning with events is never deleted. */
export const learningEvents = pgTable(
  "learning_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    learningId: uuid("learning_id")
      .notNull()
      .references(() => learnings.id, { onDelete: "restrict" }),
    type: learningEventType("type").notNull(),
    /** The GitHub login that did it. */
    actor: text("actor").notNull(),
    /** The actor's repo permission at the time, as GitHub reported it. */
    actorPermission: text("actor_permission").notNull(),
    /** The comment it came from, when there was one. */
    githubCommentId: bigint("github_comment_id", { mode: "number" }),
    /** For `reinforced` and `not_followed`: the finding it's about. */
    findingId: uuid("finding_id").references(() => findings.id, { onDelete: "set null" }),
    /** Increases with every event: their order, also for events written together. */
    seq: bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    createdAt: createdAt(),
  },
  (t) => [index("learning_events_learning_idx").on(t.tenantId, t.learningId, t.seq)],
);

export const providerUsage = pgTable(
  "provider_usage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    runId: uuid("run_id")
      .notNull()
      .references(() => reviewRuns.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    role: text("role").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }),
    limitHit: boolean("limit_hit").notNull().default(false),
    fellBackTo: text("fell_back_to"),
    details: jsonb("details"),
    /**
     * The PR author whose own credential the attempt ran on, by GitHub user ID (NIC-1230).
     * Null when a shared provider's credential was used. `provider_id` is the provider's id
     * either way: a person's row names its personal provider, and only rows recorded before
     * personal providers have `person` (`PERSON_USAGE_PROVIDER`). A person's attempt that fell
     * back has `limit_hit` and `fell_back_to` set, with the reason in `details.personFallback`.
     */
    personId: bigint("person_id", { mode: "number" }),
    /**
     * Normalized review units consumed by this attempt (`NIC-1555`), computed by
     * `@lgtmoose/core` and summed across `provider_usage` without double-counting multi-batch or
     * fallback attempts. Zero for failed, fallback, or non-executed rows.
     */
    reviewUnits: numeric("review_units", { precision: 12, scale: 4, mode: "number" })
      .notNull()
      .default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("provider_usage_provider_idx").on(t.tenantId, t.providerId, t.createdAt),
    index("provider_usage_person_idx").on(t.tenantId, t.personId, t.createdAt),
  ],
);

/**
 * Credentials sitting out after a rate limit, a used-up plan or a rejected credential, until
 * `until`. Reviews store only PR authors' own here, under `person:<github user id>`
 * (`personCooldownKey`, NIC-1230), or that and the provider's id. Nothing stores a row for a
 * shared provider, so every batch tries a limited one again.
 */
export const providerCooldowns = pgTable(
  "provider_cooldowns",
  {
    tenantId: tenantId(),
    providerId: text("provider_id").notNull(),
    until: timestamp("until", { withTimezone: true }).notNull(),
    /** rate_limit, plan_limit or auth. */
    reason: text("reason").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.providerId] })],
);

export const feedback = pgTable(
  "feedback",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => findings.id, { onDelete: "cascade" }),
    reaction: reaction("reaction").notNull(),
    actor: text("actor").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("feedback_finding_actor_reaction_key").on(
      t.tenantId,
      t.findingId,
      t.actor,
      t.reaction,
    ),
  ],
);

/**
 * What the dispatcher last acted on for each PR, so it can order deliveries that GitHub sends
 * out of order. `repo` is lowercased owner/name. A job older than `last_event_at` is stale, and
 * a close wins over a reopen with the same time.
 */
export const pullRequestDispatches = pgTable(
  "pull_request_dispatches",
  {
    tenantId: tenantId(),
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    /** The newest event time (the PR's `updated_at`) the dispatcher has acted on. */
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull(),
    /**
     * The PR's head as of that event, when the event had one (NIC-1204): a command that reaches
     * the dispatcher after it runs on this head.
     */
    lastEventHead: text("last_event_head"),
    /**
     * The delivery IDs of the newest commands the dispatcher handled for the PR (NIC-1204), at
     * most 50: a redelivered command that reaches it after a newer event stays stale. The 50 are
     * the dedupe horizon: queue redeliveries and redrives come within the queue's retention, far
     * fewer commands than that on one PR.
     */
    commandDeliveries: text("command_deliveries").array(),
    /**
     * The closing event's time, set while the newest event closed the PR. The reconciler clears it
     * too, for a PR GitHub lists as open.
     */
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /**
     * Set while automatic reviews are paused (`@lgtmoose pause`), with who paused them. A review
     * a person asks for still runs.
     */
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    pausedBy: text("paused_by"),
    /**
     * Automatic reviews that started after this don't count toward `review.auto_pause_after`.
     * Set by `resume` and by a review someone asked for. Unset counts every automatic review.
     */
    reviewCountResetAt: timestamp("review_count_reset_at", { withTimezone: true }),
    /**
     * Head of a review someone asked for whose run hasn't started yet (it was waiting for CI).
     * Cleared when that run starts, or when the pull request moves to another commit.
     */
    reviewRequestHead: text("review_request_head"),
    /**
     * The run that fulfills a review someone asked for. It is not an automatic review. Other runs
     * that started after the count was reset still count.
     */
    excludedAutomaticRunId: text("excluded_automatic_run_id"),
    /**
     * Set while the PR's review waits for its CI (`review.wait_for_checks`, NIC-1078): the head
     * that waits, and since when. A check finishing on that head asks for a run again; one on any
     * other head, or on a PR that isn't waiting, does nothing. Cleared when the review starts.
     */
    checksWaitSha: text("checks_wait_sha"),
    checksWaitSince: timestamp("checks_wait_since", { withTimezone: true }),
    /**
     * What the waiting check run last said (`pending`, or the failed checks), so a run whose
     * checks say the same posts nothing: our own check run finishing is a check event too.
     */
    checksWaitState: text("checks_wait_state"),
    /**
     * The review someone asked for that waits for CI (NIC-1204), if the waiting run was one: a
     * command's kind and asker, or a label's name and who added it. A push that supersedes the
     * wait carries it to its own run.
     */
    checksWaitRequest: jsonb("checks_wait_request"),
    /**
     * When the PR's one-time hint that commands here use the App's real handle, not `@lgtmoose`
     * (NIC-1119), was claimed, by which comment or review, and whether it was then posted. An
     * unposted claim can be claimed again by the same claimant's retry once it's over two
     * minutes old, or by anyone once it's over 15 minutes old (the Lambda died in between). A
     * posted one never is.
     */
    handleHintAt: timestamp("handle_hint_at", { withTimezone: true }),
    handleHintPosted: boolean("handle_hint_posted").notNull().default(false),
    /** Which comment (`<id>`) or review (`review-<id>`) holds the claim: its retry may post it. */
    handleHintClaimant: text("handle_hint_claimant"),
    /**
     * The newest 50 comments the App claimed to answer (NIC-1829), as `<kind>:<id>`: a command's
     * reply, or the answer on a thread with no finding linked. Claimed before the reply is posted,
     * so a retried job or a second job for the same comment posts none. A comment whose commands
     * ran with nothing to say is claimed too, and a claimed comment's commands don't run again
     * (NIC-1869). The 50 are the dedupe horizon, as `commandDeliveries`' are.
     */
    repliedComments: text("replied_comments").array(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.repo, t.number] })],
);

/**
 * Review executions the dispatcher started, until it stops them. A PR's unstopped rows are the
 * executions a newer job may need to stop, so the dispatcher never lists the state machine's
 * executions. `repo` is lowercased owner/name.
 */
export const dispatchedExecutions = pgTable(
  "dispatched_executions",
  {
    executionArn: text("execution_arn").primaryKey(),
    tenantId: tenantId(),
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    headSha: text("head_sha").notNull(),
    /** The event time of the job that started it. */
    eventAt: timestamp("event_at", { withTimezone: true }).notNull(),
    /**
     * The review someone asked for that its job is (NIC-1204), its own or one it carries: a
     * command's kind and asker, or a label's name and who added it. A push that stops it while
     * it runs carries it to its own run.
     */
    request: jsonb("request"),
    /**
     * What jobs that were duplicates of it while it ran asked for (NIC-1204), merged: its run
     * doesn't do them, but a push that stops it carries them on.
     */
    mergedRequest: jsonb("merged_request"),
    /** Normalized review units reserved from `tenant_pool_allowances` for this execution (`NIC-1565`). */
    poolReservedUnits: numeric("pool_reserved_units", { precision: 12, scale: 4 }),
    /** Opt-in overage review units reserved from `tenant_pool_allowances` for this execution (`NIC-1571`). */
    poolOverageUnits: numeric("pool_overage_units", { precision: 12, scale: 4 }),
    /** Billing period (`YYYY-MM`) from which `poolReservedUnits` was debited (`NIC-1565`). */
    poolBillingPeriod: text("pool_billing_period"),
    /** Idempotency timestamp ensuring this execution's pool reservation is settled/released once (`NIC-1565`). */
    poolSettledAt: timestamp("pool_settled_at", { withTimezone: true }),
    /** When the dispatcher stopped it, or found it had already ended. */
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("dispatched_executions_active_idx")
      .on(t.tenantId, t.repo, t.number)
      .where(sql`${t.stoppedAt} is null`),
    // The queue pass asks whether a commit ever had an execution, stopped ones too (NIC-2097).
    index("dispatched_executions_head_idx").on(t.tenantId, t.repo, t.headSha),
  ],
);

// docker compose (NIC-843): what the AWS deployment keeps in SQS, S3 and Step Functions, kept in
// Postgres instead on a single host. Unused on AWS.

/** Bytes, as `bytea`. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

/**
 * The job queues (`jobs`, `conversation` and `dead`): SQS FIFO's guarantees on Postgres. A
 * group's messages are delivered one at a time, in order: a message is handed out only when no
 * older message of its group is still waiting or in flight. A repeat of a `dedupe_id` in the
 * same queue is dropped while the first is kept, which is until a day after it's done.
 */
export const jobQueue = pgTable(
  "job_queue",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    tenantId: tenantId(),
    queue: text("queue").notNull(),
    groupId: text("group_id").notNull(),
    dedupeId: text("dedupe_id").notNull(),
    body: text("body").notNull(),
    /** Until when the message is in flight with a consumer; null when it's waiting. */
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    receiveCount: integer("receive_count").notNull().default(0),
    /** Set once it's handled or dead-lettered: kept a while, for deduplication. */
    doneAt: timestamp("done_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("job_queue_dedupe_key").on(t.tenantId, t.queue, t.dedupeId),
    index("job_queue_waiting_idx")
      .on(t.tenantId, t.queue, t.groupId, t.id)
      .where(sql`${t.doneAt} is null`),
  ],
);

/**
 * The artifact store: S3's objects, with the conditional writes the post step's claims and the
 * credential leases rely on. Every write gives the object a new random `etag`.
 */
export const artifacts = pgTable(
  "artifacts",
  {
    tenantId: tenantId(),
    key: text("key").notNull(),
    body: bytea("body").notNull(),
    etag: text("etag").notNull(),
    contentType: text("content_type").notNull().default("text/plain"),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);

/**
 * Review workflow executions the local runner runs, by name, as Step Functions keeps them.
 * `arn` is `local:execution:<name>`.
 */
export const localExecutions = pgTable(
  "local_executions",
  {
    arn: text("arn").primaryKey(),
    tenantId: tenantId(),
    name: text("name").notNull(),
    input: jsonb("input").notNull(),
    /** RUNNING, SUCCEEDED, FAILED or ABORTED, as Step Functions names them. */
    status: text("status").notNull(),
    /** Why it was stopped or failed. */
    cause: text("cause"),
    /** The runner process that runs it, while it runs. */
    owner: text("owner"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("local_executions_name_key").on(t.tenantId, t.name),
    index("local_executions_running_idx")
      .on(t.tenantId, t.createdAt)
      .where(sql`${t.status} = 'RUNNING'`),
  ],
);

/**
 * docker compose runners (NIC-1056): one row per runner process, its heartbeat in `last_seen`.
 * A runner whose heartbeat is stale has stopped: its executions and sandboxes are another
 * runner's to clean up, and a live runner's never are. Host-level infrastructure table with no
 * `tenant_id`.
 */
export const localRunners = pgTable("local_runners", {
  /** The runner process's ID, as `local_executions.owner` and its sandboxes' label hold it. */
  id: text("id").primaryKey(),
  /** The host (container) it runs on, for people reading the table. */
  host: text("host").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * docker compose schedules (NIC-1056): when each of the runners' scheduled jobs last ran, so
 * that with several runners each job runs about once per interval, not once per runner. Host-level
 * infrastructure table with no `tenant_id`.
 */
export const localSchedules = pgTable("local_schedules", {
  name: text("name").primaryKey(),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }).notNull(),
});

/**
 * Dashboard sign-ins (NIC-840). The browser holds only a random token in an HttpOnly cookie; the
 * row is found by the token's SHA-256, so reading the table never yields a usable cookie. No
 * GitHub token is stored: what the signed-in person may see is read from GitHub once, at sign-in,
 * and kept here until the session ends.
 */
export const dashboardSessions = pgTable(
  "dashboard_sessions",
  {
    /** Hex SHA-256 of the cookie's token. */
    tokenHash: text("token_hash").primaryKey(),
    tenantId: tenantId(),
    login: text("login").notNull(),
    /**
     * The person's numeric GitHub user ID, read at sign-in (NIC-1231): their own Claude token is
     * stored under it, and only under it. Null for a session from before it was kept, which
     * can't change a token until its person signs in again.
     */
    userId: bigint("user_id", { mode: "number" }),
    /** The allowed orgs (or user accounts) the person belongs to, lowercased. */
    orgs: jsonb("orgs").$type<string[]>().notNull(),
    /** Lowercased owner/name of every repository the person can see through the App. */
    repos: jsonb("repos").$type<string[]>().notNull(),
    /**
     * Of `repos`, those where GitHub said at sign-in that the person has write access or more:
     * what approving or retiring a repo's learning needs (NIC-840).
     */
    writeRepos: jsonb("write_repos").$type<string[]>().notNull().default([]),
    /** Of `orgs`, those the person owns (org role `admin`; a user account's own login). */
    ownerOrgs: jsonb("owner_orgs").$type<string[]>().notNull().default([]),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("dashboard_sessions_expires_idx").on(t.tenantId, t.expiresAt)],
);

/** What `spend_ledger.settle_facts` holds: only batch indices, a position and a cap. */
export interface SettleFacts {
  version: 1;
  /** Where the run's batches recorded their first shared attempt. */
  firstShared: number;
  /** The review batches, whose share the average is taken from. */
  review: number[];
  /** The batches kept to the pull request author's own credentials. */
  authorOnly: number[];
  /** The batches reserved and then never dispatched. */
  leftOut: number[];
  /** The repository's own monthly cap, in USD, for the alerts. */
  repoMonthlyUsd?: number;
}

/**
 * Model spend per review run (NIC-1079), for the spend caps. Prepare reserves a run's estimated
 * cost here before any batch is dispatched; post settles it with what the batches reported, and
 * the reconciler settles a run post never reached. Every row counts, settled or not. Months and
 * days are UTC, taken when the run was prepared.
 */
export const spendLedger = pgTable(
  "spend_ledger",
  {
    /**
     * The review run, a bootstrap from review history (NIC-1080), which has no review run, or a
     * verify run (`kind` `verify_compute`): so no foreign key. A row outlives its run, so a month's spend stays counted after the
     * retention sweep removes old runs.
     */
    runId: uuid("run_id").primaryKey(),
    tenantId: tenantId(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    /** The PR; 0 for a bootstrap, which no PR's caps cover. */
    prNumber: integer("pr_number").notNull(),
    /** YYYY-MM. */
    month: text("month").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    /** The estimate while reserved, then the settled cost. */
    costUsd: numeric("cost_usd", { precision: 12, scale: 4 }).notNull(),
    /** Batches dispatched. */
    batches: integer("batches").notNull(),
    /**
     * The settled cost of the run's review batches that finished and reported usage, and how many
     * did (NIC-1672, NIC-2593): the average a review batch is estimated at is taken from these alone.
     * `cost_usd` stays the run's total, which the caps count. Null on a row settled without them
     * (before NIC-1672, by the reconciler with nothing that says which they were, or by a
     * bootstrap), which isn't in the average.
     */
    reviewCostUsd: numeric("review_cost_usd", { precision: 12, scale: 4 }),
    reviewBatches: integer("review_batches"),
    /**
     * The part of the settled `cost_usd` that ran on the tenant's own provider key or AWS role
     * (NIC-2447), which the deployment's monthly cap leaves out. Null: the deployment paid for all
     * of it, as for a reservation and a row settled before this.
     */
    ownKeyCostUsd: numeric("own_key_cost_usd", { precision: 12, scale: 4 }),
    /** Which batches, and their tiers: to settle the run from their outputs if post never does. */
    dispatched: jsonb("dispatched")
      .$type<{ index: number; tier: string }[]>()
      .notNull()
      .default([]),
    /**
     * What the reconciler needs to settle the run as post would (NIC-2472, `SettleFacts`): it may
     * not read the run's manifest. Prepare writes it last, once it knows which batches run. It
     * reads as null on a bootstrap, a run prepared before this, and one whose last prepare planned
     * other batches than `dispatched`: every batch in it counts then, unless its attempts show the
     * author paid. A new row has the JSON string "preparing" until a prepare step of its run
     * finishes (NIC-2486): nothing has started, so a retry may replace the row and the reconciler
     * drops it. One that finished without facts writes a JSON null. SQL null is a row from before
     * NIC-2486: a retry may replace it, but its batches may have started.
     */
    settleFacts: jsonb("settle_facts").$type<SettleFacts>(),
    settled: boolean("settled").notNull().default(false),
    /**
     * What the row pays for (NIC-1381): `model`, a run's model time, which the model caps count;
     * or `verify_compute`, a verify run's runner task, which only the verify cap counts. Its run
     * is a verify run then, its batches 0. Plain text, so a new kind needs no migration.
     */
    kind: text("kind").notNull().default("model"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("spend_ledger_month_idx").on(t.tenantId, t.month),
    index("spend_ledger_repo_month_idx").on(t.tenantId, t.repo, t.month),
    index("spend_ledger_pr_day_idx").on(t.tenantId, t.repo, t.prNumber, t.day),
    // The reconciler's look for reservations post never settled.
    index("spend_ledger_unsettled_idx").on(t.tenantId, t.settled, t.createdAt),
  ],
);

export const learningBootstrapStatus = pgEnum("learning_bootstrap_status", [
  "requested",
  "running",
  "done",
  "failed",
]);

/**
 * Learning from a repository's review history (NIC-1080): one row per bootstrap someone asked for
 * (on the dashboard, or with `lgtmoose learnings bootstrap`). The reconciler starts a workflow
 * execution for a requested one; its prepare step reads the merged PRs' review comments, the
 * sandbox distils them, and its post step stores the candidates as pending learnings. One
 * requested or running bootstrap per repository at a time.
 */
export const learningBootstraps = pgTable(
  "learning_bootstraps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    /** Who asked: a dashboard login, or `operator` for the CLI. */
    requestedBy: text("requested_by").notNull(),
    status: learningBootstrapStatus("status").notNull().default("requested"),
    /** The most merged PRs read. */
    maxPrs: integer("max_prs").notNull(),
    /** The most estimated model cost, in USD. */
    maxCostUsd: numeric("max_cost_usd", { precision: 10, scale: 4 }).notNull(),
    /** Only PRs numbered below this are read: a resumed bootstrap picks up where one stopped. */
    beforePr: integer("before_pr"),
    /** The oldest PR whose comments were read; what a resume starts below. */
    oldestPrRead: integer("oldest_pr_read"),
    prsRead: integer("prs_read").notNull().default(0),
    commentsRead: integer("comments_read").notNull().default(0),
    /** Learnings stored as pending. */
    proposed: integer("proposed").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }).notNull().default("0"),
    /** The cost cap stopped it before `maxPrs`. */
    capped: boolean("capped").notNull().default(false),
    executionArn: text("execution_arn"),
    error: text("error"),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("learning_bootstraps_repo_idx").on(t.tenantId, t.repo, t.createdAt),
    uniqueIndex("learning_bootstraps_active_key")
      .on(t.tenantId, t.repo)
      .where(sql`${t.status} in ('requested', 'running')`),
  ],
);

/**
 * Where a bootstrap's learning came from (NIC-1080): a review comment it rests on, or the file a
 * hint was read from (CODEOWNERS, a lint config), with no model involved.
 */
export type BootstrapSource =
  | {
      pr: number;
      commentId: number;
      /** The comment on GitHub. */
      url: string;
      path?: string;
    }
  | { file: string };

/** A learning a bootstrap proposed, and the comments it rests on (NIC-1080). */
export const learningBootstrapItems = pgTable(
  "learning_bootstrap_items",
  {
    learningId: uuid("learning_id")
      .primaryKey()
      .references(() => learnings.id, { onDelete: "restrict" }),
    tenantId: tenantId(),
    bootstrapId: uuid("bootstrap_id")
      .notNull()
      .references(() => learningBootstraps.id, { onDelete: "cascade" }),
    sources: jsonb("sources").$type<BootstrapSource[]>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("learning_bootstrap_items_bootstrap_idx").on(t.tenantId, t.bootstrapId)],
);

/**
 * The learnings sync (NIC-838): one row per commit LGTMoose pushed to a repository's sync branch,
 * with the IDs of the repository's own learnings that file listed. When the PR merges, the
 * learnings listed here and missing from the merged file are retired. A learning made after the
 * commit isn't in the row, so it's never retired for being missing. `settled_at` is set once
 * the PR is merged or closed, or a newer commit replaces this one.
 */
export const learningSyncs = pgTable(
  "learning_syncs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    /** The commit LGTMoose pushed. */
    commitSha: text("commit_sha").notNull(),
    /** The file's SHA-256, so an unchanged file isn't pushed again. */
    contentSha256: text("content_sha256").notNull(),
    /** The repository's own learnings in the file: the only ones a merge can retire. */
    learningIds: jsonb("learning_ids").$type<string[]>().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("learning_syncs_repo_idx").on(t.tenantId, t.repo, t.createdAt)],
);

/**
 * When the learnings sync (NIC-838) last checked each repository, and whether the repository had
 * the sync on then. A daily run checks a repository with it on about once a month, one with it
 * off again the next day, so turning it on takes effect soon, and the least recently checked go
 * first, so a run whose time runs out leaves the rest to the next.
 */
export const learningSyncChecks = pgTable(
  "learning_sync_checks",
  {
    tenantId: tenantId(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
    syncEnabled: boolean("sync_enabled").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.repo] })],
);

/**
 * A verify run's state (NIC-1247): queued when accepted, running once the runner starts, then
 * passed, failed or blocked from its result. It's blocked instead when no runner is deployed or the
 * run can't start.
 */
export const verifyRunStatus = pgEnum("verify_run_status", [
  "queued",
  "running",
  "passed",
  "failed",
  "blocked",
]);

/**
 * Verify runs (NIC-1319): each accepted `@lgtmoose verify`, with what the run is given from the
 * `verify:` block on the PR's base branch. Never the environment's values: only its name. Not
 * the verifier role's or `verify_plan`'s: those run nothing.
 */
export const verifyRuns = pgTable(
  "verify_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    /** The head commit the run is for. */
    headSha: text("head_sha").notNull(),
    /** The PR's base branch, which the `verify:` block lists. */
    baseRef: text("base_ref").notNull(),
    /** The base branch's commit the `verify:` block was read at. */
    configSha: text("config_sha").notNull(),
    /** Who asked, a login with write access; the pull request's author for an automatic run. */
    requestedBy: text("requested_by").notNull(),
    /**
     * What asked, so a redelivered comment records one run: the comment's ID, or `review-<id>`
     * for a submitted review. `auto-<head SHA>` for an automatic run, which nobody asked for.
     */
    requestKey: text("request_key").notNull(),
    /** The named environment, never its values. */
    environment: text("environment").notNull(),
    /**
     * The app in `verify.apps` the run is for (NIC-1873), so runs of different apps for one
     * request are separate rows. "" for a single-app `verify:` block.
     */
    app: text("app").notNull().default(""),
    /** What the run is given (`VerifyRunSetup` from @lgtmoose/config). */
    setup: jsonb("setup").notNull(),
    /** `verify.blocking` at the base: whether a failure would block the merge. */
    blocking: boolean("blocking").notNull(),
    status: verifyRunStatus("status").notNull(),
    /**
     * Why a blocked run is blocked, such as "runner not deployed". On a passed or failed run, the
     * workflow's error when a workflow step also failed.
     */
    reason: text("reason"),
    /**
     * A random value prepare puts in the runner's input (NIC-1398): finish takes only a result
     * that carries it. Null until prepare.
     */
    nonce: text("nonce"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("verify_runs_request_idx").on(t.tenantId, t.repo, t.prNumber, t.requestKey, t.app),
    index("verify_runs_pull_idx").on(t.tenantId, t.repo, t.prNumber, t.createdAt),
  ],
);

/**
 * Runtime settings (NIC-1408): an owner's overrides of deploy config values, one row per key.
 * The deploy file stays the default; the effective config is the file with these on top
 * (`applyRuntimeSettings` in @lgtmoose/config). No row: the file's value. Written only through
 * the dashboard API, which checks the merged config before storing.
 */
export const settings = pgTable(
  "settings",
  {
    tenantId: tenantId(),
    /**
     * A dotted path into the deploy config, a runtime setting's; or `onboarding.*`, the onboarding
     * wizard's own state, which the settings API never shows (`INTERNAL_SETTING_PREFIX`).
     */
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    /** The GitHub login that set it. */
    updatedBy: text("updated_by").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);

/**
 * Every change to a runtime setting (NIC-1408), written in the same transaction as the change.
 * Append-only: nothing updates or deletes a row.
 */
export const settingEvents = pgTable(
  "setting_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** The setting's dotted key. */
    key: text("key").notNull(),
    /** The override before the change; null when there was none (the file's value applied). */
    oldValue: jsonb("old_value"),
    /** The override after the change; null for an unset (the file's value applies again). */
    newValue: jsonb("new_value"),
    /** The GitHub login that changed it. */
    changedBy: text("changed_by").notNull(),
    /** How they were signed in: the dashboard's session, or the CLI's GitHub token. */
    source: text("source", { enum: ["session", "token"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("setting_events_key_idx").on(t.tenantId, t.key, t.createdAt)],
);

/**
 * Every change to a verify environment (NIC-1875) made from the dashboard: who set or removed
 * which environment, and its variables' names, never a value. Secrets Manager isn't
 * transactional, so a row is written after the store's call succeeded, and none when it failed.
 * The CLI's changes (`lgtmoose verify env`) aren't recorded here. Append-only: nothing updates or
 * deletes a row.
 */
export const verifyEnvironmentEvents = pgTable(
  "verify_environment_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** The GitHub login that changed it. */
    login: text("login").notNull(),
    /** How they were signed in: the dashboard's session (no token can change one yet). */
    source: text("source", { enum: ["session", "token"] }).notNull(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    environment: text("environment").notNull(),
    /**
     * `set` and `remove` change a whole environment; the others one setting or secret variable
     * (NIC-1910). A text column: the values are checked here, not by Postgres.
     */
    action: text("action", {
      enum: ["set", "remove", "set-setting", "remove-setting", "set-secret", "remove-secret"],
    }).notNull(),
    /**
     * The variables' names: those set, or, for a removal, those its keys tag held, which keeps only
     * as many whole names as fit in 256 characters, so it can be fewer than it had.
     */
    names: text("names").array().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("verify_environment_events_repo_idx").on(t.tenantId, t.repo, t.environment, t.createdAt),
  ],
);

/**
 * Repositories accessible to each tenant via GitHub App `installation` and
 * `installation_repositories` lifecycle webhooks (NIC-1548).
 */
export const tenantRepositories = pgTable(
  "tenant_repositories",
  {
    tenantId: tenantId(),
    /** owner/name, lower case. */
    repo: text("repo").notNull(),
    githubRepoId: bigint("github_repo_id", { mode: "number" }),
    private: boolean("private").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.repo] }),
    index("tenant_repositories_github_repo_idx").on(t.tenantId, t.githubRepoId),
  ],
);

/**
 * Monthly active human contributors per tenant (`NIC-1553`, `NIC-1076`).
 * Deduplicated on `(tenant_id, billing_period, contributor_key)` where `billing_period` is
 * UTC `YYYY-MM` and `contributor_key` is `id:<github_user_id>` when known, else `login:<lower>`.
 */
export const activeContributors = pgTable(
  "active_contributors",
  {
    tenantId: tenantId(),
    /** UTC billing month (`YYYY-MM`). */
    billingPeriod: text("billing_period").notNull(),
    /** Stable deduplication key (`id:<userId>` when known, else `login:<lowercased_login>`). */
    contributorKey: text("contributor_key").notNull(),
    /** Latest observed lowercased GitHub login (minimal metadata; no tokens or code). */
    githubLogin: text("github_login").notNull(),
    /** Numeric GitHub user ID when available from GitHub. */
    githubUserId: bigint("github_user_id", { mode: "number" }),
    /** Latest lowercased `owner/repo` where an eligible PR review or push occurred. */
    lastRepo: text("last_repo").notNull(),
    /** Source of latest eligible contribution (`pr_opened`, `pr_push`, `pr_commit`). */
    sourceKind: text("source_kind").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.billingPeriod, t.contributorKey] }),
    index("active_contributors_tenant_period_idx").on(t.tenantId, t.billingPeriod),
    index("active_contributors_user_id_idx")
      .on(t.tenantId, t.billingPeriod, t.githubUserId)
      .where(sql`${t.githubUserId} is not null`),
  ],
);

/**
 * Asynchronous tenant data and Business/Enterprise audit-log exports (`NIC-1558`).
 * Artifacts are stored encrypted under `tenants/<tenantId>/exports/<exportId>.json` in S3;
 * this table stores only job status, row counts, key metadata, and error text (never secrets or payloads).
 */
export const tenantExports = pgTable(
  "tenant_exports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    kind: text("kind", { enum: ["tenant_data", "audit_log"] }).notNull(),
    status: text("status", { enum: ["pending", "processing", "completed", "failed"] })
      .notNull()
      .default("pending"),
    requestedBy: text("requested_by").notNull(),
    s3Key: text("s3_key"),
    rowCounts: jsonb("row_counts").$type<Record<string, number>>(),
    error: text("error"),
    createdAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [index("tenant_exports_tenant_created_idx").on(t.tenantId, t.createdAt)],
);

export interface DeletionReceiptTargetSummary {
  readonly scope: string;
  readonly deletedCount: number;
  readonly remainingCount: 0;
  readonly verified: true;
  readonly completedAt: string;
}

export interface DeletionCompletionReceipt {
  readonly receiptVersion: 1;
  readonly receiptId: string;
  readonly tenantId: string;
  readonly requestedAt: string;
  readonly confirmedAt: string;
  readonly purgedAt: string;
  readonly targets: {
    readonly rows: DeletionReceiptTargetSummary;
    readonly artifacts: DeletionReceiptTargetSummary;
    readonly secrets: DeletionReceiptTargetSummary;
    readonly kms: DeletionReceiptTargetSummary;
    readonly learnings: DeletionReceiptTargetSummary;
  };
  readonly piiFree: true;
  readonly sha256Digest: string;
}

/**
 * DSAR tenant deletion lifecycle and verifiable PII-free completion receipt (`NIC-1559`).
 */
export const tenantDeletions = pgTable(
  "tenant_deletions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    status: text("status", {
      enum: ["pending_confirmation", "confirmed", "purged", "failed", "cancelled"],
    })
      .notNull()
      .default("pending_confirmation"),
    requestedBy: text("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    confirmationDelayDays: integer("confirmation_delay_days").notNull().default(7),
    confirmationWindowEndsAt: timestamp("confirmation_window_ends_at", {
      withTimezone: true,
    }).notNull(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    lastError: text("last_error"),
    receipt: jsonb("receipt").$type<DeletionCompletionReceipt | null>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tenant_deletions_due_idx").on(t.status, t.confirmationWindowEndsAt),
    uniqueIndex("tenant_deletions_active_key")
      .on(t.tenantId)
      .where(sql`${t.status} <> 'cancelled'`),
  ],
);

/**
 * Per-tenant encrypted BYO model credentials and cross-account Bedrock AssumeRole metadata (`NIC-1554`).
 * Plaintext API keys are never persisted here — Secrets Manager holds the KMS-encrypted payload
 * under `lgtmoose/tenant/<tenantId>/byo/<id>`.
 */
export const tenantByoCredentials = pgTable(
  "tenant_byo_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    kind: text("kind", {
      enum: ["anthropic_api_key", "openai_api_key", "bedrock_assume_role"],
    }).notNull(),
    secretName: text("secret_name").notNull(),
    fingerprint: text("fingerprint").notNull(),
    roleArn: text("role_arn"),
    externalId: text("external_id"),
    region: text("region"),
    fallbackToPool: boolean("fallback_to_pool").notNull().default(false),
    status: text("status", { enum: ["active", "error", "disabled"] })
      .notNull()
      .default("active"),
    lastError: text("last_error"),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("tenant_byo_credentials_tenant_kind_key").on(t.tenantId, t.kind),
    index("tenant_byo_credentials_tenant_status_idx").on(t.tenantId, t.status),
  ],
);

/**
 * Per-tenant monthly review-unit allowance, working-day burst bucket, and concurrency/fairness
 * limits for the Cloud pooled priority queue (`NIC-1565`).
 */
export const tenantPoolAllowances = pgTable(
  "tenant_pool_allowances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** UTC calendar billing month (`YYYY-MM`). */
    billingPeriod: text("billing_period").notNull(),
    monthlyUnitsLimit: numeric("monthly_units_limit", { precision: 12, scale: 4 }).notNull(),
    monthlyUnitsUsed: numeric("monthly_units_used", { precision: 12, scale: 4 })
      .notNull()
      .default("0"),
    monthlyUnitsReserved: numeric("monthly_units_reserved", { precision: 12, scale: 4 })
      .notNull()
      .default("0"),
    burstBucketCapacity: numeric("burst_bucket_capacity", { precision: 12, scale: 4 }).notNull(),
    burstBucketAvailable: numeric("burst_bucket_available", { precision: 12, scale: 4 }).notNull(),
    /** UTC date (`YYYY-MM-DD`) of the most recent working-day burst bucket refill. */
    burstDay: date("burst_day", { mode: "string" }).notNull(),
    maxConcurrentRuns: integer("max_concurrent_runs").notNull().default(4),
    perRepoDailyLimit: numeric("per_repo_daily_limit", { precision: 12, scale: 4 }),
    perPersonDailyLimit: numeric("per_person_daily_limit", { precision: 12, scale: 4 }),
    /** Opt-in pay-as-you-go overage toggle (`NIC-1571`, strictly false by default). */
    overageEnabled: boolean("overage_enabled").notNull().default(false),
    /** Hard monthly overage review-unit cap derived from admin `overageCapUsd` (`NIC-1571`). */
    overageUnitsCap: numeric("overage_units_cap", { precision: 12, scale: 4 }),
    overageUnitsUsed: numeric("overage_units_used", { precision: 12, scale: 4 })
      .notNull()
      .default("0"),
    overageUnitsReserved: numeric("overage_units_reserved", { precision: 12, scale: 4 })
      .notNull()
      .default("0"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("tenant_pool_allowances_tenant_period_key").on(t.tenantId, t.billingPeriod)],
);

/**
 * Daily per-repository and per-person fair-share review-unit usage counters (`NIC-1565`).
 */
export const tenantPoolSubUsage = pgTable(
  "tenant_pool_sub_usage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    usageDay: date("usage_day", { mode: "string" }).notNull(),
    scopeKind: text("scope_kind", { enum: ["repo", "person"] }).notNull(),
    scopeKey: text("scope_key").notNull(),
    unitsUsed: numeric("units_used", { precision: 12, scale: 4 }).notNull().default("0"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("tenant_pool_sub_usage_key").on(t.tenantId, t.usageDay, t.scopeKind, t.scopeKey),
  ],
);

/**
 * 4-lane FIFO priority queue for Cloud review jobs deferred by allowance, burst bucket, or
 * concurrency caps (`NIC-1565`):
 * - Lane 1: human `@lgtmoose` commands
 * - Lane 2: first PR reviews
 * - Lane 3: re-reviews / incremental pushes
 * - Lane 4: bot PRs
 */
export const priorityReviewQueue = pgTable(
  "priority_review_queue",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    lane: integer("lane").notNull(),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    status: text("status", { enum: ["queued", "dispatched", "canceled"] })
      .notNull()
      .default("queued"),
    installationId: integer("installation_id").notNull(),
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    actor: text("actor").notNull(),
    botActor: boolean("bot_actor").notNull().default(false),
    deliveryId: text("delivery_id").notNull(),
    estimatedUnits: numeric("estimated_units", { precision: 12, scale: 4 })
      .notNull()
      .default("1.0000"),
    jobPayload: jsonb("job_payload").$type<Record<string, unknown>>().notNull(),
    checkRunId: bigint("check_run_id", { mode: "number" }),
    checkRunTitle: text("check_run_title"),
    estimatedStartAt: timestamp("estimated_start_at", { withTimezone: true }),
    lastEtaUpdatedAt: timestamp("last_eta_updated_at", { withTimezone: true }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    canceledReason: text("canceled_reason"),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("priority_review_queue_drain_idx").on(t.tenantId, t.status, t.lane, t.seq),
    index("priority_review_queue_pr_idx").on(t.tenantId, t.repo, t.prNumber, t.status),
    uniqueIndex("priority_review_queue_active_dedupe_key")
      .on(t.tenantId, t.repo, t.prNumber, t.headSha, t.lane)
      .where(sql`${t.status} = 'queued'`),
  ],
);

/**
 * Per-tenant Linear ticket integration metadata (`NIC-1566`). Plaintext API keys are stored
 * KMS-sealed in AWS Secrets Manager under `lgtmoose/cloud/tenants/<tenantId>/tickets/linear`.
 */
export const tenantTicketCredentials = pgTable(
  "tenant_ticket_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    provider: text("provider", { enum: ["linear"] })
      .notNull()
      .default("linear"),
    secretArn: text("secret_arn").notNull(),
    keyLast4: text("key_last4").notNull(),
    teamKeys: jsonb("team_keys").$type<string[]>().notNull().default([]),
    status: text("status", { enum: ["active", "paused", "removed"] })
      .notNull()
      .default("active"),
    updatedBy: text("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("tenant_ticket_credentials_tenant_provider_key").on(t.tenantId, t.provider),
    index("tenant_ticket_credentials_tenant_status_idx").on(t.tenantId, t.status),
  ],
);

/**
 * Organization member directory and Cloud dashboard role assignments (`NIC-1566`). Synced at
 * GitHub OAuth sign-in after verifying active GitHub org membership; role edits cannot demote
 * the sole remaining organization owner.
 */
export const tenantMembers = pgTable(
  "tenant_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    githubUserId: bigint("github_user_id", { mode: "number" }).notNull(),
    login: text("login").notNull(),
    githubRole: text("github_role", { enum: ["owner", "member"] }).notNull(),
    dashboardRole: text("dashboard_role", { enum: ["owner", "member"] }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("tenant_members_tenant_user_key").on(t.tenantId, t.githubUserId),
    index("tenant_members_tenant_login_idx").on(t.tenantId, t.login),
  ],
);
