import {
  DEFAULT_TENANT_ID,
  PERSON_USAGE_PROVIDER,
  assertTenantId,
  countActiveContributors,
  dashboardSessions,
  findings,
  getTenantBudgetConfig,
  type TenantBudgetBounds,
  getTenantUsageHeadroomSnapshot,
  postgresSpend,
  providerCooldowns,
  providerUsage,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  tenantUsageRollups,
  withTenant,
  type Database,
  type TenantUsageHeadroomSnapshot,
} from "@lgtmoose/db";
import {
  MAX_DECLINE_REASON,
  readBlocker,
  runOutcomes,
  TURNED_AWAY_REASONS,
  type FindingBlocker,
  type RunDecision,
  type RunHold,
  type RunOutcome,
  type TurnedAwayReason,
} from "@lgtmoose/core";
import { redactSensitive } from "@lgtmoose/learnings";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import { PERSON_COOLDOWN_PREFIX } from "@lgtmoose/config";
import type { Db } from "./database.js";
import { unpostedShadow } from "./shadow-findings.js";
import { ownHolds } from "./skipped-unread.js";

/**
 * The dashboard's reads and its sessions (NIC-840). Every read takes the repositories the
 * signed-in person can see (lowercased owner/name) and returns nothing outside them.
 */

export interface DashboardSession {
  login: string;
  /**
   * The person's numeric GitHub user ID, from sign-in (NIC-1231). Undefined for a session from
   * before it was kept: such a session can't change a Claude token until its person signs in again.
   */
  userId?: number | undefined;
  orgs: string[];
  repos: string[];
  /** Of `repos`, those GitHub said at sign-in the person can write to. */
  writeRepos: string[];
  /** Of `orgs`, those the person owns. */
  ownerOrgs: string[];
  expiresAt: Date;
}

/** One provider's use by review runs in the person's repositories, over a window. */
export interface ProviderUse {
  providerId: string;
  /** Batches (attempts) recorded. */
  batches: number;
  /** Cache reads and writes included, as in the summary's usage line (NIC-1539). */
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Attempts that hit a rate or plan limit. */
  limitHits: number;
  /** Attempts that moved on to another provider. */
  fallbacks: number;
}

/** A provider's recorded cooldown. Nothing records one for a shared provider today (NIC-2617). */
export interface ProviderCooldown {
  providerId: string;
  until: string;
  reason: string;
}

export interface RepoSummary {
  repo: string;
  openFindings: number;
  blocking: number;
  /** When the newest review run of the repository's PRs started; undefined without one. */
  lastRunAt: string | undefined;
}

export interface OpenFinding {
  id: string;
  repo: string;
  number: number;
  severity: "blocking" | "should_fix" | "nit";
  ruleCategory: string;
  title: string;
  body: string;
  path: string | undefined;
  line: number | undefined;
  /** Who raised it: LGTMoose (a review, or a verify run), or another reviewer's login. */
  source: "self" | "bot" | "human" | "verify";
  sourceLogin: string | undefined;
  /**
   * `open`, or `outdated` (its cited line has changed): only one pull request's list has those
   * (NIC-1140).
   */
  status: "open" | "outdated";
  /** When someone said it's fixed from the CLI or the dashboard (NIC-1140), and who. */
  fixClaimedAt: string | undefined;
  fixClaimedBy: string | undefined;
  createdAt: string;
  /** Whether it can take a fix claim: on a line of a file, either side (`recheckable`). */
  recheckable: boolean;
  /**
   * Why it can't close yet, as the run that last considered it recorded (NIC-1202). Left out
   * when no run has, or someone has said it's fixed since: then it waits for the next run.
   */
  blocker?: FindingBlocker;
}

/**
 * A finding's stored reason it can't close yet (NIC-1202), unless a fix claim came after the run
 * that recorded it (one in the same millisecond may have, so it counts): no run has looked at
 * that claim yet.
 */
function currentBlocker(row: {
  blocker: string | null;
  blockerDetail: string | null;
  blockerAt: Date | null;
  fixClaimedAt: Date | null;
}): { blocker?: FindingBlocker } {
  const blocker = readBlocker(row.blocker, row.blockerDetail);
  if (blocker === undefined) return {};
  if (row.fixClaimedAt !== null && (row.blockerAt === null || row.fixClaimedAt >= row.blockerAt)) {
    return {};
  }
  return { blocker };
}

/**
 * On a line of a file, on either side of the diff, so a recheck can check it. An old-side one
 * (NIC-1201: a line the PR removed or changed) is checked against the code at head, and closes
 * only when the recheck names the changed file that holds its fix (`fixedByRecheck`).
 */
function recheckable(side: string | null, path: string | null, line: number | null): boolean {
  return (side === "RIGHT" || side === "LEFT") && path !== null && line !== null;
}

/** A finding someone means to answer (NIC-1140), with what the answer's rules read. */
export interface AnswerTarget {
  id: string;
  /** Lowercased owner/name. */
  repo: string;
  number: number;
  status: string;
  severity: "blocking" | "should_fix" | "nit";
  ruleCategory: string;
  source: "self" | "bot" | "human" | "verify";
  /** The pull request's author. */
  prAuthor: string;
  /**
   * Whether the recheck can take it, so a fix claim means something: on a line (`path` and
   * `line`) of the new side (RIGHT).
   */
  recheckable: boolean;
}

export interface RunSummary {
  id: string;
  repo: string;
  number: number;
  headSha: string;
  kind: string;
  status: string;
  /** Why a `turned_away` run never reviewed (NIC-1221); undefined for any other run. */
  turnedAway: TurnedAwayReason | undefined;
  costUsd: number | undefined;
  filesDone: number;
  filesTotal: number | undefined;
  /**
   * The deployment's providers that ran batches of it, as recorded in `provider_usage`: never a
   * PR author's own credential.
   */
  providers: string[];
  /**
   * The PR author's personal providers that ran batches of it on their own credential (NIC-1335):
   * apart from `providers`, since that spend isn't the deployment's. Only org owners and the
   * author may see these (`runForViewer`); anyone else gets none, and `authorCredential`.
   */
  personalProviders: string[];
  /**
   * Whether the reply says the PR author's own credential ran batches of it without
   * `personalProviders` naming it: a row recorded before personal providers were named
   * (`StoredRunSummary.legacyAuthorRow`), or personal providers not shown to this viewer.
   */
  authorCredential: boolean;
  startedAt: string | undefined;
  finishedAt: string | undefined;
  createdAt: string;
  /**
   * What it decided, and the open findings it counted (NIC-1145). Undefined for a run that
   * recorded no decision: covered, superseded, turned away, failed, or older than the column.
   */
  decision: RunOutcome | undefined;
  blocking: number | undefined;
  shouldFix: number | undefined;
  nits: number | undefined;
  /**
   * In shadow mode: nothing it decided was posted to GitHub. Undefined for a run that decided
   * nothing: its mode is the column's default, not one it recorded.
   */
  shadow: boolean | undefined;
}

/**
 * A run as the store reads it, before `runForViewer` turns it into the reply: with the user IDs
 * of the people whose own credentials ran its batches, which decide who may see its personal
 * providers and are never sent.
 */
export interface StoredRunSummary extends Omit<RunSummary, "authorCredential"> {
  /**
   * Whether a person's token ran batches of it on a row recorded before personal providers were
   * named (`provider_id` `person`), which names no personal provider.
   */
  legacyAuthorRow: boolean;
  authorIds: number[];
}

/** Adds `value` to the set `byRun` keeps for `runId`. */
function addToRun<T>(byRun: Map<string, Set<T>>, runId: string, value: T): void {
  const set = byRun.get(runId) ?? new Set<T>();
  set.add(value);
  byRun.set(runId, set);
}

/** A PR's latest decision, or that none was recorded, or that the newest isn't readable. */
export type LatestDecision = RunDecision | "none" | "unknown";

/** The findings reply's `decision` for one: null is "none recorded"; left out, "not known". */
export function decisionReply(latest: LatestDecision): { decision?: RunDecision | null } {
  if (latest === "unknown") return {};
  return { decision: latest === "none" ? null : latest };
}

/** A stored decision, if it's one we know: a bad value reads as none, never as an approval. */
const outcomeOf = (value: string | null): RunOutcome | undefined =>
  runOutcomes.find((outcome) => outcome === value);

/** A run's decision fields for a list, all of them only when its decision is one we know. */
function decidedFields(row: {
  decision: string | null;
  blocking: number | null;
  shouldFix: number | null;
  nits: number | null;
  shadow: boolean;
}): Pick<RunSummary, "decision" | "blocking" | "shouldFix" | "nits" | "shadow"> {
  const decision = outcomeOf(row.decision);
  if (decision === undefined) {
    return {
      decision: undefined,
      blocking: undefined,
      shouldFix: undefined,
      nits: undefined,
      shadow: undefined,
    };
  }
  return {
    decision,
    blocking: row.blocking ?? undefined,
    shouldFix: row.shouldFix ?? undefined,
    nits: row.nits ?? undefined,
    shadow: row.shadow,
  };
}

const HOLDS: readonly RunHold[] = [
  "incomplete",
  "prompt_injection",
  "approve_disabled",
  "draft",
  "full_review_required",
  "human_approval_required",
];

/**
 * Stored holds, when every one is a hold we know; undefined when none were kept (a run from
 * before they were) or one isn't known, so the wording claims no reason it can't read.
 */
const holdsOf = (value: string[] | null): RunHold[] | undefined => {
  if (value === null) return undefined;
  // `incomplete` says it already (NIC-2604), and an older CLI refuses a hold it doesn't know.
  const holds = ownHolds(value);
  const known = holds.flatMap((stored) => HOLDS.filter((hold) => hold === stored));
  return known.length === holds.length ? known : undefined;
};

/**
 * An answer the database refused as invalid (NIC-1140): `lgtmoose_claim_fix` or
 * `lgtmoose_decline_finding` raised (SQLSTATE P0001) on its own checks. The API answers 400.
 */
export class AnswerRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnswerRefusedError";
  }
}

/** The answer functions' own refusals become `AnswerRefusedError`; anything else is rethrown. */
async function answerCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const raised = error as { code?: unknown; message?: unknown; cause?: unknown };
    const cause = raised.cause as { code?: unknown; message?: unknown } | undefined;
    const code = raised.code ?? cause?.code;
    const message = cause?.message ?? raised.message;
    if (code === "P0001" && typeof message === "string") throw new AnswerRefusedError(message);
    // Anything else is rethrown without the query or its parameters (a decline's reason, the
    // login): a logged error never carries them.
    throw new Error(
      `answering a finding failed${typeof code === "string" ? ` (SQLSTATE ${code})` : ""}`,
    );
  }
}

export interface DashboardStore {
  createSession(tokenHash: string, session: DashboardSession): Promise<void>;
  /** The session for a token hash, while it hasn't expired. */
  session(tokenHash: string, now: Date): Promise<DashboardSession | undefined>;
  deleteSession(tokenHash: string): Promise<void>;
  /** Removes sessions that have ended. */
  deleteExpired(now: Date): Promise<number>;
  repoSummaries(repos: readonly string[]): Promise<RepoSummary[]>;
  /**
   * Open findings in `repos`, most severe first, at most `limit`. With a pull request `number`
   * (NIC-1140), only that PR's and only LGTMoose's own, its outdated ones too.
   */
  openFindings(repos: readonly string[], limit: number, number?: number): Promise<OpenFinding[]>;
  /** A finding by ID, for an answer (NIC-1140); undefined when there's none, or the list hides it. */
  answerTarget(id: string): Promise<AnswerTarget | undefined>;
  /**
   * Records that `login` says an open or outdated finding of ours is fixed (NIC-1140): it's
   * rechecked first on the next run, which alone closes it. False when it isn't open or
   * outdated, or the recheck can't take it (not on a line of the new side).
   */
  claimFix(id: string, login: string): Promise<boolean>;
  /**
   * Declines an open or outdated finding of ours for `login`, with their reason (NIC-1140), as an
   * accepted decline on its thread would: closed, with a `declined` event that outcome learning
   * reads later. False when it isn't open or outdated. `authorAllowed`: the caller checked live
   * that the PR's author may decline a blocking finding (`decline.blocking_by`, NIC-1203); never
   * a protected or `prompt_injection` one, which the database refuses whatever it says.
   */
  declineFinding(
    id: string,
    login: string,
    reason: string,
    authorAllowed?: boolean,
  ): Promise<boolean>;
  /**
   * The newest review runs in `repos`, at most `limit`. With a pull request `number` (NIC-1145),
   * only that PR's.
   */
  recentRuns(repos: readonly string[], limit: number, number?: number): Promise<StoredRunSummary[]>;
  /**
   * A pull request's latest decision (NIC-1145): the newest succeeded run of it that recorded
   * one, newest by the event it reviewed, as the PR's own record goes. `none` when no run has
   * decided; `unknown` when the newest recorded a value this version can't read.
   */
  latestDecision(repo: string, number: number): Promise<LatestDecision>;
  /**
   * What's known of the pull requests `pulls` (NIC-2717), and whether `userId` opened each; one
   * never recorded is left out.
   */
  pullRequestStates(
    pulls: readonly { repo: string; number: number }[],
    userId: number | undefined,
  ): Promise<PullRequestState[]>;
  /** Provider use by runs in `repos` since `since`, by provider. */
  providerUse(repos: readonly string[], since: Date): Promise<ProviderUse[]>;
  /** Providers cooling down at `now`. */
  cooldowns(now: Date): Promise<ProviderCooldown[]>;
  /**
   * This month's estimated spend (the spend ledger, NIC-1079): the deployment's, and each of
   * `repos` that spent anything, most first.
   */
  spendThisMonth(
    repos: readonly string[],
    now: Date,
  ): Promise<{ monthUsd: number; repos: { repo: string; usd: number }[] }>;
  /**
   * Tenant-scoped UTC daily & monthly usage alongside configured plan/override budget limits
   * (`NIC-1552`).
   */
  tenantUsageBudget?(
    now: Date,
    deployBudgets?: TenantBudgetBounds,
  ): Promise<TenantUsageBudgetStatus>;
  /** Distinct human active contributor count for `(tenantId, YYYY-MM)` (`NIC-1553`). */
  activeContributorCount?(now: Date): Promise<{ billingPeriod: string; count: number }>;
  /** Cloud pooled allowance, working-day burst bucket, concurrency, and live queue headroom (`NIC-1566`, `NIC-1067`). */
  usageHeadroom?(now: Date): Promise<TenantUsageHeadroomSnapshot>;
}

export interface TenantBudgetWindowStatus {
  costUsd: number;
  capUsd?: number;
  perRepoCapUsd?: number;
  overageCapUsd?: number;
  reviewUnits: number;
  capReviewUnits?: number;
  resetsAt: string;
  reached: boolean;
}

export interface TenantUsageBudgetStatus {
  plan: string;
  day: string;
  month: string;
  daily: TenantBudgetWindowStatus;
  monthly: TenantBudgetWindowStatus;
}

/**
 * LGTMoose's own findings, which a person answers from the dashboard or the CLI: a review's, and a
 * verify run's (NIC-1323). Other reviewers' are answered on GitHub.
 */
const OURS = ["self", "verify"] as const;

/** Whether a finding with this source is one of LGTMoose's own (`OURS`). */
export function isOurs(source: string): boolean {
  return (OURS as readonly string[]).includes(source);
}

const SEVERITY_ORDER = sql`case ${findings.severity} when 'blocking' then 0 when 'should_fix' then 1 else 2 end`;

const iso = (value: Date | null): string | undefined => value?.toISOString();

/**
 * A `provider_usage` row's input tokens with its cache reads and writes, as `summaryUsage` counts
 * them (NIC-1539). `inputTokens` leaves them out: `usageOf` takes them off Codex's own figure.
 */
const INPUT_WITH_CACHE = sql`coalesce(${providerUsage.inputTokens}, 0) + coalesce((${providerUsage.details}->>'cacheReadTokens')::bigint, 0) + coalesce((${providerUsage.details}->>'cacheWriteTokens')::bigint, 0)`;

/**
 * A `provider_usage` row for the attempt that produced its batch's output: `reviewed` for the
 * workflow's rows (NIC-1230), `ok` (or no outcome) for a fallback chain's (`providerUsageRows`).
 * An attempt that fell back or failed ran nothing of its own.
 */
const PRODUCED_OUTPUT = sql`coalesce(${providerUsage.details}->>'outcome', 'ok') in ('reviewed', 'ok')`;

/** A pull request as the dashboard sends it beside its findings or runs (NIC-2717). */
export interface PullRequestState {
  /** owner/name, lowercased */
  repo: string;
  number: number;
  /** Merged or closed, as far as LGTMoose knows. Left out when it isn't known to be. */
  closed?: true;
  /** The viewer opened it. Left out when they didn't, or either's GitHub user ID isn't known. */
  yours?: true;
}

/**
 * `live`: the deployment is out of shadow mode. Then findings raised in shadow mode that were never
 * posted and nobody answered (`unpostedShadow`) don't count as open: nobody can see them, and a
 * PR that never gets a live run (merged during the shadow period, say) never retires them. They
 * stay in the database, so the shadow period's figures can still be read.
 */
export function drizzleDashboardStore(
  db: Db,
  options: { live?: boolean; tenantId?: string } = {},
): DashboardStore {
  const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  // Live, an unposted shadow finding isn't listed, open or outdated.
  const visible = options.live === true ? sql`not ${unpostedShadow()}` : sql`true`;
  const open = sql`${findings.status} = 'open' and ${visible}`;
  const inRepos = (repos: readonly string[]) =>
    inArray(sql`lower(${pullRequests.repo})`, [...repos]);
  return {
    async createSession(tokenHash, session) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .insert(dashboardSessions)
          .values({ tenantId, tokenHash, ...session, userId: session.userId ?? null });
      });
    },
    async session(tokenHash, now) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select()
          .from(dashboardSessions)
          .where(
            and(
              eq(dashboardSessions.tenantId, tenantId),
              eq(dashboardSessions.tokenHash, tokenHash),
              gt(dashboardSessions.expiresAt, now),
            ),
          )
          .limit(1);
        return row === undefined
          ? undefined
          : {
              login: row.login,
              ...(row.userId === null ? {} : { userId: row.userId }),
              orgs: row.orgs,
              repos: row.repos,
              writeRepos: row.writeRepos,
              ownerOrgs: row.ownerOrgs,
              expiresAt: row.expiresAt,
            };
      });
    },
    async deleteSession(tokenHash) {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .delete(dashboardSessions)
          .where(
            and(
              eq(dashboardSessions.tenantId, tenantId),
              eq(dashboardSessions.tokenHash, tokenHash),
            ),
          );
      });
    },
    async deleteExpired(now) {
      return withTenant(db, tenantId, async (tx) => {
        const removed = await tx
          .delete(dashboardSessions)
          .where(
            and(eq(dashboardSessions.tenantId, tenantId), lt(dashboardSessions.expiresAt, now)),
          )
          .returning({ tokenHash: dashboardSessions.tokenHash });
        return removed.length;
      });
    },
    async repoSummaries(repos) {
      if (repos.length === 0) return [];
      const repo = sql<string>`lower(${pullRequests.repo})`;
      return withTenant(db, tenantId, async (tx) => {
        const counts = await tx
          .select({
            repo,
            openFindings: sql<number>`count(${findings.id}) filter (where ${open})`,
            blocking: sql<number>`count(${findings.id}) filter (where ${open} and ${findings.severity} = 'blocking')`,
          })
          .from(pullRequests)
          .leftJoin(
            findings,
            and(eq(findings.pullRequestId, pullRequests.id), eq(findings.tenantId, tenantId)),
          )
          .where(and(eq(pullRequests.tenantId, tenantId), inRepos(repos)))
          .groupBy(repo);
        const lastRuns = await tx
          .select({ repo, lastRunAt: sql<string | null>`max(${reviewRuns.createdAt})` })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              inRepos(repos),
            ),
          )
          .groupBy(repo);
        const last = new Map(lastRuns.map((row) => [row.repo, row.lastRunAt]));
        return counts
          .map((row) => {
            const at = last.get(row.repo);
            return {
              repo: row.repo,
              openFindings: Number(row.openFindings),
              blocking: Number(row.blocking),
              lastRunAt: at === null || at === undefined ? undefined : new Date(at).toISOString(),
            };
          })
          .sort((a, b) => a.repo.localeCompare(b.repo));
      });
    },
    async openFindings(repos, limit, number) {
      if (repos.length === 0) return [];
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            id: findings.id,
            repo: sql<string>`lower(${pullRequests.repo})`,
            number: pullRequests.number,
            severity: findings.severity,
            ruleCategory: findings.ruleCategory,
            title: findings.title,
            body: findings.body,
            path: findings.path,
            line: findings.line,
            source: findings.source,
            sourceLogin: findings.sourceLogin,
            status: findings.status,
            fixClaimedAt: findings.fixClaimedAt,
            fixClaimedBy: findings.fixClaimedBy,
            createdAt: findings.createdAt,
            side: findings.side,
            blocker: findings.blocker,
            blockerDetail: findings.blockerDetail,
            blockerAt: findings.blockerAt,
          })
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              number === undefined
                ? open
                : and(inArray(findings.status, ["open", "outdated"]), visible),
              inRepos(repos),
              // One PR's list is for answering: only ours (a review's or a verify run's), filtered
              // before the limit, so other reviewers' findings can't push ours out.
              ...(number === undefined
                ? []
                : [eq(pullRequests.number, number), inArray(findings.source, [...OURS])]),
            ),
          )
          .orderBy(SEVERITY_ORDER, desc(findings.createdAt))
          .limit(limit);
        return rows.map(({ side, blocker, blockerDetail, blockerAt, ...row }) => ({
          ...row,
          // The rule `answerTarget` holds a fix claim to.
          recheckable: recheckable(side, row.path, row.line),
          status: row.status === "outdated" ? ("outdated" as const) : ("open" as const),
          path: row.path ?? undefined,
          line: row.line ?? undefined,
          sourceLogin: row.sourceLogin ?? undefined,
          fixClaimedAt: iso(row.fixClaimedAt),
          fixClaimedBy: row.fixClaimedBy ?? undefined,
          createdAt: row.createdAt.toISOString(),
          ...currentBlocker({ blocker, blockerDetail, blockerAt, fixClaimedAt: row.fixClaimedAt }),
        }));
      });
    },
    async answerTarget(id) {
      return withTenant(db, tenantId, async (tx) => {
        const [row] = await tx
          .select({
            id: findings.id,
            repo: sql<string>`lower(${pullRequests.repo})`,
            number: pullRequests.number,
            status: findings.status,
            severity: findings.severity,
            ruleCategory: findings.ruleCategory,
            source: findings.source,
            prAuthor: pullRequests.author,
            side: findings.side,
            path: findings.path,
            line: findings.line,
          })
          .from(findings)
          .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
          // Live, one the list hides (an unposted shadow finding) isn't there to answer either.
          .where(
            and(
              eq(findings.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              eq(findings.id, id),
              visible,
            ),
          )
          .limit(1);
        if (row === undefined) return undefined;
        const { side, path, line, ...target } = row;
        return { ...target, recheckable: recheckable(side, path, line) };
      });
    },
    async claimFix(id, login) {
      // Through `lgtmoose_claim_fix` (migration 0026): the dashboard's login may call it, not
      // write findings or events itself. Null when the finding can't take a claim.
      const result = (await withTenant(db, tenantId, (tx) =>
        answerCall(() => tx.execute(sql`select lgtmoose_claim_fix(${id}::uuid, ${login}) as at`)),
      )) as unknown as { rows: { at: unknown }[] };
      return result.rows[0]?.at !== null && result.rows[0]?.at !== undefined;
    },
    async declineFinding(id, login, reason, authorAllowed = false) {
      // Through `lgtmoose_decline_finding` (migrations 0026, 0028), which also writes the `declined`
      // event with the reason and `learn_pending`, for the reconciler's outcome learning. The
      // reason is kept as a reply's body is, with secrets redacted, then capped to what the
      // function takes: redaction can make it longer.
      const stored = redactSensitive(reason).text.slice(0, MAX_DECLINE_REASON).trim();
      const result = (await withTenant(db, tenantId, (tx) =>
        answerCall(() =>
          tx.execute(
            sql`select lgtmoose_decline_finding(${id}::uuid, ${login}, ${stored}, ${authorAllowed}::boolean) as done`,
          ),
        ),
      )) as unknown as { rows: { done: unknown }[] };
      return result.rows[0]?.done === true;
    },
    async recentRuns(repos, limit, number) {
      if (repos.length === 0) return [];
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            id: reviewRuns.id,
            repo: sql<string>`lower(${pullRequests.repo})`,
            number: pullRequests.number,
            headSha: reviewRuns.headSha,
            kind: reviewRuns.kind,
            status: reviewRuns.status,
            turnedAway: reviewRuns.turnedAway,
            costUsd: reviewRuns.costUsd,
            filesDone: reviewRuns.filesDone,
            filesTotal: reviewRuns.filesTotal,
            startedAt: reviewRuns.startedAt,
            finishedAt: reviewRuns.finishedAt,
            createdAt: reviewRuns.createdAt,
            decision: reviewRuns.decision,
            blocking: reviewRuns.decisionBlocking,
            shouldFix: reviewRuns.decisionShouldFix,
            nits: reviewRuns.decisionNits,
            shadow: reviewRuns.shadow,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              inRepos(repos),
              number === undefined ? undefined : eq(pullRequests.number, number),
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(limit);
        // Who ran each run's batches: the deployment's providers, the PR author's personal ones,
        // and whether a person's token from before those were named did (NIC-1335). Whose
        // credential it was too: who may see the personal ones is for the caller (`runForViewer`).
        const shared = new Map<string, Set<string>>();
        const personal = new Map<string, Set<string>>();
        const legacy = new Set<string>();
        const authors = new Map<string, Set<number>>();
        if (rows.length > 0) {
          const usage = await tx
            .selectDistinct({
              runId: providerUsage.runId,
              providerId: providerUsage.providerId,
              personId: providerUsage.personId,
            })
            .from(providerUsage)
            .where(
              and(
                eq(providerUsage.tenantId, tenantId),
                inArray(
                  providerUsage.runId,
                  rows.map((row) => row.id),
                ),
                // Those that ran the batch, not ones it fell back from or failed on.
                PRODUCED_OUTPUT,
              ),
            );
          for (const row of usage) {
            if (row.personId === null) {
              addToRun(shared, row.runId, row.providerId);
              continue;
            }
            addToRun(authors, row.runId, row.personId);
            // A person's token recorded before personal providers names none (`person`, which no
            // personal provider may be called): it's the author's credential, never a provider.
            if (row.providerId === PERSON_USAGE_PROVIDER) legacy.add(row.runId);
            else addToRun(personal, row.runId, row.providerId);
          }
        }
        return rows.map((row) => ({
          id: row.id,
          repo: row.repo,
          number: row.number,
          headSha: row.headSha,
          kind: row.kind,
          status: row.status,
          // Only a reason we know: anything else reads as none, as a decision we can't read does.
          turnedAway: TURNED_AWAY_REASONS.find((reason) => reason === row.turnedAway),
          costUsd: row.costUsd === null ? undefined : Number(row.costUsd),
          filesDone: row.filesDone,
          filesTotal: row.filesTotal ?? undefined,
          providers: [...(shared.get(row.id) ?? [])].sort(),
          personalProviders: [...(personal.get(row.id) ?? [])].sort(),
          legacyAuthorRow: legacy.has(row.id),
          authorIds: [...(authors.get(row.id) ?? [])].sort((a, b) => a - b),
          startedAt: iso(row.startedAt),
          finishedAt: iso(row.finishedAt),
          createdAt: row.createdAt.toISOString(),
          // A decision we don't know (none, or a stored value we can't read) takes its counts and
          // mode with it: they'd describe a decision nobody can show.
          ...decidedFields(row),
        }));
      });
    },
    async latestDecision(repo, number) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            runId: reviewRuns.id,
            headSha: reviewRuns.headSha,
            decision: reviewRuns.decision,
            blocking: reviewRuns.decisionBlocking,
            shouldFix: reviewRuns.decisionShouldFix,
            nits: reviewRuns.decisionNits,
            holds: reviewRuns.decisionHolds,
            shadow: reviewRuns.shadow,
            finishedAt: reviewRuns.finishedAt,
          })
          .from(reviewRuns)
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              inRepos([repo]),
              eq(pullRequests.number, number),
              eq(reviewRuns.status, "succeeded"),
              or(
                // A run that decided. A skipped one (its head moved) decided nothing about the PR,
                // and never stands for it.
                and(isNotNull(reviewRuns.decision), ne(reviewRuns.decision, "skipped")),
                // A run from before decisions were kept (every newer run records one, `skipped`
                // included) that wrote the PR's state: the PR's newest, and its decision isn't
                // known, rather than an older run's standing in.
                and(
                  isNull(reviewRuns.decision),
                  or(
                    eq(reviewRuns.wrotePr, true),
                    isNotNull(reviewRuns.reviewEvent),
                    isNotNull(reviewRuns.statusLabel),
                  ),
                ),
              ),
            ),
          )
          // Newest by the event it reviewed, as the PR's own record goes (`newerRunPosted`): an
          // older run that finished later doesn't stand for the PR.
          .orderBy(
            desc(sql`coalesce(${reviewRuns.eventAt}, ${reviewRuns.createdAt})`),
            desc(reviewRuns.createdAt),
            desc(reviewRuns.id),
          )
          .limit(1);
        // Only the newest run that recorded a decision: if that's one we can't read, the PR's
        // decision isn't known, and an older run's would be stale.
        const [row] = rows;
        if (row === undefined) return "none";
        const decision = outcomeOf(row.decision);
        if (decision === undefined) return "unknown";
        return {
          runId: row.runId,
          headSha: row.headSha,
          decision,
          // Undefined for a run from before the counts were kept (its decision was backfilled).
          ...(row.blocking === null ? {} : { blocking: row.blocking }),
          ...(row.shouldFix === null ? {} : { shouldFix: row.shouldFix }),
          ...(row.nits === null ? {} : { nits: row.nits }),
          ...(holdsOf(row.holds) === undefined ? {} : { holds: holdsOf(row.holds) }),
          shadow: row.shadow,
          ...(row.finishedAt === null ? {} : { finishedAt: row.finishedAt.toISOString() }),
        };
      });
    },
    async pullRequestStates(pulls, userId) {
      const wanted = new Map(
        pulls.map(({ repo, number }) => {
          const name = repo.toLowerCase();
          return [`${name}#${number}`, { repo: name, number }];
        }),
      );
      if (wanted.size === 0) return [];
      const listed = JSON.stringify([...wanted.values()]);
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            repo: sql<string>`listed.repo`,
            number: sql<number>`listed.number`,
            // Rows whose repository differs only by case are one pull request.
            closed: sql<boolean>`bool_or(${pullRequestDispatches.closedAt} is not null)`,
            yours:
              userId === undefined
                ? sql<boolean>`false`
                : sql<boolean>`coalesce(bool_or(${pullRequests.authorId} = ${userId}), false)`,
          })
          .from(pullRequests)
          .innerJoin(
            sql`json_to_recordset(${listed}::json) as listed(repo text, number int)`,
            and(
              sql`lower(${pullRequests.repo}) = listed.repo`,
              sql`${pullRequests.number} = listed.number`,
            ),
          )
          .leftJoin(
            pullRequestDispatches,
            and(
              eq(pullRequestDispatches.tenantId, tenantId),
              sql`${pullRequestDispatches.repo} = listed.repo`,
              sql`${pullRequestDispatches.number} = listed.number`,
            ),
          )
          .where(eq(pullRequests.tenantId, tenantId))
          .groupBy(sql`listed.repo`, sql`listed.number`);
        return rows.map(({ repo, number, closed, yours }) => ({
          repo,
          number,
          ...(closed ? { closed: true as const } : {}),
          ...(yours ? { yours: true as const } : {}),
        }));
      });
    },
    async providerUse(repos, since) {
      if (repos.length === 0) return [];
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            providerId: providerUsage.providerId,
            // A batch counts once, under the attempt that produced its output.
            batches: sql<number>`count(*) filter (where ${PRODUCED_OUTPUT})`,
            inputTokens: sql<number>`coalesce(sum(${INPUT_WITH_CACHE}), 0)`,
            outputTokens: sql<number>`coalesce(sum(${providerUsage.outputTokens}), 0)`,
            costUsd: sql<string>`coalesce(sum(${providerUsage.costUsd}), 0)`,
            limitHits: sql<number>`count(*) filter (where ${providerUsage.limitHit})`,
            fallbacks: sql<number>`count(*) filter (where ${providerUsage.fellBackTo} is not null)`,
          })
          .from(providerUsage)
          .innerJoin(reviewRuns, eq(providerUsage.runId, reviewRuns.id))
          .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
          // A PR author's own token (NIC-1230) isn't a provider: it's on the contributors page.
          .where(
            and(
              eq(providerUsage.tenantId, tenantId),
              eq(reviewRuns.tenantId, tenantId),
              eq(pullRequests.tenantId, tenantId),
              inRepos(repos),
              gt(providerUsage.createdAt, since),
              isNull(providerUsage.personId),
            ),
          )
          .groupBy(providerUsage.providerId)
          .orderBy(providerUsage.providerId);
        return rows.map((row) => ({
          providerId: row.providerId,
          batches: Number(row.batches),
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          costUsd: Number(row.costUsd),
          limitHits: Number(row.limitHits),
          fallbacks: Number(row.fallbacks),
        }));
      });
    },
    async spendThisMonth(repos, now) {
      const totals = await postgresSpend(
        db as unknown as Parameters<typeof postgresSpend>[0],
        tenantId,
      ).monthTotals(repos, now);
      const byLower = new Map(repos.map((repo) => [repo.toLowerCase(), repo]));
      return {
        monthUsd: totals.monthUsd,
        repos: [...totals.repos]
          .map(([repo, usd]) => ({ repo: byLower.get(repo) ?? repo, usd }))
          .sort((a, b) => b.usd - a.usd || a.repo.localeCompare(b.repo)),
      };
    },
    async tenantUsageBudget(now, deployBudgets) {
      const pgDb = db as unknown as Database;
      const [ledger, rollups, budget] = await Promise.all([
        postgresSpend(pgDb, tenantId).dayTotals(now),
        tenantUsageRollups(pgDb, now, tenantId),
        getTenantBudgetConfig(db, tenantId, deployBudgets),
      ]);
      const dayReset = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
      ).toISOString();
      const monthReset = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
      ).toISOString();
      const dayCostUsd = Math.max(ledger.dayUsd, rollups.day.costUsd);
      const monthCostUsd = Math.max(ledger.monthUsd, rollups.month.costUsd);
      const dailyReached =
        (budget.dailyUsd !== undefined && dayCostUsd >= budget.dailyUsd) ||
        (budget.dailyReviewUnits !== undefined &&
          rollups.day.reviewUnits >= budget.dailyReviewUnits);
      const monthlyReached =
        (budget.monthlyUsd !== undefined && monthCostUsd >= budget.monthlyUsd) ||
        (budget.monthlyReviewUnits !== undefined &&
          rollups.month.reviewUnits >= budget.monthlyReviewUnits);
      return {
        plan: budget.plan,
        day: ledger.day,
        month: ledger.month,
        daily: {
          costUsd: dayCostUsd,
          ...(budget.dailyUsd === undefined ? {} : { capUsd: budget.dailyUsd }),
          reviewUnits: rollups.day.reviewUnits,
          ...(budget.dailyReviewUnits === undefined
            ? {}
            : { capReviewUnits: budget.dailyReviewUnits }),
          resetsAt: dayReset,
          reached: dailyReached,
        },
        monthly: {
          costUsd: monthCostUsd,
          ...(budget.monthlyUsd === undefined ? {} : { capUsd: budget.monthlyUsd }),
          ...(budget.perRepoMonthlyUsd === undefined
            ? {}
            : { perRepoCapUsd: budget.perRepoMonthlyUsd }),
          ...(budget.overageCapUsd === undefined ? {} : { overageCapUsd: budget.overageCapUsd }),
          reviewUnits: rollups.month.reviewUnits,
          ...(budget.monthlyReviewUnits === undefined
            ? {}
            : { capReviewUnits: budget.monthlyReviewUnits }),
          resetsAt: monthReset,
          reached: monthlyReached,
        },
      };
    },
    async activeContributorCount(now) {
      return countActiveContributors(db, { at: now, tenantId });
    },
    async usageHeadroom(now) {
      return getTenantUsageHeadroomSnapshot(db as unknown as Database, tenantId, now);
    },
    async cooldowns(now) {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select()
          .from(providerCooldowns)
          // People's tokens' cooldowns (`person:<id>`, NIC-1230) aren't providers'.
          .where(
            and(
              eq(providerCooldowns.tenantId, tenantId),
              gt(providerCooldowns.until, now),
              notLike(providerCooldowns.providerId, `${PERSON_COOLDOWN_PREFIX}%`),
            ),
          )
          .orderBy(providerCooldowns.providerId);
        return rows.map((row) => ({
          providerId: row.providerId,
          until: row.until.toISOString(),
          reason: row.reason,
        }));
      });
    },
  };
}
