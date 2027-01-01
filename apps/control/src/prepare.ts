import { join } from "node:path";
import {
  ABUSE_GUARD_NAMESPACE,
  ABUSE_GUARD_SCOPE,
  PERSON_EVENT_BUDGET,
  accessPolicy,
  checkRepoSizeLimits,
  parseRepoConfigYaml,
  personChainCooldownKey,
  personChainEvents,
  personWaitEvents,
  personalBatchPlan,
  personalChainForRole,
  personalChainOf,
  personalProviders,
  resolveRepoSizeLimits,
  tierPrices,
  verifyRunsProp,
  type ChainConfig,
  type RepoConfig,
  type RepoSizeViolation,
  type Tier,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import {
  FINDING_LIMITS,
  SKIP_LABEL,
  eligibleActiveContributors,
  findingSchema,
  type EligibleActiveContributor,
  type FindingBlocker,
  type TurnedAwayReason,
} from "@lgtmoose/core";
import type { Repo } from "@lgtmoose/git";
import {
  baseConfig,
  categoriesOf,
  batchInputSchema,
  invalidBaseConfigSummary,
  prepareReview,
  REPO_CONFIG_PATH,
  requiredChecksBranch,
  runKeys,
  WALKTHROUGH_TIMEOUT_MS,
  walkthroughPrompt,
  wantsWalkthrough,
  type BatchInput,
  type PreparedReview,
  type PrFile,
  type ProviderTuning,
  type PullRequest,
  type ResumedWork,
  type ReviewedBlob,
} from "@lgtmoose/pipeline";
import {
  EXPLAINER_TIER,
  RECHECK_TIER,
  REPLY_JUDGE_TIER,
  NAMED_CHECKS_TIER,
  TICKET_CHECKER_TIER,
  VERIFY_PLANNER_TIER,
  WALKTHROUGH_TIER,
  buildReplyJudgePrompt,
} from "@lgtmoose/roles";
import {
  CREDENTIALS_NOTICE_MARKER,
  accessDecision,
  credentialsCheckRun,
  credentialsNotice,
  credentialsNoticeKey,
  legacyOnly,
  skipsBotOrFork,
} from "./access-gate.js";
import { EXPLAIN_TIMEOUT_MS, explainJobs, takeExplains, type ExplainJob } from "./explain.js";
import {
  RECHECK_TIMEOUT_MS,
  recheckJob,
  recheckNotRun,
  type RecheckJob,
  type RecheckMode,
} from "./recheck.js";
import {
  asksFor,
  carriedOf,
  jobTarget,
  underName,
  waitsOnReviewedHead,
  withoutConversation,
  type Carried,
  type WorkflowJob,
} from "./job.js";
import {
  TICKET_TIMEOUT_MS,
  prepareTickets,
  ticketGapCount,
  ticketsFromKept,
  ticketsOfRun,
  type TicketsManifest,
} from "./tickets.js";
import {
  CHECK_SPEND_CAP_NOTE,
  NAMED_CHECKS_TIMEOUT_MS,
  overridesChanged,
  prepareNamedChecks,
  type ChecksManifest,
} from "./named-checks.js";
import {
  VERIFY_PLAN_TIMEOUT_MS,
  prepareVerifyPlan,
  verifyPlanNotMade,
  type VerifyPlanJob,
} from "./verify-plan.js";
import { reviewGate, settingsForTarget, waitingCheckRun, type GateDecision } from "./trigger.js";
import {
  checksGate,
  checksState,
  checksToWaitFor,
  timedOutNotice,
  waitState,
  waitingForChecksRun,
} from "./checks-gate.js";
import { z } from "zod";
import { readOutcome } from "./outcomes.js";
import { firstSharedFor } from "./env.js";
import type { ControlDeps, FindingRecord, RunRecord } from "./ports.js";
import { sameDiff } from "./base-change.js";
import { earlierFullReview, gateReviewDone, onlyForApproval } from "./full-before-approval.js";
import { filesForApproval, readSinceFull, type ReadSinceFull } from "./read-since-full.js";
import {
  restDiffers,
  sameRules,
  unfinishedReview,
  type RestOf,
  type StartOver,
} from "./rest-of-review.js";
import { skippedUnread } from "./unread-files.js";
import { endCheckRun, noteSameDiff, startCheckRun } from "./check-run-lifecycle.js";
import { inline } from "@lgtmoose/summary";
import { JUDGE_REPLY_MARKER, type PendingReply } from "./replies.js";
import {
  RUN_ALL,
  TENANT_BUDGET_COMMENT_MARKER,
  capReason,
  capsFor,
  checkTenantReviewUnitsCap,
  isTenantBudgetCap,
  liftsPrCaps,
  otherTenantsUsd,
  planSpend,
  quietlyCapped,
  reserveSpend,
  settleFactsOf,
  tenantBudgetCommentBody,
  tenantBudgetNoticeKey,
  type CapKind,
  type PlannedBatch,
  type ReachedCap,
  type TenantBudgetCaps,
} from "./spend.js";

/** A batch input's model, and the providers' tuning when there is any (`PrepareSettings`). */
export function batchModel(
  settings: Pick<PrepareSettings, "model" | "providers">,
): Pick<BatchInput, "model" | "providers"> {
  const providers = settings.providers ?? {};
  return {
    model: settings.model,
    ...(Object.keys(providers).length === 0 ? {} : { providers }),
  };
}

/** How the batches are run, from the control task's environment. */
export interface PrepareSettings {
  /** The reviewer's model; empty for the harness's default. */
  model: string;
  /**
   * Each provider's tuning with the runtime settings on top (`batchProviders`, NIC-1469), put in
   * every batch input. Left out: none, and each sandbox task uses its task definition's.
   */
  providers?: Record<string, ProviderTuning>;
  batchTimeoutMs: number;
  /** The most replies the reply judge reads in this run. Left out: none. */
  maxReplyJudgements?: number;
  /** The most `explain`s the explainer answers in this run. Left out: none. */
  maxExplanations?: number;
  /**
   * The config's personal providers, access and roles (`LGTMOOSE_PERSONAL_PROVIDERS`, NIC-1230):
   * with any personal provider, the output names an eligible author and the providers their
   * batches try (`personalCredentialFor`). Left out: none.
   */
  chain?: ChainConfig;
  /**
   * The deployment's verify-run policy (NIC-1356): the planner writes scenarios only for a
   * repository it lists. Left out: verify runs are off, and it writes none.
   */
  verifyRuns?: VerifyRunsPolicy;
}

/**
 * A batch's PR author and their personal chain (NIC-1230): their GitHub user ID, the personal
 * providers the batch tries in order, and whether it waits for a slot when every one is limited
 * rather than move on to the shared providers. Which of them the author stored a credential for
 * is the broker's to find out; one they didn't is skipped.
 */
export interface PersonBatch {
  userId: number;
  providers: string[];
  waitWhenLimited: boolean;
  /**
   * `whenLimited: "wait"`: a limit waits on the provider that hit it, the first the author
   * stored, rather than trying the next. Left out otherwise.
   */
  stayWhenLimited?: true;
  /**
   * `whenLimited: "shared"`: a limit or refusal on any personal credential goes to the shared
   * providers, never the next personal one. Left out otherwise.
   */
  moveOnWhenLimited?: true;
  /**
   * For an author with several accounts for one of `providers` (NIC-2618): how many accounts they
   * stored for these past one each. In a round, a batch may try again that often on the provider
   * whose account just hit a limit or refusal, on another account. Left out otherwise, and when
   * the accounts couldn't be counted.
   */
  extraTries?: number;
  /**
   * Past the run's wait cap (`capPersonalBatches`): the batch tries the author's credentials once
   * and doesn't wait for a slot. With `waitWhenLimited` it then ends waiting on the author, never
   * on the shared providers. Left out otherwise.
   */
  onePass?: true;
  /**
   * Past the run's cap on personal chains (`capPersonalBatches`), for a batch with
   * `waitWhenLimited`: the execution's history has no room for even one pass, so the batch ends
   * waiting on the author without trying a credential, never on the shared providers. Left out
   * otherwise.
   */
  exhausted?: true;
}

/**
 * The author's personal chain, as it is: nothing is left out for a cooldown
 * (`personChainCooldownKey` in `provider_cooldowns`, which post sets). Every `whenLimited` has
 * the broker answer for one still cooling down: `next-personal` and `wait` wait for it (a
 * cooldown may end within the wait loop), and `shared` sends the batch to the shared providers
 * on the first one's `limited` answer, as within a run. A cooldown is logged; a store that can't
 * be read doesn't hold a run up.
 */
export async function notCoolingDown(
  deps: Pick<ControlDeps, "runs" | "log">,
  runId: string,
  person: PersonBatch | undefined,
): Promise<PersonBatch | undefined> {
  const cooldowns = deps.runs.personCooldowns;
  if (person === undefined || cooldowns === undefined) return person;
  try {
    const keys = person.providers.map((id) => personChainCooldownKey(person.userId, id));
    const cooled = await cooldowns.cooledUntil(keys, new Date());
    if (cooled.size > 0) {
      deps.log("personal credentials cooling down: the broker answers for them", {
        runId,
        personalUserId: person.userId,
        until: [...cooled.values()].map((at) => at.toISOString()),
      });
    }
  } catch {
    // Only a log line.
  }
  return person;
}

/** The most credentials of its author's a batch tries in one round: what its events are sized by. */
function triesPerRound(person: PersonBatch): number {
  return person.providers.length + (person.extraTries ?? 0);
}

/** Accounts past one each, by personal provider id: only the providers with any. */
export type FurtherAccounts = Record<string, number>;

/**
 * How many accounts past one the author stored for each of `providerIds`. When they can't be
 * counted, none: the plan stays as for one account, and a batch goes on to the next provider at a
 * limit, the run's later batches starting on the account that isn't resting.
 */
export async function furtherAccounts(
  deps: Pick<ControlDeps, "authorCredentials" | "log">,
  runId: string,
  userId: number,
  providerIds: readonly string[],
): Promise<FurtherAccounts> {
  const { authorCredentials } = deps;
  if (authorCredentials?.accounts === undefined) return {};
  try {
    const counts = await Promise.all(
      providerIds.map(
        async (id) => [id, ((await authorCredentials.accounts?.(userId, id)) ?? 1) - 1] as const,
      ),
    );
    return Object.fromEntries(counts.filter(([, further]) => further > 0));
  } catch (error) {
    deps.log("personal accounts not counted: going on as if there were one each", {
      runId,
      personalUserId: userId,
      error: error instanceof Error ? error.name || error.message : String(error),
    });
    return {};
  }
}

/** `person` with the `extraTries` its providers' accounts give it. */
export function withExtraTries(person: PersonBatch, further: FurtherAccounts): PersonBatch {
  const rest: PersonBatch = { ...person };
  delete rest.extraTries;
  const extraTries = person.providers.reduce((sum, id) => sum + (further[id] ?? 0), 0);
  return extraTries === 0 ? rest : { ...rest, extraTries };
}

/**
 * Whose own credentials a PR's batches try first (NIC-1230), and on which personal providers:
 * its author's, by numeric GitHub user ID, when any provider is personal and the author is a
 * person whose PR comes from the base repository. A bot, a fork (or a deleted head repository),
 * or anything GitHub didn't say gets none, and the batches use the shared providers as before.
 * The chain is `chainFor` as if the author stored a credential for every personal provider
 * (`personalChainOf`): which they did is the broker's to find out, since it reads the secrets
 * and the control task can't. Used for the deprecated `personalCredentials.claude`; with providers
 * marked personal, the access gate names only the ones the author stored (`gateOnCredentials`).
 */
export function personalCredentialFor(
  pr: Pick<PullRequest, "authorId" | "authorType" | "fromFork">,
  chain: ChainConfig | undefined,
): PersonBatch | undefined {
  const personal = chain === undefined ? undefined : personalChainOf(chain);
  if (personal === undefined) return undefined;
  if (pr.authorId === undefined || !Number.isSafeInteger(pr.authorId) || pr.authorId <= 0) {
    return undefined;
  }
  if (pr.authorType !== "human") return undefined;
  if (pr.fromFork !== false) return undefined;
  return {
    userId: pr.authorId,
    providers: personal.providers,
    waitWhenLimited: personal.waitWhenLimited,
    ...(personal.stayWhenLimited ? { stayWhenLimited: true as const } : {}),
    ...(personal.moveOnWhenLimited ? { moveOnWhenLimited: true as const } : {}),
  };
}

/**
 * One reply the reply judge reads in this run: its batch, and what the post step needs to act
 * on the judgement. Written by the prepare step (trusted), not by the model.
 */
export interface JudgeJob {
  index: number;
  replyId: string;
  findingId: string;
  /** The reply's review comment ID: the thread the answer goes in. */
  commentId: number;
  /** The reply's author, from GitHub. */
  author: string;
  /** The finding's file changed between the commit it was raised at and this head. */
  fileChanged: boolean;
}

export const MANIFEST_VERSION = 2;

/** What `runs/<id>/prepared.json` holds: the prepared review and the installation it's for. */
/** Why a planner batch prepare made was left out of the run (`RunManifest.verifyPlanSkipped`). */
export type VerifyPlanSkipped = "spend_cap" | "author_budget";

export interface RunManifest {
  version: typeof MANIFEST_VERSION;
  installationId: number;
  review: PreparedReview;
  /**
   * Where this run's batches recorded their first shared attempt (`firstSharedFor` of its
   * config), so post and settlement read its attempts as they were written, whatever the config
   * says later. Left out by manifests from before: the current config's.
   */
  firstShared?: number;
  /** Why the run was asked for, when it was (`WorkflowJob.requested`). */
  requested?: WorkflowJob["requested"];
  /**
   * With `requested`, when the request came in (`WorkflowJob.receivedAt`): the time to its first
   * comment counts from here. Its event time can be the PR's last push, days before (NIC-2156).
   */
  requestedAt?: string;
  /**
   * The full review the approval gate waits for, which the reconciler queues
   * (`WorkflowJob.fullForApproval`, NIC-1659). Like a requested full review, its post isn't
   * covered by the head's review (NIC-1712).
   */
  fullForApproval?: true;
  /**
   * The PR's diff changed with its base since the head's last review (NIC-2363), or that can't be
   * told: the head's review doesn't cover this run's post, nor does our approval outlast it.
   */
  diffChanged?: true;
  /**
   * The earlier head whose full review still counts at this one, on a large PR, since the PR's
   * change is the same (`earlierFullReview`, NIC-2116). Left out when none does. The post step
   * still checks that no finding stopped counting since.
   */
  fullReviewOf?: { runId: string; headSha: string };
  /**
   * The earlier full review that still counts though the PR changed since, on a large PR with
   * `full_before_approval: after_large_changes` (`readSinceFull`, NIC-2610). Left out when none
   * does, or it can't be told. The post step checks that it still holds (`stillCounts`). With files
   * due, it only waits for those.
   */
  readSince?: ReadSinceFull;
  /** The approval gate's own review, of the files to read again only (`filesForApproval`, NIC-2610). */
  rereadOnly?: true;
  /**
   * The incomplete review of this head whose missed files are all this run reads (NIC-2568). The
   * post step checks that it still counts (`stillFinishes`).
   */
  restOf?: RestOf;
  /** The replies the reply judge reads in this run (their batches follow the review's). */
  judgements?: JudgeJob[];
  /** The PR's linked tickets (NIC-839); their checker batches follow the judges'. */
  tickets?: TicketsManifest;
  /**
   * Named checks from the base branch (NIC-1241). One batch follows the tickets', unless a
   * result at this head was reused.
   */
  checks?: ChecksManifest;
  /** The `explain`s this run answers (NIC-1053); their batches follow the tickets'. */
  explanations?: ExplainJob[];
  /**
   * The verification plan (NIC-1242), on a repository that opted in: the head's, reused, or this
   * run's planner batch, which follows every other batch. Advice for the summary only.
   */
  verifyPlan?: VerifyPlanJob;
  /**
   * Why prepare left out the planner batch it made (NIC-1284): a spend cap, or no room on the
   * author's credentials. A run for `verify-plan` says so.
   */
  verifyPlanSkipped?: VerifyPlanSkipped;
  /**
   * The walkthrough's batch (NIC-1641), on a review of the whole PR: listed after the review's
   * other batches; the verifier's batches follow it. Left out when it isn't run, or a cap or the
   * author's budget kept it back.
   */
  walkthrough?: { index: number };
  /**
   * The verification plan's and walkthrough's batches the spend plan reserved and prepare then
   * left out, with no room on the author's credentials (NIC-1671). They never run, so the
   * reconciler doesn't settle them (`settleStaleSpend`), and the verifier doesn't reuse their
   * indices. Left out when there are none.
   */
  authorBudgetLeftOut?: number[];
  /**
   * Our open findings the new commits may have fixed, checked again in one batch after the
   * explains' (NIC-1120). The post step closes the ones it shows are fixed.
   */
  recheck?: RecheckJob;
  /**
   * Why each open finding the recheck considered and didn't take can't close yet (NIC-1202), by
   * finding ID: the post step records these, and works out the recheck's targets' from their
   * verdicts. Left out by runs before it, and when there are none.
   */
  blockers?: (FindingBlocker & { findingId: string })[];
  /**
   * When prepare read the PR's findings, on the database's clock (NIC-1202): the run's reasons
   * are stamped with it, and leave a finding marked fixed or given a reason since. Left out by
   * runs before it: then the post step's own read time.
   */
  findingsReadAt?: string;
  /**
   * The spend cap that kept batches from running (NIC-1079): which, the review batches it kept
   * (not dispatched), and what the summary says.
   */
  spendCap?: { kind: CapKind; batches: number[]; reason: string };
  /** Notes for the summary about how the run started, such as that it didn’t wait for CI. */
  notices?: string[];
  /**
   * The run's batches run on its author's own credentials (the access gate): when one reviewed
   * there, the post step edits the PR's credentials notice to say so. Set only when the gate
   * posted the PR one (`credentialsNoticeKey`), so other PRs' comments aren't listed for it. Left
   * out with the deprecated `personalCredentials.claude`, which posts no notice.
   */
  credentialsNotice?: { author: string };
  /**
   * The batches that run on the PR author's credentials only (`PersonBatch.waitWhenLimited`:
   * `access.whenLimited` of `next-personal` or `wait`): one that ends with no output was never
   * moved to the shared providers, so the review says it waits on the author's credentials.
   * `person` is theirs: the verifier runs on it too, never on the shared providers.
   */
  authorOnly?: {
    author: string;
    batches: number[];
    person?: PersonBatch;
    /**
     * What's left of the run's personal event budget (`PERSON_EVENT_BUDGET`) after the review
     * batches' chains (`capPersonalBatches`): the verifier's batches are planned out of it, so
     * the whole run stays within the execution's history. Left out by manifests from before it,
     * whose verifier gets the whole budget.
     */
    personalEventsLeft?: number;
    /**
     * Under `whenLimited: "wait"`: every personal provider the author stored. `person` names only
     * the reviewer's, which a limit waits on; the verifier's batches wait on the first of these in
     * `roles.verifier`'s order (`verifierPerson`).
     */
    stored?: string[];
    /** The accounts past one each the author has for those: the verifier's `extraTries`. */
    furtherAccounts?: FurtherAccounts;
    /**
     * The lookup of what the author stored failed (`accessDecision`'s `unknown`): the batches try
     * every personal provider, still never the shared ones, and a review that waits on the author
     * says the lookup failed, since they may have stored nothing.
     */
    unchecked?: true;
  };
  /**
   * A run for replies or `explain` while the PR's code waits for a review trigger (NIC-1077): it
   * has judge and explainer batches only, and its post step writes their replies and nothing
   * else. No review, check run, summary or label, and the PR's last reviewed head stays put.
   */
  conversationOnly?: true;
  /**
   * Deduplicated human contributors eligible for monthly seat billing (`NIC-1553`) resolved when
   * preparing a code-review run. Recorded idempotently by `post` once the review succeeds.
   */
  activeContributors?: EligibleActiveContributor[];
  /**
   * A claims-only recheck (NIC-1206): whether the head's review it rechecks claims after was
   * complete (`RunStore.headReview`). It reviews no code, so post keeps that: an incomplete
   * review stays incomplete. Its tickets are that review's (`ticketsOfRun`).
   */
  reviewedBefore?: { complete: boolean; baseChanged?: true };
  /**
   * The files of this commit that nobody read, since its review skipped them and this plan doesn't
   * (`skippedUnread`, NIC-2604). On a run that only decides again, `reviewedBefore` is incomplete
   * for them, also to a post step from before this: `onlyThese` when nothing else is missing, so
   * our standing approval of the commit isn't taken back for them.
   */
  skippedUnread?: { files: string[]; onlyThese?: true };
  /**
   * An incremental review only: the PR's last reviewed head, which it compared with. The summary
   * and the review body say the run reviewed the changes since it (NIC-1639). Left out by
   * manifests from before it, whose summary says "since the last review".
   */
  fromSha?: string;
  /**
   * A claims-only run a verify run asked for (`WorkflowJob.verifySettled`, NIC-1396): post makes
   * the decision again and updates the check run, the summary and the label, and posts a review
   * only when its event isn't the PR's last review's (NIC-1715).
   */
  verifySettled?: true;
  /**
   * The earlier, unposted runs' review batches whose work this run picked up (`resumableWork`):
   * files of theirs are `review.done` here. The post step reads their attempts too, so a review
   * resumed from a batch that ran on the author's credentials says so in the credentials notice.
   * `firstShared` is that run's own (`RunManifest.firstShared`), when it recorded one.
   */
  resumedFrom?: { runId: string; index: number; firstShared?: number }[];
  /**
   * The PR's own spend caps were lifted for this run, a review command from someone with write
   * access (NIC-1079). The verifier, reserved after the review, uses the same lift.
   */
  liftPrCaps?: true;
  /**
   * The verifier step's plan (NIC-1239): which new findings each verifier batch checks, and
   * where each finding sits in a review batch's output or in carried findings. Written after
   * the review batches, before they run. Absent on a run prepared before the step, whose
   * findings are posted as the reviewer wrote them.
   */
  verification?: {
    runs: { index: number; ids: string[] }[];
    slots: {
      id: string;
      findingIndex: number;
      batchIndex?: number;
      carriedIndex?: number;
    }[];
    /** Verifier runs a spend cap didn't start. Their findings are kept, unverified. */
    skipped: number;
  };
}

/** What a ticket a spend cap kept from being checked says instead of its checklist. */
export const TICKET_SPEND_CAP_NOTE = "Not checked: a spend cap was reached.";

/** A manifest written before incremental reviews: the review lacks the fields they added. */
interface LegacyManifest {
  version: 1;
  installationId: number;
  review: Omit<PreparedReview, "kind" | "done" | "carried" | "unchanged" | "noLongerChanged">;
}

/** What the prepare step hands the state machine: the run and the batches to map over. */
export interface PrepareOutput {
  runId: string;
  /**
   * True when nothing else runs: the PR's head moved on before the run started (superseded), or
   * its gate turned it away (NIC-1221). The workflow's name for both, kept for running executions.
   */
  superseded: boolean;
  /**
   * The batches with a prompt, for the map state. Moved-only batches aren't listed. A batch with
   * `person` tries the PR author's own Claude token first (NIC-1230, `personForBatch`), by GitHub
   * user ID; the others use the provider chain.
   */
  batches: { index: number; person?: PersonBatch }[];
  /**
   * Seconds the batches after the first wait before they start (`batchStaggerSeconds` with its
   * override, NIC-1470), so they read the first batch's prompt cache. The control task adds it
   * to every prepare step's output (`runCommand`).
   */
  staggerSeconds?: number;
  /** Tenant ID scoping downstream Step Functions steps in multi-tenant mode. */
  tenantId?: string;
  /** Per-tenant concurrent batch limit resolved for Cloud `MapState` (`NIC-1060`). */
  maxConcurrentBatches?: number;
}

/** What a batch does, for whether it may run on the PR author's own token. */
export type PersonalBatchKind =
  "review" | "recheck" | "ticket" | "checks" | "judge" | "explain" | "plan" | "walkthrough";

/**
 * Whether a batch runs on the PR author's own credentials (NIC-1230): the review, the recheck,
 * the ticket checks and the named checks do, as the author's own PR's work. With providers marked
 * personal (`everyone`), so does every reply judgement and explain on the PR, whoever asked: the
 * PR is reviewed on its author's credentials or not at all, and there may be no shared provider to
 * answer on. With the deprecated `personalCredentials.claude`, one does only when the author asked
 * for it (`triggeredBy`, a login), so someone else's request never spends the author's plan;
 * theirs use the provider chain.
 */
export function personForBatch(
  person: PersonBatch | undefined,
  author: string,
  kind: PersonalBatchKind,
  triggeredBy?: string,
  everyone = false,
): PersonBatch | undefined {
  if (person === undefined) return undefined;
  if (!everyone && (kind === "judge" || kind === "explain")) {
    return triggeredBy !== undefined && triggeredBy.toLowerCase() === author.toLowerCase()
      ? person
      : undefined;
  }
  return person;
}

/**
 * Keeps what a run's batches spend on personal credentials within the execution's event history
 * (`personalBatchPlan`, out of `budget`): in order, the first that many keep the author's personal
 * chain, and the first of those that wait when limited may go on waiting; the others try each
 * personal credential once (the first alone with `stayWhenLimited`) and don't wait (`onePass`).
 * The rest use the shared providers alone, except a batch that waits on its author
 * (`waitWhenLimited`: the access policy keeps it off the shared providers): it ends unreviewed,
 * waiting on the author, without running (`exhausted`). `spent` is the most events the personal
 * chains kept may make, so the verifier's batches get what's left (`authorOnly.personalEventsLeft`).
 */
export function capPersonalBatches<T extends { index: number; person?: PersonBatch }>(
  batches: T[],
  budget: number = PERSON_EVENT_BUDGET,
): { batches: T[]; notWaiting: number; notPersonal: number; exhausted: number; spent: number } {
  const first = batches.find((batch) => batch.person !== undefined)?.person;
  if (first === undefined) {
    return { batches, notWaiting: 0, notPersonal: 0, exhausted: 0, spent: 0 };
  }
  const providers = triesPerRound(first);
  const count = batches.filter((batch) => batch.person !== undefined).length;
  const plan = personalBatchPlan(providers, count, budget);
  // More accounts never cost a batch its review: without room for their extra tries, none.
  if (plan.personal < count && first.extraTries !== undefined) {
    return capPersonalBatches(
      batches.map((batch) =>
        batch.person === undefined ? batch : { ...batch, person: withExtraTries(batch.person, {}) },
      ),
      budget,
    );
  }
  const chain = personChainEvents(providers);
  let personal = 0;
  let waiting = 0;
  let notWaiting = 0;
  let notPersonal = 0;
  let exhausted = 0;
  const capped = batches.map((batch): T => {
    const person = batch.person;
    if (person === undefined) return batch;
    if (personal >= plan.personal) {
      // No room for even one pass (`personalBatchPlan` gives every batch that fits a chain): a
      // batch whose author's PRs never use the shared providers ends waiting on them unrun.
      if (person.waitWhenLimited) {
        exhausted += 1;
        return { ...batch, person: { ...person, exhausted: true as const } };
      }
      notPersonal += 1;
      const rest: T = { ...batch };
      delete rest.person;
      return rest;
    }
    personal += 1;
    if (!person.waitWhenLimited) return batch;
    if (waiting < plan.waiting) {
      waiting += 1;
      return batch;
    }
    notWaiting += 1;
    return { ...batch, person: { ...person, onePass: true as const } };
  });
  const spent = personal * chain + waiting * (personWaitEvents(providers) - chain);
  return { batches: capped, notWaiting, notPersonal, exhausted, spent };
}

/**
 * The verification planner's personal credentials (NIC-1242), on a run whose batches use its
 * author's: the plan is advice, so it comes last. `left` is what every review and recheck batch
 * left of the run's personal event budget. `verifierBatches` is the verifier's batches that run
 * on the author's credentials (`authorOnly`, so 0 unless `waitWhenLimited`), the most there may
 * be. The batch takes one chain only when their plan out of `left`, with the author's providers,
 * still fits after it (`planVerification` plans them out of what's left, `capPersonalBatches`):
 * NIC-1714. That's a trade-off the owner accepted in place of NIC-1242's rule that the verifier
 * always comes first. With fewer findings than the most, or on fewer providers
 * (`stayWhenLimited`, `verifierPerson`), the verifier can lose one waiting batch for each chain
 * taken: that batch tries once (`onePass`), and while the author is limited its finding goes
 * unverified. It only touches runs that wait on the author. The plan tries the author's credentials
 * once and never waits (`onePass`), so it can't hold up the post; `events` is what it may spend.
 * When what's left doesn't cover it, it goes to the shared providers the policy allows (no
 * `person`, as `capPersonalBatches` does), or, kept off them (`waitWhenLimited`), it's dropped:
 * undefined.
 */
export function planPersonalBatch(
  person: PersonBatch,
  left: number,
  verifierBatches: number,
): { person?: PersonBatch; events: number } | undefined {
  const providers = triesPerRound(person);
  const chain = personChainEvents(providers);
  const verifier = personalBatchPlan(providers, verifierBatches, left).events;
  if (providers > 0 && left - verifier >= chain) {
    return { person: { ...person, onePass: true }, events: chain };
  }
  if (person.extraTries !== undefined) {
    return planPersonalBatch(withExtraTries(person, {}), left, verifierBatches);
  }
  return person.waitWhenLimited ? undefined : { events: 0 };
}

/**
 * Gives the sandbox's checkout every object `git diff` and `git show` need for the PR's files,
 * then stops it fetching more: sandboxes can't reach GitHub, so a lazy fetch would only hang
 * on the egress proxy. Commands that need other history fail at once instead.
 *
 * The planned files' blobs, and with `wholePr` (a named-checks batch runs, NIC-1241, or a
 * ticket checker does, NIC-1307) those of every file the PR changes, both sides: the checks and
 * the ticket checker judge the whole PR with `git diff <merge base> HEAD`, though an
 * incremental review plans only what moved since. That's what a full review fetches anyway.
 */
export async function sealCheckout(
  repo: Repo,
  prepared: PreparedReview,
  { wholePr = false }: { wholePr?: boolean } = {},
): Promise<void> {
  const files: readonly PrFile[] = wholePr
    ? [...prepared.files, ...(prepared.prFiles ?? [])]
    : prepared.files;
  const blobs = files.flatMap((file) =>
    file.submodule ? [] : [file.oldBlob, file.newBlob].filter((b): b is string => b !== undefined),
  );
  await repo.readBlobs(blobs);
  for (const key of ["remote.origin.promisor", "remote.origin.partialclonefilter"]) {
    await repo.git(["config", "--unset-all", key], { okExitCodes: [5] });
  }
}

/** How many of a PR's unposted runs are looked at for finished batches. */
export const RESUME_RUNS = 3;

function runKind(
  prepared: PreparedReview,
  lastReviewed: string | undefined,
): "first" | "incremental" | "full" {
  if (lastReviewed === undefined) return "first";
  return prepared.kind;
}

const depth = z.enum(["full", "mechanical", "move"]);
const reviewedFile = z.object({ path: z.string(), blobSha: z.string(), depth });
const conventionFile = z.looseObject({ path: z.string(), text: z.string() });

/**
 * The parts of a version 2 manifest that incremental reviews added or changed shape, checked
 * so a manifest of another shape (one from an earlier build of this version) is refused rather
 * than misread. The rest is passed through as written.
 */
const manifestSchema = z.object({
  version: z.literal(MANIFEST_VERSION),
  installationId: z.number().int().positive(),
  review: z.looseObject({
    kind: z.enum(["full", "incremental"]),
    done: z.array(z.object({ path: z.string(), depth })),
    carried: z.array(z.object({ files: z.array(z.string()), findings: z.array(findingSchema) })),
    unchanged: z.array(reviewedFile),
    noLongerChanged: z.array(z.object({ path: z.string(), lines: z.array(z.string()) })),
    jobs: z.array(
      z.looseObject({
        index: z.number().int().min(0),
        files: z.array(z.string()),
        prompt: z.string().optional(),
      }),
    ),
    files: z.array(z.looseObject({ path: z.string() })),
    plan: z.looseObject({ files: z.array(z.unknown()), skipped: z.array(z.unknown()) }),
    repoRules: z
      .looseObject({
        conventions: z.array(conventionFile),
        directoryConventions: z.array(conventionFile),
        // Not in runs prepared before it was added.
        scopedConventions: z
          .array(conventionFile.extend({ globs: z.array(z.string()) }))
          .optional(),
        // Only repository packs: the prompt trusts every other source.
        rulePacks: z.array(
          z.looseObject({ id: z.string(), source: z.literal("repo"), text: z.string() }),
        ),
      })
      .optional(),
  }),
  activeContributors: z
    .array(
      z.object({
        login: z.string(),
        userId: z.number().int().positive().optional(),
        sourceKind: z.enum(["pr_opened", "pr_push", "pr_commit"]),
      }),
    )
    .optional(),
});

/**
 * Parses a run's manifest. Written by the run's own prepare step with the control task's role:
 * trusted, not model output, but its shape is checked (see `manifestSchema`). A version 1
 * manifest from before incremental reviews (it has none of their fields) gets them, so a run
 * prepared before a deploy still posts after it. Anything else is refused rather than guessed
 * at.
 */
export function readManifest(text: string): RunManifest {
  const manifest = JSON.parse(text) as { version?: unknown; review?: Record<string, unknown> };
  if (manifest.version === MANIFEST_VERSION) {
    const parsed = manifestSchema.safeParse(manifest);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
      throw new Error(`Unsupported run manifest (version 2, unexpected fields: ${fields}).`);
    }
    return manifest as unknown as RunManifest;
  }
  const incrementalFields = ["kind", "done", "carried", "unchanged", "noLongerChanged"].filter(
    (field) => manifest.review !== undefined && field in manifest.review,
  );
  if (manifest.version !== 1 || manifest.review === undefined || incrementalFields.length > 0) {
    throw new Error(`Unsupported run manifest (version ${JSON.stringify(manifest.version)}).`);
  }
  const legacy = manifest as unknown as LegacyManifest;
  return {
    ...legacy,
    version: MANIFEST_VERSION,
    review: {
      ...legacy.review,
      kind: "full",
      done: [],
      carried: [],
      unchanged: [],
      noLongerChanged: [],
    },
  };
}

/**
 * The finished batches of the PR's recent runs that never posted (stopped by a newer push,
 * superseded or failed): the files each batch's prompt covered, at the blobs and depth it saw
 * them, and its findings. This run skips the files whose blobs haven't changed and posts their
 * findings, as long as that run went by the rules this one goes by (`sameRules`, NIC-2594).
 * Nothing about them is recorded: only a posted run's files count as reviewed (see
 * `RunStore.reviewedFiles`), and the outputs stay in the artifact bucket for the next run.
 *
 * Files a batch had as done already are left out: their findings, if any, came from an older
 * run, and are picked up from that run while it's among the recent ones. Past that, the file
 * is reviewed again rather than its findings lost.
 */
async function resumableWork(
  deps: ControlDeps,
  pullRequestId: string,
  runId: string,
): Promise<UnpostedRun[]> {
  const earlierIds = await deps.runs.unpostedRuns(pullRequestId, runId, RESUME_RUNS);
  const perRun = await Promise.all(earlierIds.map((id) => resumableBatches(deps, id)));
  return perRun.flatMap((earlier) =>
    earlier === undefined || earlier.batches.length === 0 ? [] : [earlier],
  );
}

/** An earlier run that never posted: what it planned, and the batches that can be picked up. */
interface UnpostedRun {
  runId: string;
  review: PreparedReview;
  batches: ResumedBatch[];
}

/** An earlier, unposted run's batch this run picks up, and where it ran. */
type ResumedBatch = ResumedWork & {
  from: { runId: string; index: number; firstShared?: number };
};

async function resumableBatches(
  deps: ControlDeps,
  earlierId: string,
): Promise<UnpostedRun | undefined> {
  const text = await deps.store.getText(runKeys(earlierId).prepared);
  // A run stopped before its prepare step finished has nothing to pick up.
  if (text === undefined) return undefined;
  let review: PreparedReview;
  let firstShared: number | undefined;
  try {
    ({ review, firstShared } = readManifest(text));
  } catch (error) {
    // One unreadable earlier manifest mustn't stop every later run: its work is reviewed again.
    deps.log("skipped an unreadable earlier manifest", {
      runId: earlierId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
  const byPath = new Map(review.files.map((file) => [file.path, file]));
  const depthOf = new Map(review.plan.files.map((planned) => [planned.file.path, planned.depth]));
  const alreadyDone = new Set(review.done.map((entry) => entry.path));
  // The files that run's PR changed, by either name, and the generated ones its plan skipped: a
  // finding on another file is one outside the diff (NIC-1767), carried while those generated
  // files are the same here (NIC-1774).
  const prPaths = new Set(
    (review.prFiles ?? review.files).flatMap((file) =>
      file.oldPath === undefined ? [file.path] : [file.path, file.oldPath],
    ),
  );
  const generated = review.plan.skipped
    .filter((entry) => entry.reason === "generated")
    .map((entry) => ({ path: entry.file.path, newBlob: entry.file.newBlob }));
  const jobs = review.jobs.filter((job) => job.prompt !== undefined);
  const categoryOf = await categoriesOf(review);
  const outcomes = await Promise.all(
    jobs.map((job) => readOutcome(deps.store, earlierId, job.index, categoryOf)),
  );
  const batches = jobs.flatMap((job, i): ResumedBatch[] => {
    const findings = outcomes[i]?.findings;
    if (findings === undefined) return [];
    const covered = job.files.filter((path) => !alreadyDone.has(path));
    const paths = new Set(covered);
    const files = covered.flatMap((path) => {
      const file = byPath.get(path);
      const depth = depthOf.get(path);
      return file === undefined || depth === undefined
        ? []
        : [{ path, oldBlob: file.oldBlob, newBlob: file.newBlob, depth }];
    });
    const outside = findings.filter(
      (finding) => finding.side === "RIGHT" && !prPaths.has(finding.path),
    );
    return [
      {
        files,
        findings: findings.filter((finding) => paths.has(finding.path)),
        ...(outside.length === 0 ? {} : { outside: { findings: outside, generated } }),
        from: {
          runId: earlierId,
          index: job.index,
          // Where that run's batches recorded their first shared attempt, to read them by.
          ...(firstShared === undefined ? {} : { firstShared }),
        },
      },
    ];
  });
  return { runId: earlierId, review, batches };
}

/** The longest a reply judge run may take: it reads one finding's file, on the fast tier. */
export const JUDGE_TIMEOUT_MS = 5 * 60_000;

/**
 * Whether `path` differs between `from` and `to`. False when `from` can't be fetched (it was
 * force-pushed away): then nothing shows the file changed since the finding was raised.
 */
async function fileChangedSince(
  repo: Repo,
  from: string,
  to: string,
  path: string,
): Promise<boolean> {
  try {
    await repo.fetchCommits([from]);
    const names = await repo.git(["diff", "--name-only", from, to, "--", path]);
    return names.trim() !== "";
  } catch {
    return false;
  }
}

/**
 * The replies the reply judge reads in this run: the PR's pending ones (each finding's latest,
 * oldest first, up to the limit) that it claims (NIC-1210), on findings still open or outdated,
 * each with its prompt and a batch index after the review's. A reply on a finding closed since is
 * skipped. `held` is the findings whose replies another run, not yet ended, took and hasn't
 * answered.
 */
async function takeReplies(
  deps: ControlDeps,
  pull: { pullRequestId: string; runId: string },
  settings: PrepareSettings,
): Promise<{ pending: PendingReply[]; open: Map<string, FindingRecord>; held: Set<string> }> {
  const limit = settings.maxReplyJudgements ?? 0;
  const { replies } = deps;
  if (replies === undefined) return { pending: [], open: new Map(), held: new Set() };
  const pending = limit > 0 ? await replies.take(pull, limit) : [];
  const held = new Set((await replies.held?.(pull)) ?? []);
  if (pending.length === 0 && held.size === 0) return { pending, open: new Map(), held };
  const open = new Map(
    (await deps.findings.trackedFindings(pull.pullRequestId)).map((record) => [record.id, record]),
  );
  return { pending, open, held };
}

/**
 * The review threads of findings someone replied on, left out of the reviewer's context: so the
 * reviewer, not told about our comment, checks a claimed fix on its own (`hiddenThreads`).
 */
function repliedThreads(taken: Awaited<ReturnType<typeof takeReplies>>): Set<number> {
  return new Set(
    repliedFindings(taken).flatMap((findingId) => {
      const id = taken.open.get(findingId)?.githubCommentId;
      return id === undefined ? [] : [id];
    }),
  );
}

/**
 * The findings with a reply this run judges, or another run is judging (NIC-1210): the recheck
 * leaves them alone, since it could close one while a judge answers its reply, and the reviewer
 * isn't shown their threads.
 */
function repliedFindings(taken: Awaited<ReturnType<typeof takeReplies>>): string[] {
  return [...new Set([...taken.pending.map((reply) => reply.findingId), ...taken.held])];
}

async function judgeJobs(
  deps: ControlDeps,
  { pending, open }: Awaited<ReturnType<typeof takeReplies>>,
  repo: Repo,
  headSha: string,
  prepared: PreparedReview,
): Promise<(JudgeJob & { prompt: string })[]> {
  if (pending.length === 0 || deps.replies === undefined) return [];
  const first = Math.max(-1, ...prepared.jobs.map((job) => job.index)) + 1;
  const judges: (JudgeJob & { prompt: string })[] = [];
  const gone: string[] = [];
  for (const reply of pending) {
    const record = open.get(reply.findingId);
    if (record === undefined) {
      gone.push(reply.id);
      continue;
    }
    const file = record.side === "LEFT" ? (record.basePath ?? record.path) : record.path;
    judges.push({
      index: first + judges.length,
      replyId: reply.id,
      findingId: record.id,
      commentId: reply.commentId,
      author: reply.author,
      fileChanged: await fileChangedSince(repo, record.raisedAtSha, headSha, file),
      prompt: buildReplyJudgePrompt({
        finding: {
          severity: record.severity,
          ruleCategory: record.ruleCategory,
          title: record.title,
          body: record.body,
          path: record.path,
          line: record.line,
          side: record.side,
          raisedAtSha: record.raisedAtSha,
        },
        reply: reply.body,
        headSha,
      }),
    });
  }
  if (gone.length > 0) await deps.replies.finish(gone, "skipped");
  if (judges.length > 0) deps.log("replies to judge", { count: judges.length });
  return judges;
}

/**
 * Whether two preparations of one review planned the same batches: the same indices with the
 * same files. Comments don't change the plan, so a rebuild that hides different ones should
 * come out the same; only its prompts differ.
 */
function samePlan(a: PreparedReview, b: PreparedReview): boolean {
  return (
    a.jobs.length === b.jobs.length &&
    a.jobs.every(
      (job, i) =>
        job.index === b.jobs[i]?.index && job.files.join("\n") === b.jobs[i]?.files.join("\n"),
    )
  );
}

/** `into` with the reviewer prompts of `from`, a rebuild with the same plan (`samePlan`). */
function promptsFrom(from: PreparedReview, into: PreparedReview): PreparedReview {
  // CI evidence is baked into the prompts, so the summary's list has to be the same read.
  const review: PreparedReview = {
    ...into,
    jobs: from.jobs,
    ...(from.reviewerSystem === undefined ? {} : { reviewerSystem: from.reviewerSystem }),
    ...(from.reviewerShared === undefined ? {} : { reviewerShared: from.reviewerShared }),
  };
  if (from.ci === undefined) {
    delete review.ci;
    return review;
  }
  return { ...review, ci: from.ci };
}

type RunGitHub = Awaited<ReturnType<ControlDeps["github"]>>;

/** The App's slug, or undefined when it can't be read. */
async function slugOf(github: { slug?: () => Promise<string> }): Promise<string | undefined> {
  try {
    return await github.slug?.();
  } catch {
    return undefined;
  }
}

/**
 * Whether LGTMoose's own bot caused this run, so it never answers itself (NIC-2117). The config
 * refuses its usual names, but the App may have another one, and the gateway, which holds no App
 * key, can't tell. When the slug can't be read, a bot's push or PR throws: the run fails rather
 * than guess. A label doesn't: any bot's gets here, and `review.trusted_bots` decides on it.
 */
async function fromOwnBot(
  github: { slug?: () => Promise<string> },
  job: Pick<WorkflowJob, "kind" | "actor" | "botActor" | "requested">,
): Promise<boolean> {
  if (job.botActor !== true || job.requested !== undefined) return false;
  const slug = job.kind === "pr_labeled" ? await slugOf(github) : await github.slug?.();
  return slug !== undefined && job.actor?.toLowerCase() === `${slug}[bot]`.toLowerCase();
}

/**
 * The handle a check run or the summary names when it says how to use a command (NIC-1119): the
 * App's slug, or the deployment's first alias when the slug can't be read. Undefined when there's
 * neither, and then no handle is named rather than a guessed `@lgtmoose`.
 */
export async function commandHandle(
  deps: Pick<ControlDeps, "commandAliases">,
  github: { slug?: () => Promise<string> },
): Promise<string | undefined> {
  return (await slugOf(github)) ?? deps.commandAliases?.[0];
}

/**
 * The access gate (`accessDecision`), once the run's trigger let it through, before the spend
 * caps and the clone:
 *
 * - `missing` (`access.whenMissing: "block"`): the run is turned away (`credentials_required`),
 *   the head gets the check run `credentialsCheckRun` makes, and the PR the one credentials
 *   comment, created once and edited in place after.
 *   A requested review of a head that was reviewed gets the comment but no check run: its
 *   passing one stays, rather than one that blocks the merge. It's turned away as
 *   `credentials_reviewed_head`, which leaves the PR's wait as it was.
 *   A run that reviews no new code (`posts` none: it answers replies or `explain`, on a
 *   head that was reviewed or whose review waits for its trigger) is turned away
 *   (`conversation_credentials`) with nothing posted: no check run, which would block a reviewed
 *   head from merging, and no comment, which says the PR wasn't reviewed. Its replies stay
 *   pending, and the reconciler asks for a run for them once the author has stored a
 *   credential (not before: it would be turned away again).
 * - `skip` (a bot or a fork, `access.bots: "skip"`): turned away (`bot_or_fork`), nothing posted,
 *   and the PR's pending replies and explains skipped, as no run will answer them.
 * - `review` with `notice` (`whenMissing: "notify"`): the same comment, and the run goes on.
 *
 * Returns whose credentials the batches run on: `person` names the author and the personal
 * providers they stored, in the order the batches try them (`personalChainForRole`), and whether
 * a limit on all of them waits rather than move on to the shared providers. Their cooldowns are
 * applied here too (`notCoolingDown`). The deprecated `personalCredentials.claude` (`legacy`)
 * keeps its chain as before: every personal provider, the broker finding out which is stored.
 *
 * When the lookup fails (`unknown`), no notice is posted, and the batches try every personal
 * provider (the broker finds out what's stored). The policy still holds: a run that waits on its
 * author never moves to the shared providers. `unchecked` says so, and a review that ends up
 * waiting on the author says the lookup failed rather than leave the wait unexplained.
 *
 * Posting the notice or the check run is best effort: a GitHub error is logged, and the run
 * goes on (`notify`) or is turned away all the same (`missing`), after the posts.
 */
async function gateOnCredentials(
  deps: ControlDeps,
  github: RunGitHub,
  target: ReturnType<typeof jobTarget>,
  pr: PullRequest,
  runId: string,
  settings: PrepareSettings,
  repoGate: RepoConfig["gate"],
  /**
   * What a turned-away run posts: `all`, the check run and the comment; `comment`, the comment
   * only (a requested review of a head that was reviewed, whose passing check run stays);
   * `none`, nothing (a run that reviews no new code: `conversation_credentials`).
   */
  posts: "all" | "comment" | "none",
  pullRequestId: string,
  /** The run's job: what a run turned away for credentials records, to be queued again as. */
  job: Pick<WorkflowJob, "kind" | "requested" | "actor">,
  /**
   * Whether the author's next push would start a review (`triggered`'s `pushReviews`). When it
   * wouldn't, the notice says a review is queued once they add a credential, not to push.
   */
  pushReviews = true,
): Promise<
  /**
   * `why`, for a run for `verify-plan` to say (NIC-1284): a bot's or a fork's PR, or the author
   * has no credential stored (`missing`: the lookup worked and found none).
   */
  | { turnedAway: true; why: "bot_or_fork" | "missing" }
  | {
      turnedAway: false;
      person: PersonBatch | undefined;
      legacy: boolean;
      unchecked?: true;
      stored?: string[];
      furtherAccounts?: FurtherAccounts;
    }
> {
  const chain = settings.chain;
  if (chain === undefined || legacyOnly(chain)) {
    // As before the gate: nothing looked up, nothing posted.
    const person = await notCoolingDown(deps, runId, personalCredentialFor(pr, chain));
    return { turnedAway: false, person, legacy: true };
  }
  const { decision, userId, unknown, stored } = await accessDecision(
    chain,
    deps.authorCredentials,
    pr,
    (message, fields) => deps.log(message, { runId, ...fields }),
  );
  const pull = { owner: target.owner, repo: target.repo, pull: target.number };
  const notice = async (reviewedOnShared: boolean) => {
    // A review command on a reviewed commit says so, also over a notice that said the PR was
    // reviewed on the author's credentials: they have none stored now.
    const reviewedHead = posts === "comment";
    const body = credentialsNotice({
      author: pr.author,
      personal: personalProviders(chain),
      handle: await commandHandle(deps, github),
      dashboardUrl: await dashboardOrigin(deps, runId),
      reviewedOnShared,
      ...(reviewedHead ? { reviewedHead: true } : {}),
      ...(!pushReviews && !reviewedOnShared && !reviewedHead ? { queuedOnceAdded: true } : {}),
      ...(pr.draft === true ? { draft: true } : {}),
    });
    // Found by its marker and edited, so a PR has one, however many pushes it gets.
    const { id } = await github
      .poster(runId, pull)
      .upsertSummaryComment(pull, body, undefined, CREDENTIALS_NOTICE_MARKER);
    // Remembered, so the post step of a later run on the author's credentials edits it.
    await deps.store.putText(
      credentialsNoticeKey(`${target.owner}/${target.repo}`, target.number),
      JSON.stringify({ commentId: id }),
    );
  };
  // A post that fails doesn't fail the run: the gate's decision stands either way.
  const bestEffort = async (what: string, post: () => Promise<unknown>) => {
    try {
      await post();
    } catch (error) {
      deps.log(`credentials ${what} not posted`, {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  if (decision.kind === "skip") {
    // No run will ever answer its replies or explains: skipped, so the reconciler doesn't ask
    // for a run for them again every sweep. A run for `verify-plan` (NIC-1284) leaves them be.
    if (job.requested !== "verify_plan") await skipPendingReplies(deps, runId, pullRequestId);
    await deps.runs.turnAwayRun(runId, "bot_or_fork");
    deps.log("not reviewed: a bot's or a fork's PR", { runId });
    return { turnedAway: true, why: "bot_or_fork" };
  }
  if (decision.kind === "missing" && posts === "none") {
    deps.log("replies not answered: the author has no credential stored", {
      runId,
      ...(userId === undefined ? {} : { personalUserId: userId }),
    });
    await deps.runs.turnAwayRun(runId, "conversation_credentials");
    return { turnedAway: true, why: "missing" };
  }
  // A run with a duty to answer replies and explains (`answersInstead`, NIC-1209) is turned away
  // here too: as a conversation-only run, the same decision would turn it away
  // (`conversation_credentials`). Once the author stores a credential, it's queued again.
  if (decision.kind === "missing") {
    deps.log("not reviewed: the author has no credential stored", {
      runId,
      ...(userId === undefined ? {} : { personalUserId: userId }),
    });
    // Posted first, so a run turned away has said why, as far as GitHub let it.
    const check =
      posts === "all"
        ? credentialsCheckRun(
            repoGate,
            pr.author,
            await commandHandle(deps, github),
            !pushReviews,
            pr.draft === true,
          )
        : undefined;
    if (check !== undefined) {
      await bestEffort("check run", () =>
        github.poster(runId, pull).completeCheckRun(pull, {
          headSha: pr.headSha,
          ...check,
          annotations: [],
          // A retry finds the run an earlier attempt created, instead of adding another.
          externalId: runId,
        }),
      );
    }
    await bestEffort("notice", () => notice(false));
    // A review command on a reviewed head: the head's review doesn't wait on credentials, so it
    // decides nothing for the PR's wait (`credentials_reviewed_head`).
    if (posts === "comment") {
      await deps.runs.turnAwayRun(runId, "credentials_reviewed_head");
    } else {
      // Kept so the run queued once the author stores a credential is this one again: a `full
      // review` stays full, and a command or label still runs on a paused PR.
      await deps.runs.turnAwayRun(runId, "credentials_required", {
        ...(job.kind === undefined ? {} : { kind: job.kind }),
        ...(job.requested === undefined ? {} : { requested: job.requested }),
        ...(job.actor === undefined ? {} : { actor: job.actor }),
      });
    }
    return { turnedAway: true, why: "missing" };
  }
  if (decision.notice && unknown !== true) {
    deps.log("the author has no credential stored: reviewed on the shared providers", {
      runId,
      ...(userId === undefined ? {} : { personalUserId: userId }),
    });
    await bestEffort("notice", () => notice(true));
  }
  if (decision.personal.length === 0 || userId === undefined) {
    return { turnedAway: false, person: undefined, legacy: false };
  }
  // Only the providers the author stored, in the reviewer's order (`personalChainOf`'s).
  const chosen = await notCoolingDown(deps, runId, {
    userId,
    providers: personalChainForRole(chain, decision.personal, "reviewer").map((p) => p.id),
    waitWhenLimited: decision.waitWhenLimited,
    // `whenLimited: "wait"`: a limit waits on the one provider, as `personalChainOf` says. Not
    // when the lookup failed: which of theirs is first isn't known, so every one is tried.
    ...(accessPolicy(chain).whenLimited === "wait" && unknown !== true
      ? { stayWhenLimited: true as const }
      : {}),
    // `whenLimited: "shared"`: a limit goes to the shared providers at once, never the next
    // personal one, as `personalChainOf` says. Also when the lookup failed.
    ...(accessPolicy(chain).whenLimited === "shared" ? { moveOnWhenLimited: true as const } : {}),
  });
  // Under "wait", also of the providers the verifier may stay on (`verifierPerson`).
  const further =
    chosen === undefined || unknown === true
      ? {}
      : await furtherAccounts(deps, runId, userId, [
          ...new Set([
            ...chosen.providers,
            ...(chosen.stayWhenLimited === true ? (stored ?? []) : []),
          ]),
        ]);
  const person = chosen === undefined ? undefined : withExtraTries(chosen, further);
  return {
    turnedAway: false,
    person,
    legacy: false,
    ...(unknown === true && decision.waitWhenLimited ? { unchecked: true as const } : {}),
    // Under "wait", the verifier stays on its own role's provider among these.
    ...(person?.stayWhenLimited === true && stored !== undefined ? { stored } : {}),
    ...(person?.stayWhenLimited === true && Object.keys(further).length > 0
      ? { furtherAccounts: further }
      : {}),
  };
}

/** Replies and explains taken at most per pass, when a skipped PR's are marked skipped. */
const SKIP_BATCH = 100;

/**
 * Marks every pending reply and explain on the PR skipped (a bot's or a fork's, which the gate
 * never reviews). Best effort: one left pending is asked for again, and skipped then.
 */
async function skipPendingReplies(
  deps: ControlDeps,
  runId: string,
  pullRequestId: string,
): Promise<void> {
  const { replies } = deps;
  if (replies === undefined) return;
  try {
    for (const what of ["reply", "explain"] as const) {
      // `take` marks older replies on a finding skipped, and gives each finding's latest. One
      // another run took is that run's to answer.
      for (let pass = 0; pass < 10; pass += 1) {
        const pending = await replies.take({ pullRequestId, runId }, SKIP_BATCH, what);
        if (pending.length === 0) break;
        await replies.finish(
          pending.map((reply) => reply.id),
          "skipped",
        );
        deps.log("replies skipped: a bot's or a fork's PR", { runId, count: pending.length, what });
        if (pending.length < SKIP_BATCH) break;
      }
    }
  } catch (error) {
    deps.log("replies not skipped", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Whether the gate posted the PR a credentials notice (`credentialsNoticeKey`) that doesn't say
 * yet that it was reviewed on the author's credentials. When that can't be read, taken as yes:
 * the post step then finds out, as it would without the record.
 */
async function credentialsNoticePosted(
  deps: ControlDeps,
  runId: string,
  repo: string,
  prNumber: number,
): Promise<boolean> {
  try {
    const text = await deps.store.getText(credentialsNoticeKey(repo, prNumber));
    if (text === undefined) return false;
    // Once it says the PR was reviewed on the author's credentials, there's nothing to edit.
    const record: unknown = JSON.parse(text);
    return !(typeof record === "object" && record !== null && "done" in record);
  } catch (error) {
    deps.log("credentials notice record not read", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/** The dashboard's origin, for the notice's link; undefined without one or when it can't be read. */
async function dashboardOrigin(deps: ControlDeps, runId: string): Promise<string | undefined> {
  try {
    return await deps.dashboardUrl?.();
  } catch (error) {
    deps.log("dashboard URL not read: the notice has no link", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * What this run does, by the repo's `review` config at the base (`reviewGate`, NIC-1077), read
 * before anything is cloned:
 *
 * - `review`: the usual run. With `review.label_once`, the label comes off as it starts.
 * - `skip`: nothing, the run turned away (NIC-1221). One that waits for a trigger says so in its
 *   check run; one that isn't a trigger at all (a label that isn't the review label) posts
 *   nothing.
 * - `conversation`: a run for replies or `explain` while the code waits for a trigger. It judges
 *   and explains, but reviews no code and doesn't move the PR's last reviewed head, so the new
 *   commits stay unreviewed. The check run says it waits, as a push's would. A run started
 *   beside another run on the head (`conversationOnly`, NIC-1209) is one too, without a check
 *   run: the other run has the head's.
 *
 * - `decide`: a run for replies whose code would wait for a trigger, or for CI (NIC-2379), on a
 *   head reviewed with the same diff (`reviewed`, NIC-2370). Nothing waits there: it answers and
 *   decides again, as a claims-only recheck does, reviewing no code. One for `explain` only
 *   answers, with no check run. A full review that waits for CI on the head still waits.
 *
 * The approval gate's own full review is turned away too when its head was fully reviewed since it
 * was queued (`gateReviewDone`, NIC-1738), or only answers when it has that duty.
 *
 * Without a way to read the config (the CLI), every run reviews.
 */
async function triggered(
  deps: ControlDeps,
  github: RunGitHub,
  queued: WorkflowJob,
  target: ReturnType<typeof jobTarget>,
  pr: PullRequest,
  run: RunRecord & { executionArn: string },
  reviewedBefore: boolean,
  /**
   * Shows the run's check run in progress, once its trigger and the wait for CI let it review
   * (NIC-1755).
   */
  showInProgress?: (
    gate: Pick<RepoConfig["gate"], "check_run">,
    invalidConfig?: string,
  ) => Promise<void>,
  /** Shows it from the start (NIC-2363): the head's passing result was of another diff. */
  startInProgress = false,
  /** The head is the PR's last reviewed one, and its review was of the diff the PR has now. */
  reviewed = false,
): Promise<{
  mode: "review" | "decide" | "conversation" | "skip";
  notices?: string[];
  /** The repo's `gate` at the base, for the access gate's check run. */
  gate: RepoConfig["gate"];
  /**
   * For a run that reviews: whether the author's next push would start a review too, once this
   * one's label came off (`label_once`). Not with `on_push: manual` after a review, nor while
   * automatic reviews are paused. The access gate's notice tells the author to push only then.
   */
  pushReviews?: boolean;
  /**
   * For a run that reviews: the job its trigger let through. A push that carried a label from
   * the runs it superseded (NIC-1204) is that label's run: a run the access gate turns away is
   * queued again as it, by whoever added the label.
   */
  gated?: WorkflowJob;
}> {
  const { runId, executionArn } = run;
  let job = queued;
  const configAt = async (sha: string) => github.reader.fileAt?.(target, sha, REPO_CONFIG_PATH);
  const configText = await configAt(pr.baseSha);
  let config: RepoConfig;
  try {
    config = parseRepoConfigYaml(configText);
  } catch (error) {
    // The run fails, and its check run says why (NIC-2112), so it has to have one: `required`, as
    // when `gate.check_run` can't be read. Not beside another run, which has the head's.
    if (showInProgress !== undefined && job.conversationOnly !== true) {
      const why = await invalidBaseConfigSummary(configText, () => configAt(pr.headSha));
      await showInProgress({ check_run: "required" }, why);
    }
    throw error;
  }
  const { gate: repoGate } = config;
  const review = settingsForTarget(config.review, pr.baseRef);
  // Beside another run on the head (NIC-1209): it only answers, so it neither reviews nor waits
  // for CI, and leaves the head's check run to that run.
  if (job.conversationOnly === true) {
    deps.log("not triggered", { runId, reason: "answering beside a run on the head" });
    return { mode: "conversation", gate: repoGate };
  }
  if (github.reader.fileAt === undefined) {
    await showInProgress?.(repoGate);
    return { mode: "review", gate: repoGate };
  }
  if (startInProgress) await showInProgress?.(repoGate);
  const conversation = job.requested === "replies" || job.requested === "explain";
  const pull = { owner: target.owner, repo: target.repo, pull: target.number };
  // A finished check is about the head, not a PR event: on a PR that isn't open, is a draft or
  // carries the skip label, it starts nothing (the gateway checks those for PR events). On a draft,
  // it still resumes a review someone asked for, which waited for these checks (NIC-2113).
  const asked = job.requested === "review" || job.requested === "full_review";
  if (
    job.kind === "pr_checks" &&
    (pr.state !== "open" || (pr.draft === true && !asked) || (pr.labels ?? []).includes(SKIP_LABEL))
  ) {
    // Turned away, not superseded: nothing newer stopped it (NIC-1221).
    await deps.runs.turnAwayRun(runId, "not_a_trigger");
    deps.log("not triggered", { runId, reason: "the PR isn't one to review" });
    return { mode: "skip", gate: repoGate };
  }
  // Before its trigger and the wait for CI, whose check runs would replace the full review's.
  if (await gateReviewDone(deps, github.reader, target, job, run, pr)) {
    // Its own wait for CI is over, or each check that finishes would start it again. One that
    // also holds a review someone asked for stays, for that review's run.
    const wait = await deps.checksWaits?.get(job.repo, job.prNumber);
    if (
      wait?.headSha === pr.headSha &&
      wait.request?.command === undefined &&
      (wait.request?.labels ?? []).length === 0
    ) {
      await deps.checksWaits?.clear(job.repo, job.prNumber);
    }
    const answers = await answersInstead(deps, job, executionArn);
    if (!answers) await deps.runs.turnAwayRun(runId, "full_review_done");
    deps.log("not triggered", { runId, reason: "the head has its full review", answers });
    return { mode: answers ? "conversation" : "skip", gate: repoGate };
  }
  // A review someone asked for starts the automatic-review count over, including when it then
  // waits for CI. The head is remembered so the run CI releases can be left out of the count
  // without also dropping reviews that finished while it waited. A verify run's decision
  // (NIC-1396) isn't anyone asking: it doesn't start the count over, nor take the excluded run's
  // place below. It reviews no code, so the count leaves it out (`automaticReviews`). The same
  // goes for an override's (NIC-2197).
  if (
    (job.requested === "review" || job.requested === "full_review") &&
    job.verifySettled !== true &&
    job.overrideDecision !== true
  ) {
    await deps.runs.armRequestedReview(job.repo, job.prNumber, pr.headSha);
  }
  let armedHead = await deps.runs.requestedReviewHead(job.repo, job.prNumber);
  if (armedHead !== undefined && armedHead !== pr.headSha) {
    await deps.runs.forgetRequestedReview(job.repo, job.prNumber);
    armedHead = undefined;
  }
  const automaticReviews = await deps.runs.automaticReviews(job.repo, job.prNumber);
  // A credentials wait whose label came off is gated as a push once the trigger changed, and a
  // push doesn't review a paused PR. The dispatcher's `pausedPr` is as the PR was then: it may
  // have been paused or resumed since, so it's read again here.
  if (job.labelGone === true) {
    const paused = await deps.runs.paused(job.repo, job.prNumber);
    if (paused !== (job.pausedPr === true)) {
      const fresh: WorkflowJob = { ...job };
      if (paused) fresh.pausedPr = true;
      else delete fresh.pausedPr;
      job = fresh;
    }
  }
  const labels = { labels: pr.labels ?? [] };
  let gate: GateDecision = (await fromOwnBot(github, job))
    ? { review: false, reason: "LGTMoose's own bot", waiting: false }
    : reviewGate(review, job, labels, reviewedBefore, automaticReviews);
  // Labels a push carried from the runs it superseded (NIC-1204), newest first: if the push's
  // own trigger turns it away, it's the first of them whose label run's gate lets it through,
  // with a label run's gate and nothing more. The label must still be on the PR (taking it off
  // called the review off), `label_once` still takes it off, and a label that isn't the review
  // label starts nothing.
  for (const carried of gate.review ? [] : (queued.carriedLabels ?? [])) {
    const labelRun: WorkflowJob = {
      ...queued,
      kind: "pr_labeled",
      label: carried.label,
      actor: carried.actor,
    };
    delete labelRun.carriedLabels;
    delete labelRun.botActor;
    delete labelRun.requested;
    // A real label run, gated as one: not the credentials wait it was carried by.
    delete labelRun.labelGone;
    delete labelRun.pausedPr;
    const asLabel = reviewGate(review, labelRun, labels, reviewedBefore, automaticReviews);
    if (asLabel.review) {
      job = labelRun;
      gate = asLabel;
      deps.log("carrying a requested review", { runId, origin: "label" });
      break;
    }
  }
  // A credentials wait whose label came off, let through as the push it stands for (the trigger
  // changed): from here on it's that push, so turned away again it waits as one.
  if (gate.review && job.labelGone === true) {
    const push: WorkflowJob = { ...job, kind: "pr_updated" };
    delete push.labelGone;
    delete push.pausedPr;
    job = push;
  }
  // A run for replies or `explain`, not one let through as a label's.
  const answersReviewed = reviewed && (job.requested === "replies" || job.requested === "explain");
  // Its trigger says the review may start: it may still wait for the head's CI (NIC-1078).
  const ci = gate.review
    ? await waitForChecks(deps, github, job, target, pr, runId, config, answersReviewed)
    : undefined;
  if (gate.review && ci?.wait !== true) {
    // Its check run shows in progress from here (NIC-1755). A run that waits for CI writes the
    // wait's check run instead, as before.
    await showInProgress?.(repoGate);
    const fulfillsRequest =
      ((job.requested === "review" || job.requested === "full_review") &&
        job.verifySettled !== true &&
        job.overrideDecision !== true) ||
      (job.kind === "pr_checks" && armedHead === pr.headSha);
    if (fulfillsRequest) {
      // Leaves this run out of the count. A push on the same commit does not: that is another review.
      await deps.runs.noteRequestedRun(job.repo, job.prNumber, runId);
    }
    if (gate.removeLabel !== undefined) {
      try {
        await github.poster(runId, pull).labels(pull).removePrLabel(gate.removeLabel);
      } catch (error) {
        // The review goes ahead; the label comes off next time.
        deps.log("trigger label not removed", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const removed = gate.removeLabel;
    const left =
      removed === undefined
        ? labels
        : { labels: labels.labels.filter((name) => name.toLowerCase() !== removed.toLowerCase()) };
    const pushReviews = reviewGate(
      review,
      { kind: "pr_updated", actor: pr.author },
      left,
      reviewedBefore,
      automaticReviews,
    ).review;
    return ci?.notice === undefined
      ? { mode: "review", gate: repoGate, pushReviews, gated: job }
      : { mode: "review", notices: [ci.notice], gate: repoGate, pushReviews, gated: job };
  }
  if (answersReviewed && (gate.review ? ci?.nothingWaits === true : gate.waiting)) {
    deps.log("not triggered", { runId, reason: "the head is reviewed: nothing waits" });
    return { mode: job.requested === "replies" ? "decide" : "conversation", gate: repoGate };
  }
  // A run with a duty to answer replies and explains (`answersInstead`) answers them when it
  // can't review: as a conversation-only run, which reviews no code and moves nothing.
  const answers = conversation || (await answersInstead(deps, queued, executionArn));
  const waitMode = answers ? "conversation" : "skip";
  // Turned away by its gate, not superseded (NIC-1221): waiting for CI, waiting for a trigger
  // (also waiting for a `review` command on a paused PR, which its check run says), or an event
  // that isn't one.
  if (!answers) {
    let reason: TurnedAwayReason = "not_a_trigger";
    if (gate.review) reason = "checks";
    else if (gate.waiting) reason = "trigger";
    await deps.runs.turnAwayRun(runId, reason);
  }
  if (gate.review) {
    // Waits for CI: `waitForChecks` posted its check run when it had something new to say.
    deps.log("not triggered", { runId, reason: "waiting for CI", conversation });
    return { mode: waitMode, gate: repoGate };
  }
  deps.log("not triggered", { runId, reason: gate.reason, waiting: gate.waiting, conversation });
  if (!gate.waiting) return { mode: waitMode, gate: repoGate };
  // Its wait for CI was for a review on another target: over, or each check would start it again.
  if (review.skippedTarget !== undefined && job.kind === "pr_checks") {
    await deps.checksWaits?.clear(job.repo, job.prNumber);
  }
  const check = waitingCheckRun(
    review,
    config.gate,
    await commandHandle(deps, github),
    reviewedBefore,
    automaticReviews,
    gate.paused === true,
    run.lastReviewedSha !== pr.headSha && !startInProgress,
    job.labelGone !== true,
  );
  if (check !== undefined) {
    await github.poster(runId, pull).completeCheckRun(pull, {
      headSha: pr.headSha,
      ...check,
      annotations: [],
      // A retry finds the run an earlier attempt created, instead of adding another.
      externalId: runId,
    });
  }
  return { mode: waitMode, gate: repoGate };
}

/**
 * Whether a run turned away before it takes the PR's replies and explains answers them instead,
 * as a conversation-only run: it took over a run for them (`answersConversation`, NIC-1204), or
 * a run for them was a duplicate of it while it prepared (`carriesConversation`, NIC-1209).
 * Every turn-away before the take asks this (the trigger, the spend-cap probe), and goes on as a
 * conversation-only run when one may. The access gate needn't: its decision doesn't depend on
 * what the run does, so a conversation-only run would be turned away by it all the same.
 */
async function answersInstead(
  deps: ControlDeps,
  job: WorkflowJob,
  executionArn: string,
): Promise<boolean> {
  if (job.answersConversation === true) return true;
  return (await deps.runs.carriesConversation?.(executionArn)) === true;
}

/**
 * Why a run for `verify-plan` (NIC-1284) makes no plan, said on the PR, so the command's 👍 isn't
 * the last word. Best effort: a failure is logged.
 */
async function planNotMade(
  deps: ControlDeps,
  github: Awaited<ReturnType<ControlDeps["github"]>>,
  target: ReturnType<typeof jobTarget>,
  headSha: string,
  runId: string,
  why: string,
): Promise<void> {
  try {
    await github.conversation?.comment(
      target,
      `${verifyPlanNotMade(headSha, why)}\n\n${JUDGE_REPLY_MARKER}`,
    );
  } catch (error) {
    deps.log("why no verification plan was made: not posted", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Permissions that let a person's review command start a review without waiting for CI. */
const SKIPS_CI_WAIT: ReadonlySet<string> = new Set(["admin", "maintain", "write"]);

/**
 * The wait for CI (`review.wait_for_checks`, NIC-1078), once the trigger says the review may
 * start. `wait` when the head's checks haven't all passed: the PR is recorded as waiting on this
 * head (so a check finishing on it asks for a run again) and its check run says what it waits
 * for, unless it already said the same. A review that starts clears the wait; one that starts
 * because the wait timed out gets a `notice` for its summary.
 *
 * A person's `review` or `full review` from someone with write access, by GitHub's
 * collaborators API, starts the review now. The PR's author without write access, or a trusted
 * bot, waits like a push. A run for replies or `explain` waits too: it only judges and explains.
 * With `answersReviewed`, one on a head reviewed with the same diff, `nothingWaits` (NIC-2379): no
 * wait is recorded or shown, unless a full review or a base change waits there already.
 */
async function waitForChecks(
  deps: ControlDeps,
  github: RunGitHub,
  job: WorkflowJob,
  target: ReturnType<typeof jobTarget>,
  pr: PullRequest,
  runId: string,
  config: ReturnType<typeof parseRepoConfigYaml>,
  answersReviewed: boolean,
): Promise<{ wait: boolean; notice?: string; nothingWaits?: true }> {
  const waits = deps.checksWaits;
  const { reader } = github;
  const setting = config.review.wait_for_checks;
  const clear = async () => {
    await waits?.clear(job.repo, job.prNumber);
    return { wait: false };
  };
  if (setting === "off" || waits === undefined || reader.checksAt === undefined) return clear();
  // A claims-only recheck (NIC-1206) reviews no code on a head that was reviewed: no wait, and no
  // waiting check run over the head's own. The PR's wait is left as it is, not cleared: it may
  // hold a request (a full review waiting for CI, NIC-1204) that this run doesn't do.
  if (job.claimsOnly === true) return { wait: false };
  if (job.requested === "review" || job.requested === "full_review") {
    const permission = github.permission;
    const actor = job.actor;
    if (actor !== undefined && permission !== undefined) {
      try {
        if (SKIPS_CI_WAIT.has(await permission(target, actor))) {
          deps.log("CI wait skipped by a review command", { runId });
          return clear();
        }
      } catch (error) {
        // Unread: the command waits for CI like a push, rather than skip it on a guess.
        deps.log("permission unread, the review waits for CI", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  const required =
    setting === "required" && reader.requiredChecks !== undefined
      ? await reader.requiredChecks(target, requiredChecksBranch(pr))
      : undefined;
  const wanted = checksToWaitFor(setting, required);
  if (wanted === undefined) return clear();
  const state = checksState(wanted, await reader.checksAt(target, pr.headSha));
  const now = new Date();
  const before = await waits.get(job.repo, job.prNumber);
  const since = before?.headSha === pr.headSha ? before.since : now;
  const decision = checksGate({ settings: config.review, checks: state, since, now });
  if (decision.review) {
    await waits.clear(job.repo, job.prNumber);
    if (decision.timedOut === undefined) return { wait: false };
    deps.log("CI wait timed out", { runId, pending: decision.timedOut.pending.length });
    return { wait: false, notice: timedOutNotice(decision.timedOut) };
  }
  const held = before?.headSha === pr.headSha ? before.request : undefined;
  if (answersReviewed && !waitsOnReviewedHead(held)) return { wait: true, nothingWaits: true };
  const said = waitState(decision.checks);
  // A review someone asked for waits with it, for a push that supersedes the wait (NIC-1204).
  // The review that waits, not a run for replies' duty: this run answers those now (NIC-1204).
  // The full review the approval gate waits for waits with it too, for the run once CI passes
  // at this head (NIC-1684); a push doesn't carry it on (`combine`).
  const own = withoutConversation(carriedOf(job));
  // So does a base change (NIC-2363): the head was reviewed, with another diff.
  const asked: Carried = {
    ...own,
    ...(job.fullForApproval === true ? { fullForApproval: true as const } : {}),
    ...(job.baseChanged === true ? { baseChanged: true as const } : {}),
  };
  const previous = await waits.wait(
    job.repo,
    job.prNumber,
    pr.headSha,
    said,
    now,
    asksFor(asked) ? asked : undefined,
  );
  deps.log("waiting for CI", {
    runId,
    failed: decision.checks.failed.length,
    pending: decision.checks.pending.length,
  });
  if (previous?.state === said) return { wait: true };
  const check = waitingForChecksRun(
    config.review,
    config.gate,
    await commandHandle(deps, github),
    decision.checks,
  );
  if (check !== undefined) {
    const pull = { owner: target.owner, repo: target.repo, pull: target.number };
    await github.poster(runId, pull).completeCheckRun(pull, {
      headSha: pr.headSha,
      ...check,
      annotations: [],
      externalId: runId,
    });
  }
  return { wait: true };
}

/** Why a claim a recheck build left out can't be taken at this head, whatever runs next. */
const SETTLED_BLOCKERS: ReadonlySet<string> = new Set([
  "nit",
  "unplaced",
  "no_related_change",
  "commit_not_in_history",
]);

/**
 * The fix claims a recheck build read and left out for a reason that holds at this head
 * (NIC-1206): a nit whose line is there, a finding it can't place (its file left the PR, say), no
 * change since it was raised that could hold a fix, or a protected claim whose commit is known to
 * be gone from head's history (a force-push took it). Not one whose history couldn't be read
 * (`historyUnread`), one already checked here, or one left for another reason (a reply waiting,
 * the limit, an unreadable change). Each as the build saw it, so a claim made since stays.
 */
export function settledClaims(
  build: {
    records: readonly FindingRecord[];
    blockers: ReadonlyMap<string, FindingBlocker>;
    historyUnread: ReadonlySet<string>;
  },
  headSha: string,
): { findingId: string; fixClaimedAt: string }[] {
  return build.records.flatMap((record) => {
    const blocker = build.blockers.get(record.id);
    const why =
      blocker?.reason === "not_rechecked" || blocker?.reason === "claim_unverifiable"
        ? blocker.detail
        : blocker?.reason;
    return record.fixClaimedAt === undefined ||
      record.fixClaimCheckedSha === headSha ||
      build.historyUnread.has(record.id) ||
      why === undefined ||
      !SETTLED_BLOCKERS.has(why)
      ? []
      : [{ findingId: record.id, fixClaimedAt: record.fixClaimedAt }];
  });
}

/**
 * What a job does once the PR's base may have changed at a reviewed head (NIC-2363). Undefined
 * when there's nothing to do.
 *
 * - The diff changed: a base change, or marking ready a PR whose base changed while it was a draft,
 *   is reviewed and gated as a push is, not only decided again.
 * - It didn't, after a base change: nothing, unless a review of the PR's last reviewed head that
 *   someone asked for came with it, or
 *   something it stopped or that ended before it (`unsettled`) left the head without its result.
 *   Then the head's decision is made again, with no review batches.
 */
function afterBaseChange(
  job: WorkflowJob,
  diffChanged: boolean,
  unsettled: boolean,
  /** The head is the PR's last reviewed one: no force-push went back to it. */
  lastReviewedHead: boolean,
): WorkflowJob | undefined {
  const decidesAgain = job.verifySettled === true && job.requested === "review";
  if (diffChanged) {
    if (job.baseChanged !== true && job.kind !== "pr_ready") return job;
    const push = { ...job };
    // Nobody asked for this review: the dispatcher made it one that decides again.
    if (decidesAgain) delete push.requested;
    delete push.claimsOnly;
    delete push.verifySettled;
    return push;
  }
  if (job.baseChanged !== true || decidesAgain || job.requested === "full_review") return job;
  if (job.requested === "review" && lastReviewedHead) return { ...job, claimsOnly: true };
  if (!unsettled) {
    // It may have taken over a run's duty to answer replies: it only does that.
    if (job.answersConversation !== true) return undefined;
    return { ...job, requested: "replies", conversationOnly: true };
  }
  return { ...job, requested: "review", claimsOnly: true, verifySettled: true };
}

/**
 * The prepare step: records the run, clones the PR, plans it and writes each batch's input, the
 * checkout archive and the prepared review to the artifact bucket. It runs once per execution.
 * A run it ends (superseded or turned away) closes the check run it started (NIC-1755), and
 * keeps nothing reserved: it dispatches nothing (NIC-2475).
 */
export async function prepare(
  deps: ControlDeps,
  job: WorkflowJob,
  executionArn: string,
  settings: PrepareSettings,
): Promise<PrepareOutput> {
  let output = await prepareRun(deps, job, executionArn, settings);
  if ("because" in output) {
    // What the plan showed: prepared again from the start, as a retry of this step is.
    output = await prepareRun(deps, job, executionArn, settings, output);
    if ("because" in output) throw new Error("A run that reads everything started over.");
  }
  if (output.superseded) {
    await deps.spend?.store.release(output.runId);
    await endCheckRun(deps, { runId: output.runId }, "not_reviewed");
  }
  return output;
}

async function prepareRun(
  deps: ControlDeps,
  job: WorkflowJob,
  executionArn: string,
  settings: PrepareSettings,
  /** Why this run reads everything after all, once a first try found it (`ReviewJob.restOnly`). */
  startOver?: StartOver,
): Promise<PrepareOutput | StartOver> {
  let target = jobTarget(job);
  const github = await deps.github(job.installationId);
  const pr = await github.reader.pull(target);
  // A push to a draft starts nothing, so no other execution reviews a head newer than the job's: a
  // review someone asked for takes it (NIC-2154). Not one resumed after its wait for CI, which was
  // for its own head, nor one that only decides again on a reviewed head: an `override` or a verify
  // run never starts a review of commits nobody asked about.
  if (
    pr.draft === true &&
    (job.requested === "review" || job.requested === "full_review") &&
    job.kind !== "pr_checks" &&
    job.claimsOnly !== true &&
    job.verifySettled !== true
  ) {
    job = { ...job, headSha: pr.headSha };
  }
  const run = await deps.runs.startRun({
    installationId: job.installationId,
    repo: job.repo,
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    number: job.prNumber,
    author: pr.author,
    ...(pr.authorId === undefined ? {} : { authorId: pr.authorId }),
    headSha: job.headSha ?? pr.headSha,
    baseSha: pr.baseSha,
    executionArn,
    ...(job.eventAt === undefined ? {} : { eventAt: new Date(job.eventAt) }),
  });
  // What the run reads and writes from here on goes by the name its PR is recorded under.
  job = { ...job, repo: underName(job.repo, run.repo) };
  target = jobTarget(job);
  if (job.headSha !== undefined && job.headSha !== pr.headSha) {
    // A newer push has its own execution; this one reviews nothing.
    if (job.requested === "verify_plan") {
      await planNotMade(
        deps,
        github,
        target,
        job.headSha,
        run.runId,
        `the pull request moved on to ${inline(pr.headSha.slice(0, 7))}. Ask again there`,
      );
    }
    await deps.runs.supersedeRun(run.runId);
    deps.log("superseded", { runId: run.runId, queued: job.headSha, head: pr.headSha });
    return { runId: run.runId, superseded: true, batches: [] };
  }

  const lastReviewed = run.lastReviewedSha;
  const earlier = await deps.runs.headReview?.(run.pullRequestId, pr.headSha);
  // At a reviewed head, the PR's diff changes only with its base (NIC-2363).
  const diffChanged =
    earlier === undefined
      ? job.baseChanged === true
      : !(await sameDiff(deps, github.reader, target, earlier, pr));
  const rebased = afterBaseChange(
    job,
    diffChanged,
    earlier?.unsettled === true,
    lastReviewed === pr.headSha,
  );
  if (job.baseChanged === true && !diffChanged) {
    // It may have waited for CI on another base, since changed back.
    const wait = await deps.checksWaits?.get(job.repo, job.prNumber);
    if (wait?.headSha === pr.headSha && wait.request?.command === undefined) {
      await deps.checksWaits?.clear(job.repo, job.prNumber);
    }
  }
  // Only for closing the priority queue's check run.
  if (!diffChanged && deps.runs.headLeftByQueue !== undefined) {
    await noteSameDiff(deps, run.runId, pr.headSha);
  }
  if (rebased === undefined) {
    await deps.runs.turnAwayRun(run.runId, "not_a_trigger");
    deps.log("the base changed, not the diff: nothing to review", { runId: run.runId });
    return { runId: run.runId, superseded: true, batches: [] };
  }
  job = rebased;
  // A changed diff nobody asked to review waits while automatic reviews are paused (NIC-2373). Read
  // here: the PR may have been paused or resumed since the job was queued. A run for replies or an
  // `explain` only answers there. A label runs, as ever, and so does a head's first review, which
  // was queued before the pause.
  if (
    diffChanged &&
    (earlier !== undefined || lastReviewed === pr.headSha) &&
    (job.requested === undefined || job.requested === "replies" || job.requested === "explain") &&
    job.kind !== "pr_labeled" &&
    (await deps.runs.paused(job.repo, job.prNumber))
  ) {
    job = { ...job, pausedPr: true };
  }
  // A verify run's decision (NIC-1396) that took over a full review a push carried is that
  // review. Otherwise it decides again only on a head that was reviewed: on one that wasn't, the
  // head's review counts the verify findings when it posts.
  if (job.verifySettled === true && job.requested !== "review") {
    const asked = { ...job };
    delete asked.verifySettled;
    job = asked;
  }
  if (job.verifySettled === true && lastReviewed !== pr.headSha) {
    await deps.runs.turnAwayRun(run.runId, "not_a_trigger");
    deps.log("verify decision not made: the head isn't reviewed", { runId: run.runId });
    return { runId: run.runId, superseded: true, batches: [] };
  }
  // An override's (NIC-2196) is only for the last reviewed head too: a force-push may have moved the
  // PR since it was asked for. On another head, it would be a review nobody asked for (NIC-2199).
  if (job.overrideDecision === true && lastReviewed !== pr.headSha) {
    await deps.runs.turnAwayRun(run.runId, "not_a_trigger");
    deps.log("override not decided: the head isn't the last one reviewed", { runId: run.runId });
    return { runId: run.runId, superseded: true, batches: [] };
  }
  // A claims-only recheck (NIC-1206) is a `review` of a reviewed head: on another head, it's the
  // review it was asked as, and carrying a full review (NIC-1204), it's that full review.
  if (job.claimsOnly === true && (lastReviewed !== pr.headSha || job.requested !== "review")) {
    const asked = { ...job };
    delete asked.claimsOnly;
    job = asked;
  }
  // A run for `verify-plan` (NIC-1284) only answers, however it was started: it reviews no code,
  // waits for no CI and posts no check run.
  // It takes no replies or explains: those are left to the runs that answer them.
  const planAsked = job.requested === "verify_plan";
  if (planAsked && job.conversationOnly !== true) job = { ...job, conversationOnly: true };
  // On a draft, a reply or an `explain` never reviews commits nobody asked about (NIC-2113): on a
  // ready PR it's gated as a push, but a draft's pushes start nothing.
  if (
    pr.draft === true &&
    (job.requested === "replies" || job.requested === "explain") &&
    lastReviewed !== pr.headSha
  ) {
    job = { ...job, conversationOnly: true };
  }
  const noPlan = (why: string) =>
    planAsked ? planNotMade(deps, github, target, pr.headSha, run.runId, why) : Promise.resolve();
  // A bot's or a fork's PR the access gate skips: before its trigger, which could post a check
  // run asking for a label or a command that would never review it.
  if (skipsBotOrFork(settings.chain, pr)) {
    if (planAsked) {
      await noPlan("models don't run on a bot's or a fork's pull request here");
    } else {
      await skipPendingReplies(deps, run.runId, run.pullRequestId);
    }
    await deps.runs.turnAwayRun(run.runId, "bot_or_fork");
    deps.log("not reviewed: a bot's or a fork's PR", { runId: run.runId });
    return { runId: run.runId, superseded: true, batches: [] };
  }
  // A run that will write a decision for the head shows its check run in progress once it may
  // review (NIC-1755): not one that only answers, on a head already reviewed.
  const answersReviewedHead =
    (job.requested === "replies" || job.requested === "explain") && lastReviewed === pr.headSha;
  const checkPull = { owner: target.owner, repo: target.repo, pull: target.number };
  const showInProgress =
    planAsked || answersReviewedHead
      ? undefined
      : (gate: Pick<RepoConfig["gate"], "check_run">, invalidConfig?: string) =>
          startCheckRun(
            deps,
            github,
            run.runId,
            job.installationId,
            checkPull,
            pr.headSha,
            gate,
            invalidConfig,
            diffChanged,
          );
  const reviewedSameDiff = earlier !== undefined && !diffChanged && lastReviewed === pr.headSha;
  const {
    mode,
    notices,
    gate: repoGate,
    pushReviews,
    gated,
  } = await triggered(
    deps,
    github,
    job,
    target,
    pr,
    { ...run, executionArn },
    lastReviewed !== undefined,
    showInProgress,
    diffChanged && job.baseChanged === true,
    reviewedSameDiff,
  );
  if (mode === "skip") return { runId: run.runId, superseded: true, batches: [] };
  let conversationOnly = mode === "conversation";

  // The access gate, for a run its trigger let through: before the spend caps and the clone, so
  // a PR whose author stored no credential costs nothing.
  // A run for replies or `explain` on a head that was reviewed reviews no new code either. A
  // requested review of a reviewed head would replace its passing check run with one that
  // blocks the merge: turned away with the comment only.
  const reviewedHead = lastReviewed === pr.headSha;
  const answersOnly =
    conversationOnly ||
    ((job.requested === "replies" || job.requested === "explain") && reviewedHead);
  const askedAgain =
    (job.requested === "review" || job.requested === "full_review") && reviewedHead && !diffChanged;
  // A claims-only recheck (NIC-1206): `review` on a reviewed head with fix claims to check. Only
  // the claimed findings are rechecked (the recheck's `noSince` build), with no review batches;
  // post records what it found and makes the decision again. So does a run for replies there whose
  // code would wait for a trigger (NIC-2370) or for CI (NIC-2379), or with room under a spend cap
  // for a judge batch only (NIC-2380, below).
  let claimsOnly = (job.claimsOnly === true && !conversationOnly) || mode === "decide";
  // An override's decision (NIC-2197) lifts no spend cap, but needs no batch: past one, it's still
  // made. A tenant's budget turns it away when that's the cap found below, before the clone.
  const overrideOnly = claimsOnly && job.overrideDecision === true;
  let posts: "all" | "comment" | "none" = "all";
  if (answersOnly) posts = "none";
  else if (askedAgain) posts = "comment";
  const access = await gateOnCredentials(
    deps,
    github,
    target,
    pr,
    run.runId,
    settings,
    repoGate,
    posts,
    run.pullRequestId,
    // The job its trigger let through (a carried label's run, say): turned away, it's queued
    // again as that.
    gated ?? job,
    pushReviews !== false,
  );
  if (access.turnedAway) {
    // Worded from the gate's reason: only `missing` asks the author to store a credential.
    await noPlan(
      access.why === "bot_or_fork"
        ? "models don't run on a bot's or a fork's pull request here"
        : "the pull request's author hasn't stored the model credential this repository needs. Ask again once they have",
    );
    return { runId: run.runId, superseded: true, batches: [] };
  }

  // Kept with a run a limit turns away: one that only answers leaves a base change to be reviewed
  // (`baseInHand`, NIC-2390, NIC-2404).
  const askedFor = job.requested === undefined ? undefined : { requested: job.requested };
  const tenantTier = deps.multiTenant === false ? undefined : await deps.runs.tenantPlan?.();
  if (tenantTier !== undefined && tenantTier.plan !== "self_hosted") {
    const sizeLimits = resolveRepoSizeLimits(tenantTier.plan, tenantTier.limits);
    const sizeViolation = checkRepoSizeLimits(sizeLimits, {
      changedFiles: pr.changedFiles,
      changedLines: pr.changedLines,
      repoSizeKb: pr.repoSizeKb,
    });
    if (sizeViolation !== undefined) {
      const commentBody = freeTierSizeLimitCommentBody(tenantTier.plan, sizeViolation);
      await noPlan(commentBody);
      await deps.runs.turnAwayRun(run.runId, "size_limit", askedFor);
      const noticeKey = freeTierSizeNoticeKey(job.repo, job.prNumber);
      const noticeState = JSON.stringify({
        kind: sizeViolation.kind,
        limit: sizeViolation.limit,
        actual: sizeViolation.actual,
      });
      try {
        const existing = await deps.store.getText(noticeKey);
        if (existing !== noticeState) {
          const pullRef = { owner: target.owner, repo: target.repo, pull: target.number };
          const poster = github.poster(run.runId, pullRef);
          const edited = await poster.editMarkedComment(
            pullRef,
            FREE_TIER_SIZE_COMMENT_MARKER,
            commentBody,
          );
          if (edited === "none") {
            await poster.upsertSummaryComment(
              pullRef,
              commentBody,
              undefined,
              FREE_TIER_SIZE_COMMENT_MARKER,
            );
          }
          await deps.store.putText(noticeKey, noticeState);
        }
      } catch (error) {
        deps.log("free-tier size notice not posted", {
          runId: run.runId,
          capKind: sizeViolation.kind,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      deps.log(
        "free-tier size limit reached before model calls",
        buildFreeTierSizeBlockedEmf({
          runId: run.runId,
          plan: tenantTier.plan,
          violation: sizeViolation,
          now: new Date(),
        }),
      );
      return { runId: run.runId, superseded: true, batches: [] };
    }
  }

  const turnAwayCapped = () => deps.runs.turnAwayRun(run.runId, "spend_cap", askedFor);
  // Whether the head's last decision is out of date, for a run that decides again.
  const staleDecision = async () =>
    claimsOnly &&
    (await deps.runs.decisionStale?.(run.pullRequestId, pr.headSha, deps.shadow === true)) === true;
  const spendAt = new Date();
  const tenantBudgets: TenantBudgetCaps | undefined =
    deps.spend?.tenantBudgets === undefined ? undefined : await deps.spend.tenantBudgets();

  const notifyTenantBudgetOnce = async (cap: ReachedCap) => {
    const noticeKey = tenantBudgetNoticeKey(job.repo, job.prNumber);
    const windowState = JSON.stringify({
      kind: cap.kind,
      resetsAt: cap.resetsAt.toISOString(),
      limitUsd: cap.limitUsd ?? null,
      limitReviewUnits: cap.limitReviewUnits ?? null,
    });
    try {
      const existing = await deps.store.getText(noticeKey);
      if (existing === windowState) return;
      const body = tenantBudgetCommentBody(cap);
      const pullRef = { owner: target.owner, repo: target.repo, pull: target.number };
      const poster = github.poster(run.runId, pullRef);
      const edited = await poster.editMarkedComment(pullRef, TENANT_BUDGET_COMMENT_MARKER, body);
      if (edited === "none") {
        await poster.upsertSummaryComment(pullRef, body, undefined, TENANT_BUDGET_COMMENT_MARKER);
      }
      await deps.store.putText(noticeKey, windowState);
    } catch (error) {
      deps.log("tenant budget notice not posted", {
        runId: run.runId,
        cap: cap.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // Spend caps (NIC-1079, NIC-1552), for a run the trigger gate let through: a run it skipped
  // reserves nothing. A person's review command lifts the PR's own caps, when GitHub says they
  // have write access. Before the clone: a tenant daily/monthly budget halt or a cap stopping all
  // work ends here with zero model calls.
  const permission = github.permission;
  const liftPr =
    deps.spend === undefined
      ? false
      : await liftsPrCaps(
          job,
          permission === undefined ? undefined : (login) => permission(target, login),
          (message, fields) => deps.log(message, fields),
        );
  if (deps.spend !== undefined) {
    if (
      (tenantBudgets?.dailyReviewUnits !== undefined ||
        tenantBudgets?.monthlyReviewUnits !== undefined) &&
      deps.spend.tenantUsage !== undefined
    ) {
      const usage = await deps.spend.tenantUsage(spendAt);
      const unitCap = checkTenantReviewUnitsCap(tenantBudgets, usage, spendAt);
      if (unitCap !== undefined) {
        await noPlan(tenantBudgetCommentBody(unitCap));
        await turnAwayCapped();
        await notifyTenantBudgetOnce(unitCap);
        deps.log("tenant budget reached before model calls", {
          runId: run.runId,
          cap: unitCap.kind,
          resetsAt: unitCap.resetsAt.toISOString(),
        });
        return { runId: run.runId, superseded: true, batches: [] };
      }
    }
    const { budgets, store } = deps.spend;
    const prices = tierPrices(deps.spend);
    const snapshot = await store.snapshot(
      { repo: job.repo, prNumber: job.prNumber },
      spendAt,
      run.runId,
    );
    // A conversation-only run has judge and explainer batches only: probe with one of those. So is
    // a run for replies that decides again on a reviewed head (NIC-2370). A run for `verify-plan`
    // (NIC-1284) has the planner's batch only.
    const probeBatch = (answering: boolean): PlannedBatch => {
      if (planAsked) return { index: 0, kind: "plan", tier: VERIFY_PLANNER_TIER as Tier };
      return answering
        ? { index: 0, kind: "judge", tier: REPLY_JUDGE_TIER as Tier }
        : { index: 0, kind: "review", tier: "standard" };
    };
    const caps = capsFor(budgets, tenantBudgets);
    const others = await otherTenantsUsd(store, caps, spendAt);
    const probe = (answering: boolean) =>
      planSpend({
        caps,
        snapshot,
        otherTenantsUsd: others,
        override: liftPr,
        wanted: [probeBatch(answering)],
        prices,
        now: spendAt,
      }).cap;
    let cap = probe(conversationOnly || mode === "decide");
    // On a head reviewed with the same diff, a reply needs a judge batch only (NIC-2380): with no
    // room for a review's, the run answers and decides again, and reviews no code.
    if (
      cap !== undefined &&
      job.requested === "replies" &&
      reviewedSameDiff &&
      probe(true) === undefined
    ) {
      deps.log("spend capped: answering and deciding again", { runId: run.runId, cap: cap.kind });
      claimsOnly = true;
      cap = undefined;
    }
    if (cap !== undefined && isTenantBudgetCap(cap.kind)) {
      await noPlan(tenantBudgetCommentBody(cap));
      await turnAwayCapped();
      await notifyTenantBudgetOnce(cap);
      deps.log("tenant budget reached before model calls", {
        runId: run.runId,
        cap: cap.kind,
        resetsAt: cap.resetsAt.toISOString(),
      });
      return { runId: run.runId, superseded: true, batches: [] };
    }
    // A run for `verify-plan` (NIC-1284) has nothing to post but the plan: any cap stops it, and
    // it says so. An override's decision goes on: what was posted doesn't count the override. So
    // does a `review` that only decides again, when the decision is out of date (NIC-2407).
    if (
      cap !== undefined &&
      !overrideOnly &&
      (planAsked || (await quietlyCapped(store, run, job.requested, pr.headSha, cap))) &&
      !(job.requested === "review" && (await staleDecision()))
    ) {
      // With a duty to answer, it answers when a judge batch still fits (NIC-1209).
      if (
        !conversationOnly &&
        probe(true) === undefined &&
        (await answersInstead(deps, job, executionArn))
      ) {
        conversationOnly = true;
        claimsOnly = false;
        deps.log("spend capped: only answering", { runId: run.runId, cap: cap.kind });
      } else {
        await noPlan("a spend cap was reached");
        await turnAwayCapped();
        deps.log("spend capped, nothing new to post", { runId: run.runId, cap: cap.kind });
        return { runId: run.runId, superseded: true, batches: [] };
      }
    }
  }

  const keys = runKeys(run.runId);
  const person = access.person;
  // A full review someone asked for leaves earlier reviews out: every file is reviewed again,
  // as on a first review. So does the full review the approval gate waits for, which the
  // reconciler queues (NIC-1659). Duplicates of what earlier reviews posted are still dropped. A
  // conversation-only run reviews nothing, so it picks up no earlier run's batches.
  // Nor is it one that finishes an incomplete review (NIC-2568): that one's record alone counts.
  // A plain `review` finishes one a spend cap stopped (NIC-2581), and else picks it up as before.
  const reviews = job.fullForApproval !== true && !conversationOnly && !claimsOnly;
  const restOnly = reviews && job.restOnly === true && job.requested === "full_review";
  const pickup = reviews && job.requested === "review";
  // Its review skipped a file the config no longer does (NIC-2604): that review can't be finished
  // by other rules, but it was complete by its own, so only what nobody read is.
  const readSkipped =
    restOnly &&
    !diffChanged &&
    (await deps.runs.skippedUnread?.(run.pullRequestId, pr.headSha)) === true;
  const unfinished =
    (restOnly && !readSkipped) || pickup
      ? (startOver ?? (await unfinishedReview(deps, run, pr, pickup)))
      : undefined;
  const rest = unfinished === undefined || "because" in unfinished ? undefined : unfinished;
  if (unfinished !== undefined && "because" in unfinished) {
    startOver = unfinished;
    deps.log(pickup ? "no capped review to finish" : "the whole PR is reviewed again", {
      runId: run.runId,
      reason: unfinished.because,
    });
  }
  let full =
    rest === undefined &&
    !readSkipped &&
    (job.requested === "full_review" || job.fullForApproval === true);
  let [unposted, reviewed]: [UnpostedRun[], ReviewedBlob[]] =
    full || rest !== undefined
      ? [[], rest?.files ?? []]
      : await Promise.all([
          conversationOnly ? [] : resumableWork(deps, run.pullRequestId, run.runId),
          deps.runs.reviewedFiles(run.pullRequestId),
        ]);
  // What earlier reviews read, to leave out new nits on it (NIC-2365), also in the approval gate's
  // full review. Not in a full review someone asked for, nor when the last review wasn't on GitHub.
  let earlierReads = reviewed;
  if (job.requested === "full_review" || (deps.shadow !== true && run.reviewLive !== true)) {
    earlierReads = [];
  } else if (full || rest !== undefined) {
    earlierReads = await deps.runs.reviewedFiles(run.pullRequestId);
  }
  const work = await deps.workDir();
  try {
    const checkout = join(work.dir, "checkout");
    const repo = await deps.clone({
      url: deps.cloneUrl(target.owner, target.repo),
      dir: checkout,
      headSha: pr.headSha,
      // The commits files were last reviewed at, to compare their PR changes with.
      otherShas: [pr.baseSha, ...new Set(reviewed.map((file) => file.reviewedAt))],
      token: await github.token(),
    });
    // The approval gate's own review reads only the files that changes since the last full review
    // could affect, when that's enough (NIC-2610), each as if no review had. The rest is taken as
    // the reviews of this commit left it.
    const reads = !conversationOnly && !claimsOnly && earlierReads.length > 0;
    const forApproval = onlyForApproval(job) && !diffChanged && lastReviewed === pr.headSha;
    const readAgain =
      forApproval && reads ? await filesForApproval(deps, repo, run, pr) : undefined;
    if (readAgain !== undefined) {
      full = false;
      reviewed = earlierReads.filter((file) => !readAgain.has(file.path));
      await repo.fetchCommits(new Set(reviewed.map((file) => file.reviewedAt)));
    }
    // Only what was read by the rules on the base now (NIC-2594).
    const resumed =
      unposted.length === 0
        ? []
        : await sameRules(
            deps,
            repo,
            run,
            { pr, config: await baseConfig(repo, pr.baseSha, deps.defaultRulepacks) },
            unposted,
          ).then((kept) => kept.flatMap((earlier) => earlier.batches));
    const { learnings } = deps;
    // The replies this run claims to judge (NIC-1210). One another run took first is that run's
    // to answer, so none is answered twice; its finding is still left out of the recheck and its
    // thread hidden from the reviewer (`held`), as for one this run judges.
    // A run for `verify-plan` (NIC-1284) takes none: they're left to the runs that answer them.
    // The explains are taken with them. Recorded first (NIC-1288): from then on the dispatcher
    // answers a reply or explain that arrives beside this run, since it takes no more. Recorded
    // after, one that arrived between the take and the record would wait for the reconciler.
    const pull = { pullRequestId: run.pullRequestId, runId: run.runId };
    if (!planAsked) await deps.runs.takingReplies(run.runId);
    const replied = planAsked
      ? { pending: [], open: new Map<string, FindingRecord>(), held: new Set<string>() }
      : await takeReplies(deps, pull, settings);
    // A run for `verify-plan` (NIC-1284) takes no explains either.
    const explainsTaken = await takeExplains(
      deps.replies,
      pull,
      planAsked ? 0 : (settings.maxExplanations ?? 0),
    );
    // Carried findings the new commits may have fixed (NIC-1120). A reply the judge reads this
    // run already covers its finding. Chosen before the review is prepared, so the reviewer
    // isn't shown their comments (`hiddenThreads`, as for a claimed fix): "not raised again"
    // then means it looked at the code afresh. Numbered after the other batches, below. Should
    // the recheck not run after all (the caps leave it out, say), the review's prompts are built
    // again with those comments in.
    // A full review (NIC-1123) reads every file again, so it rechecks any open blocking or
    // should-fix finding, measured from when they were raised (`mode: "full"`). Without that,
    // its reviewer, not told to repeat our comments, stays silent on a fixed one, and it stays
    // open. A review that was going to be incremental but didn't come out so gets the same,
    // below.
    const canRecheck =
      !conversationOnly &&
      deps.findings.closeFixed !== undefined &&
      (full || lastReviewed !== undefined);
    // Why each finding a build considered and didn't take can't close yet (NIC-1202).
    const recheckFor = async (
      mode: RecheckMode,
      extra: { skipped?: ReadonlyMap<string, string> } = {},
    ) => {
      const blockers = new Map<string, FindingBlocker>();
      const historyUnread = new Set<string>();
      // A live run's post retires unanswered shadow findings (NIC-1141): not worth a recheck.
      // One someone answered stays, so the recheck can still close it.
      const records = (await deps.findings.trackedFindings(run.pullRequestId)).filter(
        (record) => deps.shadow === true || record.unpostedShadow !== true,
      );
      const job = await recheckJob({
        repo,
        records,
        skip: new Set(repliedFindings(replied)),
        sinceSha: lastReviewed,
        headSha: pr.headSha,
        baseSha: pr.baseSha,
        index: 0,
        mode,
        reviewedFiles: reviewed,
        ...(extra.skipped === undefined ? {} : { skipped: extra.skipped }),
        blockers,
        historyUnread,
        log: (message, fields) => deps.log(message, fields),
      });
      return { job, blockers, records, historyUnread };
    };
    // When this run read the findings its reasons come from (NIC-1202), before the first read:
    // a finding marked fixed or given a reason after it keeps that.
    const findingsReadAt = (await deps.findings.clock?.()) ?? new Date().toISOString();
    const firstBuild = canRecheck ? await recheckFor(full ? "full" : "incremental") : undefined;
    let rechecking = firstBuild?.job;
    // The reasons of the build that stands, and those its targets get should it not run.
    let waiting = firstBuild?.blockers ?? new Map<string, FindingBlocker>();
    // A built recheck that doesn't run: its targets, and those its limit kept out, say why.
    const notRunNow = (job: RecheckJob | undefined, detail: string) =>
      recheckNotRun(waiting, job, detail);
    const fixedIds = (await deps.findings.fixedCommentIds?.(run.pullRequestId)) ?? [];
    const commentsOf = (job: RecheckJob | undefined) =>
      job?.targets.flatMap((target) =>
        target.githubCommentId === undefined ? [] : [target.githubCommentId],
      ) ?? [];
    let recheckIds = commentsOf(rechecking);
    const slug = await slugOf(github);
    const review = (hidden: readonly number[]) =>
      prepareReview(
        {
          github: github.reader,
          progress: (line) => deps.log(line),
          // A conversation-only run or a claims-only recheck runs no reviewer prompts, so it
          // ranks no learnings.
          ...(learnings === undefined || conversationOnly || claimsOnly
            ? {}
            : {
                learnings: (batch) =>
                  learnings({
                    org: target.owner,
                    repo: `${target.owner}/${target.repo}`,
                    ...batch,
                  }),
              }),
        },
        target,
        repo,
        pr,
        {
          reviewed,
          earlierReads,
          resumed,
          // Those runs drop the review batches below. Nor in files read again for approval, which
          // no push just changed: their prompts are a full review's.
          relatedCode: !conversationOnly && !claimsOnly && readAgain === undefined,
          hiddenThreads: new Set([...repliedThreads(replied), ...fixedIds, ...hidden]),
          ...(deps.defaultRulepacks === undefined
            ? {}
            : { defaultRulepacks: deps.defaultRulepacks }),
          ...(slug === undefined ? {} : { ownLogin: `${slug}[bot]` }),
        },
      );
    const planned = await review(recheckIds);
    if (rest !== undefined) {
      const differs = await restDiffers(deps, repo, run, rest, planned);
      if (differs !== undefined) return differs;
    }
    // A conversation-only run keeps the plan (the post step reads the PR from it) but reviews
    // none of it: no review batches. Nor does a claims-only recheck.
    let prepared: PreparedReview =
      conversationOnly || claimsOnly ? { ...planned, jobs: [] } : planned;
    // Meant to be incremental, but every file is read again (NIC-1123): recheck as a full review
    // does, with the new targets' comments hidden from the reviewer instead. The plan doesn't
    // depend on comments, so only the prompts are taken from the rebuild; if it came out
    // differently after all, there's no recheck (and the first prompts, which hid only the
    // incremental targets, are rebuilt with every comment shown, below).
    // A full review asked for one already, above: nothing to recheck then means none here too.
    if (canRecheck && !full && !claimsOnly && prepared.kind !== "incremental") {
      const fullBuild = await recheckFor("full");
      const fullJob = fullBuild.job;
      const fullIds = commentsOf(fullJob);
      const rebuilt = fullJob === undefined ? undefined : await review(fullIds);
      if (rebuilt !== undefined && samePlan(rebuilt, prepared)) {
        prepared = promptsFrom(rebuilt, prepared);
        rechecking = fullJob;
        recheckIds = fullIds;
        waiting = fullBuild.blockers;
      } else {
        // The review reads every file again: the full build's reasons are this run's.
        waiting = fullBuild.blockers;
        if (fullJob !== undefined) {
          deps.log("full-review recheck left out: the plan came out differently", {
            runId: run.runId,
          });
          // It doesn't run: its targets, and those its limit kept out, say so.
          notRunNow(fullJob, "plan");
        }
        rechecking = undefined;
      }
    }
    // The recheck's prompt again, with what the review skips (the plan's own list, header-marked
    // generated files included, NIC-1201) left out of its diff, so the two agree. Its findings
    // are the same; should they come out differently (a claim made meanwhile), the first stands.
    if (rechecking !== undefined && prepared.plan.skipped.length > 0) {
      const skipped = new Map(
        prepared.plan.skipped.map((entry) => [entry.file.path, entry.reason]),
      );
      const againBuild = await recheckFor(rechecking.mode ?? "incremental", { skipped });
      const again = againBuild.job;
      // The second build reads history again; should it come out differently in anything that
      // decides how a claim is judged (git answered otherwise, a claim was made meanwhile), the
      // first build stands, which is always safe: only its prompt shows the skipped files.
      const key = (job: RecheckJob | undefined) =>
        JSON.stringify(
          job?.targets.map((target) => [
            target.findingId,
            target.fixClaimedAt,
            target.claimHeldAt,
            target.claimHeldGone,
            target.fromMergeBase,
            target.historyUnread,
          ]),
        );
      if (again !== undefined && key(again) === key(rechecking)) {
        rechecking = again;
        waiting = againBuild.blockers;
      } else {
        deps.log("recheck kept without the skipped files left out", { runId: run.runId });
      }
    }
    // Before the checkout is sealed: whether a finding's file changed needs its commit.
    const judges = await judgeJobs(deps, replied, repo, pr.headSha, prepared);
    // Linked tickets, read here with the provider's credential; their text goes to the sandbox
    // in the checker's prompt, the credential never does. They're part of a code review, so a
    // conversation-only run or a claims-only recheck has none.
    // A claims-only recheck (NIC-1206) changes only findings' states: it decides with the head's
    // review's completeness and its tickets, as that review ended them, and checks no tickets
    // itself. It does settle the base branch's named checks (NIC-1241, below), so its decision
    // still counts them and the PR's overrides. With that review or its tickets unreadable, the
    // head's review counts as incomplete.
    let reviewedBefore: RunManifest["reviewedBefore"];
    let unreadFiles: RunManifest["skippedUnread"];
    let ticketsBefore: Awaited<ReturnType<typeof prepareTickets>> = { batches: [] };
    if (claimsOnly) {
      const before = await deps.runs.headReview?.(run.pullRequestId, pr.headSha);
      reviewedBefore = { complete: before?.complete === true };
      if (before !== undefined) {
        try {
          const text = await deps.store.getText(runKeys(before.runId).prepared);
          const stored = text === undefined ? undefined : readManifest(text);
          // Its files expired (NIC-2408): what the database kept of it. Without its list of files,
          // any other merge base may have changed the diff.
          const readFrom = stored?.review.mergeBase ?? before.kept?.mergeBase;
          if (readFrom === undefined) throw new Error("no prepared review");
          const kept = stored?.tickets;
          // The base changed at the same head (a stacked PR retargeted once its parent merged): the
          // PR's diff may have files or lines that review never saw, which this run doesn't read.
          // Not told by what this plan would read again: some files are planned on every run.
          const seen = new Set(stored?.review.prFiles?.map((file) => JSON.stringify(file)));
          if (
            readFrom !== planned.mergeBase &&
            planned.prFiles?.every((file) => seen.has(JSON.stringify(file))) !== true
          ) {
            reviewedBefore = { complete: false, baseChanged: true };
          }
          if (kept !== undefined) {
            ticketsBefore = {
              batches: [],
              manifest: await ticketsOfRun(deps.store, before.runId, kept),
            };
          }
          // Also when only its checklists expired: a gap it counted never stops counting.
          if (
            before.kept !== undefined &&
            (stored === undefined ||
              ticketGapCount(ticketsBefore.manifest?.tickets ?? []) < before.kept.ticketGaps)
          ) {
            const manifest = ticketsFromKept(before.kept);
            ticketsBefore = { batches: [], ...(manifest === undefined ? {} : { manifest }) };
          }
          const { files, settled } = await skippedUnread(deps, run, planned, reviewed);
          if (files.length > 0) {
            unreadFiles = {
              files,
              ...(reviewedBefore.complete ? { onlyThese: true as const } : {}),
            };
            reviewedBefore = { complete: false };
          } else if (settled) {
            reviewedBefore = { complete: true };
          }
        } catch (error) {
          reviewedBefore = { complete: false };
          deps.log("the head's review unread: taken as incomplete", {
            runId: run.runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    // One that reads them says so if it can't (a spend cap, say), for the next `review`.
    if (!claimsOnly && !conversationOnly && !full && rest === undefined) {
      const { files } = await skippedUnread(deps, run, planned, reviewed);
      if (files.length > 0) unreadFiles = { files };
    }
    let tickets: Awaited<ReturnType<typeof prepareTickets>> = ticketsBefore;
    if (!conversationOnly && !claimsOnly) {
      tickets = await prepareTickets(
        deps,
        repo,
        prepared,
        Math.max(-1, ...prepared.jobs.map((batch) => batch.index), ...judges.map((j) => j.index)) +
          1,
        diffChanged,
      );
    }
    // A run for `verify-plan` (NIC-1284) checks no tickets, but its planner reads the linked
    // tickets' text as a review's does (read the same way, with the same visibility rules): the
    // plan it makes is the head's, and the next review there reuses it.
    const planTickets = planAsked
      ? (await prepareTickets(deps, repo, prepared, 0)).read
      : tickets.read;
    // Named checks, one batch for every question the base branch still runs, after the tickets'.
    // A conversation-only run has none, the same as tickets. A claims-only recheck (NIC-1206)
    // decides again, so it settles the base branch's checks too: it reuses the head's result
    // unless those checks changed since or none was kept, and applies the PR's overrides.
    const checksPrepared = conversationOnly
      ? {}
      : await prepareNamedChecks(
          deps,
          prepared,
          Math.max(
            -1,
            ...prepared.jobs.map((batch) => batch.index),
            ...judges.map((j) => j.index),
            ...tickets.batches.map((ticket) => ticket.index),
          ) + 1,
          // A full review asks every question again, as it reviews every file again.
          { full },
        );
    // Findings someone asked to have explained, after the tickets' batches.
    const explains = await explainJobs(deps, {
      pullRequestId: run.pullRequestId,
      pending: explainsTaken,
      repo,
      repoName: `${target.owner}/${target.repo}`,
      prNumber: target.number,
      headSha: pr.headSha,
      firstIndex:
        Math.max(
          -1,
          ...prepared.jobs.map((batch) => batch.index),
          ...judges.map((j) => j.index),
          ...tickets.batches.map((ticket) => ticket.index),
          ...(checksPrepared.batch === undefined ? [] : [checksPrepared.batch.index]),
        ) + 1,
    });
    // The recheck, after the explains: an incremental one only when the review came out
    // incremental, a full review's (NIC-1123) whatever its kind.
    const leftOut =
      rechecking !== undefined &&
      rechecking.mode !== "full" &&
      !claimsOnly &&
      prepared.kind !== "incremental";
    if (leftOut) notRunNow(rechecking, "plan");
    const recheck =
      rechecking === undefined || leftOut
        ? undefined
        : {
            ...rechecking,
            index:
              Math.max(
                -1,
                ...prepared.jobs.map((batch) => batch.index),
                ...judges.map((j) => j.index),
                ...tickets.batches.map((ticket) => ticket.index),
                ...(checksPrepared.batch === undefined ? [] : [checksPrepared.batch.index]),
                ...explains.flatMap((explain) =>
                  explain.index === undefined ? [] : [explain.index],
                ),
              ) + 1,
          };
    // The verification plan (NIC-1242), after every other batch. A conversation-only run has no
    // summary to show it in, unless it's for `verify-plan` (NIC-1284): that one posts the head's
    // plan as a comment, and makes one when there's none. A claims-only recheck (NIC-1206), like
    // a run for replies, reviews no code, so it shows the head's plan and never makes one.
    const planIndex =
      Math.max(
        -1,
        ...prepared.jobs.map((batch) => batch.index),
        ...judges.map((j) => j.index),
        ...tickets.batches.map((ticket) => ticket.index),
        ...(checksPrepared.batch === undefined ? [] : [checksPrepared.batch.index]),
        ...explains.flatMap((explain) => (explain.index === undefined ? [] : [explain.index])),
        ...(recheck === undefined ? [] : [recheck.index]),
      ) + 1;
    const verifyPlan =
      conversationOnly && !planAsked
        ? {}
        : await prepareVerifyPlan(deps, repo, prepared, {
            index: planIndex,
            answersOnly: !planAsked && (answersOnly || claimsOnly),
            diffChanged,
            ...verifyRunsProp(settings.verifyRuns),
            ...(planTickets === undefined ? {} : { tickets: planTickets }),
          });
    const planBatch = verifyPlan.batch;
    // The walkthrough (NIC-1641), after the plan: on a review of the whole PR only (a first or a
    // full one), never on an incremental one, a claims-only recheck or a run that only answers.
    const walkthroughBatch =
      !conversationOnly && !answersOnly && !claimsOnly && wantsWalkthrough(prepared)
        ? {
            index: planBatch === undefined ? planIndex : planIndex + 1,
            prompt: walkthroughPrompt(prepared),
          }
        : undefined;
    // What the caps let run, reserved before anything is dispatched: people's replies and
    // explains first, then tickets, then named checks, then the review's batches in plan order
    // (riskiest first), then the recheck (NIC-1120), the verification plan and the walkthrough
    // (NIC-1641) last: near a cap, they're what's dropped, never a review batch.
    const wanted: PlannedBatch[] = [
      ...judges.map((judge) => ({
        index: judge.index,
        kind: "judge" as const,
        tier: REPLY_JUDGE_TIER as Tier,
      })),
      ...explains.flatMap((explain) =>
        explain.index === undefined || explain.prompt === undefined
          ? []
          : [{ index: explain.index, kind: "explain" as const, tier: EXPLAINER_TIER as Tier }],
      ),
      ...tickets.batches.map((ticket) => ({
        index: ticket.index,
        kind: "ticket" as const,
        tier: TICKET_CHECKER_TIER as Tier,
      })),
      ...(checksPrepared.batch === undefined
        ? []
        : [
            {
              index: checksPrepared.batch.index,
              kind: "checks" as const,
              tier: NAMED_CHECKS_TIER as Tier,
            },
          ]),
      ...prepared.jobs.flatMap((batch) =>
        batch.prompt === undefined
          ? []
          : [{ index: batch.index, kind: "review" as const, tier: "standard" as Tier }],
      ),
      ...(recheck === undefined
        ? []
        : [{ index: recheck.index, kind: "recheck" as const, tier: RECHECK_TIER as Tier }]),
      ...(planBatch === undefined
        ? []
        : [{ index: planBatch.index, kind: "plan" as const, tier: VERIFY_PLANNER_TIER as Tier }]),
      ...(walkthroughBatch === undefined
        ? []
        : [
            {
              index: walkthroughBatch.index,
              kind: "walkthrough" as const,
              tier: WALKTHROUGH_TIER as Tier,
            },
          ]),
    ];
    const spent =
      deps.spend === undefined
        ? RUN_ALL
        : await reserveSpend(
            deps.spend,
            { runId: run.runId, repo: job.repo, prNumber: job.prNumber },
            {
              caps: capsFor(deps.spend.budgets, tenantBudgets, prepared.config.budgets),
              override: liftPr,
              wanted,
              now: spendAt,
            },
            (message, fields) => deps.log(message, fields),
          );
    const notRun = wanted.filter((batch) => !spent.runs(batch.index));
    // A cap that left out only the recheck (NIC-1120), the plan or the walkthrough (NIC-1641)
    // doesn't make the review a capped one: its carried findings stay open, as before the
    // recheck, and the review says nothing about it. Every batch of an override's decision is,
    // and of a `review` that decides again because the last decision is out of date (NIC-2407):
    // what the cap left out stays undone, and the decision is still made.
    const decisionStale = await staleDecision();
    const decidesPastCap = overrideOnly || (decisionStale && job.requested === "review");
    const optional = (kind: PlannedBatch["kind"]) =>
      decidesPastCap || kind === "recheck" || kind === "plan" || kind === "walkthrough";
    const optionalOnly = notRun.length > 0 && notRun.every((batch) => optional(batch.kind));
    if (optionalOnly) {
      deps.log("left out by a spend cap", {
        runId: run.runId,
        cap: spent.cap?.kind,
        kinds: notRun.map((batch) => batch.kind),
      });
    }
    const cap = optionalOnly ? undefined : spent.cap;
    // Counted without the recheck, the plan and the walkthrough: a cheap one that still fit
    // doesn't make a run that reviews nothing a new one.
    const notRunBatches = notRun.filter((batch) => !optional(batch.kind)).length;
    if (cap !== undefined && deps.spend !== undefined) {
      const allNonOptionalStopped =
        notRunBatches === wanted.filter((batch) => !optional(batch.kind)).length;
      if (allNonOptionalStopped && isTenantBudgetCap(cap.kind)) {
        await noPlan(tenantBudgetCommentBody(cap));
        await turnAwayCapped();
        await notifyTenantBudgetOnce(cap);
        deps.log("tenant budget reached before model calls", {
          runId: run.runId,
          cap: cap.kind,
          resetsAt: cap.resetsAt.toISOString(),
        });
        return { runId: run.runId, superseded: true, batches: [] };
      }
      if (
        allNonOptionalStopped &&
        (await quietlyCapped(deps.spend.store, run, job.requested, pr.headSha, cap))
      ) {
        await turnAwayCapped();
        deps.log("spend capped, nothing new to post", { runId: run.runId, cap: cap.kind });
        return { runId: run.runId, superseded: true, batches: [] };
      }
      await deps.spend.store.markCapped(run.runId, cap.kind);
    }
    const keptJudges = judges.filter((judge) => spent.runs(judge.index));
    const keptExplains = explains.filter(
      (explain) => explain.index === undefined || spent.runs(explain.index),
    );
    const ticketsManifest =
      tickets.manifest === undefined
        ? undefined
        : {
            ...tickets.manifest,
            tickets: tickets.manifest.tickets.map((ticket) => {
              if (ticket.index === undefined || spent.runs(ticket.index)) return ticket;
              const rest = { ...ticket, note: TICKET_SPEND_CAP_NOTE };
              delete rest.index;
              delete rest.cacheVersion;
              return rest;
            }),
          };
    let checksManifest = checksPrepared.manifest;
    if (checksManifest?.index !== undefined && !spent.runs(checksManifest.index)) {
      checksManifest = { defined: checksManifest.defined, note: CHECK_SPEND_CAP_NOTE };
    }
    const cappedReview = notRun.filter((batch) => batch.kind === "review").map((b) => b.index);
    // The recheck closes a finding the review didn't raise again, which says nothing about a
    // file a capped review batch didn't read: with any review batch left out, no recheck.
    const keptRecheck =
      recheck !== undefined && spent.runs(recheck.index) && cappedReview.length === 0
        ? recheck
        : undefined;
    // Its findings weren't rechecked, and say why (NIC-1202).
    if (recheck !== undefined && keptRecheck === undefined) {
      notRunNow(recheck, spent.runs(recheck.index) ? "review_capped" : "spend_cap");
    }
    // A claims-only recheck (NIC-1206) with no recheck to run, no reply or explain to answer, and
    // no named-check work (a checks batch that runs, or a head's last decision that's out of date:
    // an override it doesn't reflect, or a check the base branch added or changed since, any
    // asked check with no decision rows at the head), and no other reviewer's comment counted by
    // that decision (NIC-2270: its thread may be resolved now) or finding of ours answered
    // (NIC-2370) or reopened (NIC-2448) since, or verify result since that changes what blocks (NIC-2403: a `review` may run
    // in place of the one that result queued), has nothing new to post: turned away here, not
    // posting the same decision again. A checks batch counts, so a run that reserved one
    // never ends turned away having paid for it. When its build took no claim, the claims it read
    // and left out for a reason that holds at this head (`settledClaims`) are marked checked here, so the next `review` says the head is reviewed
    // instead of asking for another run like this one. One the spend cap left out stays
    // unchecked, for later. An override whose checks batch the cap left out still decides
    // (NIC-2197), from the head's last decision's results, and so does any run whose last decision
    // is out of date (NIC-2407).
    const checksCapped = checksManifest?.note === CHECK_SPEND_CAP_NOTE;
    const capStopped = recheck !== undefined || checksCapped;
    if (
      claimsOnly &&
      !(overrideOnly && checksCapped) &&
      // A verify run's decision (NIC-1396): the PR's verify findings changed at this head.
      job.verifySettled !== true &&
      keptRecheck === undefined &&
      keptJudges.length === 0 &&
      keptExplains.length === 0 &&
      checksManifest?.index === undefined &&
      !(await overridesChanged(deps.namedChecks, prepared, checksManifest)) &&
      !decisionStale
    ) {
      if (recheck === undefined && firstBuild !== undefined) {
        const claims = settledClaims(firstBuild, pr.headSha);
        if (claims.length > 0) await deps.findings.markFixClaimsChecked?.(claims, pr.headSha);
      }
      // A spend cap that left out its recheck or its checks batch turned it away, not a lack of
      // work: it says so, with the checks' note.
      const reason = capStopped ? "spend_cap" : "nothing_to_recheck";
      await (capStopped ? turnAwayCapped() : deps.runs.turnAwayRun(run.runId, reason));
      deps.log("claims-only recheck: nothing to recheck", {
        runId: run.runId,
        reason,
        ...(checksCapped ? { note: CHECK_SPEND_CAP_NOTE } : {}),
      });
      return { runId: run.runId, superseded: true, batches: [] };
    }
    // Its findings' comments were hidden from the reviewer for nothing: shown again. The plan
    // is the same (comments don't change it), so only the prompts are taken from the rebuild.
    if (keptRecheck === undefined && recheckIds.length > 0 && !conversationOnly && !claimsOnly) {
      const shown = await review([]);
      if (samePlan(shown, prepared)) {
        prepared = promptsFrom(shown, prepared);
      } else {
        deps.log("review prompts not rebuilt: the plan came out differently", {
          runId: run.runId,
        });
      }
    }

    // A full review of this head needs no earlier one, and a run that only answers decides nothing.
    const fullReviewOf =
      conversationOnly || (prepared.kind === "full" && !claimsOnly)
        ? undefined
        : await earlierFullReview(deps, repo, run, prepared);
    // Nor one a spend cap stopped: it's incomplete whatever counts.
    const readSince =
      (fullReviewOf !== undefined && readAgain === undefined) ||
      cap !== undefined ||
      conversationOnly ||
      (prepared.kind === "full" && !claimsOnly)
        ? undefined
        : await readSinceFull(deps, repo, run, prepared);

    // A checks batch or a ticket checker that runs, after the spend cap, reads the whole PR with
    // `git diff <merge base> HEAD` (NIC-1241, NIC-1307).
    const ticketsRun = tickets.batches.some((ticket) => spent.runs(ticket.index));
    await sealCheckout(repo, planned, {
      wholePr: checksManifest?.index !== undefined || ticketsRun,
    });
    const archive = join(work.dir, "checkout.tar.gz");
    await deps.archive(checkout, archive);
    await deps.store.putFile(keys.checkout, archive, "application/gzip");

    const batches: PrepareOutput["batches"] = [];
    // Batches that never move on to the shared providers (`RunManifest.authorOnly`).
    const authorOnly: number[] = [];
    const withPerson = (index: number, kind: PersonalBatchKind, triggeredBy?: string) => {
      const who = personForBatch(person, pr.author, kind, triggeredBy, !access.legacy);
      if (who?.waitWhenLimited === true) authorOnly.push(index);
      return who === undefined ? { index } : { index, person: who };
    };
    for (const batch of prepared.jobs) {
      if (batch.prompt === undefined || !spent.runs(batch.index)) continue;
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: batch.index,
        prompt: batch.prompt,
        ...(prepared.reviewerSystem === undefined ? {} : { system: prepared.reviewerSystem }),
        ...(prepared.reviewerShared === undefined ? {} : { shared: prepared.reviewerShared }),
        ...batchModel(settings),
        timeoutMs: settings.batchTimeoutMs,
        ...(batch.mustRead === undefined ? {} : { mustRead: batch.mustRead }),
        ...(batch.mustSearch === undefined ? {} : { mustSearch: batch.mustSearch }),
      });
      await deps.store.putText(keys.batchInput(batch.index), JSON.stringify(input));
      batches.push(withPerson(batch.index, "review"));
    }
    for (const judge of keptJudges) {
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: judge.index,
        prompt: judge.prompt,
        role: "judge",
        tier: REPLY_JUDGE_TIER,
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, JUDGE_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(judge.index), JSON.stringify(input));
      batches.push(withPerson(judge.index, "judge", judge.author));
    }
    for (const ticket of tickets.batches) {
      if (!spent.runs(ticket.index)) continue;
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: ticket.index,
        prompt: ticket.prompt,
        role: "ticket",
        tier: TICKET_CHECKER_TIER,
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, TICKET_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(ticket.index), JSON.stringify(input));
      batches.push(withPerson(ticket.index, "ticket"));
    }
    if (checksManifest?.index !== undefined && checksPrepared.batch !== undefined) {
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: checksPrepared.batch.index,
        prompt: checksPrepared.batch.prompt,
        role: "checks",
        tier: NAMED_CHECKS_TIER,
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, NAMED_CHECKS_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(checksPrepared.batch.index), JSON.stringify(input));
      batches.push(withPerson(checksPrepared.batch.index, "checks"));
    }
    for (const explain of keptExplains) {
      if (explain.index === undefined || explain.prompt === undefined) continue;
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: explain.index,
        prompt: explain.prompt,
        role: "explain",
        tier: EXPLAINER_TIER,
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, EXPLAIN_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(explain.index), JSON.stringify(input));
      batches.push(withPerson(explain.index, "explain", explain.author));
    }
    if (keptRecheck !== undefined) {
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: keptRecheck.index,
        prompt: keptRecheck.prompt,
        role: "recheck",
        tier: RECHECK_TIER,
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, RECHECK_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(keptRecheck.index), JSON.stringify(input));
      batches.push(withPerson(keptRecheck.index, "recheck"));
    }
    // The earlier runs' batches whose files are done here: their attempts count as this run's
    // for the credentials notice.
    const donePaths = new Set(prepared.done.map((entry) => entry.path));
    const resumedFrom = resumed
      .filter((work) => work.files.some((file) => donePaths.has(file.path)))
      .map((work) => work.from);
    // Only a PR the gate posted a notice on has one for the post step to edit.
    const hasNotice =
      person !== undefined &&
      !access.legacy &&
      (await credentialsNoticePosted(deps, run.runId, job.repo, job.prNumber));
    const capped = capPersonalBatches(batches);
    batches.splice(0, batches.length, ...capped.batches);
    if (capped.notWaiting > 0 || capped.notPersonal > 0 || capped.exhausted > 0) {
      deps.log("personal credentials: some batches spend less on the author's credentials", {
        runId: run.runId,
        notWaiting: capped.notWaiting,
        notPersonal: capped.notPersonal,
        exhausted: capped.exhausted,
      });
    }
    // The verification plan (NIC-1242), last of all: on the author's credentials, only with
    // what every other batch leaves of the budget, once the verifier's plan for the most findings
    // fits (`planPersonalBatch`; a verifier with fewer may lose a wait, NIC-1714). It never waits
    // on a limit.
    let eventsLeft = Math.max(0, PERSON_EVENT_BUDGET - capped.spent);
    // The verifier spends the author's budget only where it waits on them (`authorOnly`).
    const verifierBatches = (who: PersonBatch) =>
      who.waitWhenLimited
        ? prepared.jobs.filter((job) => job.prompt !== undefined && spent.runs(job.index)).length *
            FINDING_LIMITS.findingsPerRun +
          prepared.carried.reduce((sum, batch) => sum + batch.findings.length, 0)
        : 0;
    let keptPlan = planBatch !== undefined && spent.runs(planBatch.index) ? planBatch : undefined;
    let planPerson: PersonBatch | undefined;
    const authorBudgetLeftOut: number[] = [];
    if (keptPlan !== undefined) {
      const who = personForBatch(person, pr.author, "plan", undefined, !access.legacy);
      if (who !== undefined) {
        const fits = planPersonalBatch(who, eventsLeft, verifierBatches(who));
        if (fits === undefined) {
          deps.log("verification plan left out: no room on the author's credentials", {
            runId: run.runId,
          });
          authorBudgetLeftOut.push(keptPlan.index);
          keptPlan = undefined;
        } else {
          planPerson = fits.person;
          eventsLeft -= fits.events;
        }
      }
    }
    if (keptPlan !== undefined) {
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: keptPlan.index,
        prompt: keptPlan.prompt,
        role: "plan",
        tier: VERIFY_PLANNER_TIER,
        ...(keptPlan.loginNames === undefined ? {} : { loginNames: keptPlan.loginNames }),
        ...(keptPlan.appLoginNames === undefined ? {} : { appLoginNames: keptPlan.appLoginNames }),
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, VERIFY_PLAN_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(keptPlan.index), JSON.stringify(input));
      // As `withPerson`: post bills and reads a batch kept off the shared providers as the author's.
      if (planPerson?.waitWhenLimited === true) authorOnly.push(keptPlan.index);
      batches.push(
        planPerson === undefined
          ? { index: keptPlan.index }
          : { index: keptPlan.index, person: planPerson },
      );
    }
    // The walkthrough (NIC-1641), after the plan and as it: on the author's credentials only with
    // what's left, once, never waiting; left out when there's no room and it may not move on.
    let keptWalkthrough =
      walkthroughBatch !== undefined && spent.runs(walkthroughBatch.index)
        ? walkthroughBatch
        : undefined;
    const walker = personForBatch(person, pr.author, "walkthrough", undefined, !access.legacy);
    const walks =
      walker === undefined
        ? undefined
        : planPersonalBatch(walker, eventsLeft, verifierBatches(walker));
    if (keptWalkthrough !== undefined && walker !== undefined && walks === undefined) {
      deps.log("walkthrough left out: no room on the author's credentials", { runId: run.runId });
      authorBudgetLeftOut.push(keptWalkthrough.index);
      keptWalkthrough = undefined;
    }
    if (keptWalkthrough !== undefined) {
      const input: BatchInput = batchInputSchema.parse({
        version: 1,
        runId: run.runId,
        index: keptWalkthrough.index,
        prompt: keptWalkthrough.prompt,
        role: "walkthrough",
        tier: WALKTHROUGH_TIER,
        ...batchModel(settings),
        timeoutMs: Math.min(settings.batchTimeoutMs, WALKTHROUGH_TIMEOUT_MS),
      });
      await deps.store.putText(keys.batchInput(keptWalkthrough.index), JSON.stringify(input));
      eventsLeft -= walks?.events ?? 0;
      const who = walks?.person;
      if (who?.waitWhenLimited === true) authorOnly.push(keptWalkthrough.index);
      batches.push({ index: keptWalkthrough.index, ...(who === undefined ? {} : { person: who }) });
    }
    // A plan batch a cap or the author's budget kept back: no plan this run, and why.
    const planJob = planBatch !== undefined && keptPlan === undefined ? undefined : verifyPlan.job;
    let planSkipped: VerifyPlanSkipped | undefined;
    if (planBatch !== undefined && keptPlan === undefined) {
      planSkipped = spent.runs(planBatch.index) ? "author_budget" : "spend_cap";
    }
    const reviewsCodeWork =
      !conversationOnly &&
      !claimsOnly &&
      prepared.jobs.some(
        (batch) => (batch.prompt !== undefined && spent.runs(batch.index)) || batch.done === true,
      );
    let activeContributors: EligibleActiveContributor[] = [];
    if (reviewsCodeWork) {
      const commitAuthors =
        github.reader.commitAuthors === undefined
          ? []
          : await github.reader.commitAuthors(target).catch(() => []);
      activeContributors = eligibleActiveContributors({
        executedReview: true,
        prAuthor: {
          login: pr.author,
          ...(pr.authorId === undefined ? {} : { userId: pr.authorId }),
          ...(pr.authorType === undefined
            ? {}
            : { type: pr.authorType === "bot" ? "Bot" : "User" }),
        },
        job: {
          ...(job.kind === undefined ? {} : { kind: job.kind }),
          ...(job.actor === undefined ? {} : { actor: job.actor }),
          ...(job.botActor === undefined ? {} : { botActor: job.botActor }),
        },
        commitAuthors,
      });
    }

    const said =
      restOnly && startOver !== undefined
        ? [
            ...(notices ?? []),
            `The whole pull request was reviewed again, not only the files the last review of this commit missed: ${startOver.because}.`,
          ]
        : notices;
    const firstShared = deps.firstShared ?? firstSharedFor(settings.chain);
    const manifest: RunManifest = {
      version: MANIFEST_VERSION,
      installationId: job.installationId,
      review: prepared,
      firstShared,
      ...(job.requested === undefined ? {} : { requested: job.requested }),
      ...(job.requested === undefined || job.receivedAt === undefined
        ? {}
        : { requestedAt: job.receivedAt }),
      ...(job.fullForApproval === true ? { fullForApproval: true } : {}),
      ...(diffChanged ? { diffChanged: true } : {}),
      ...(fullReviewOf === undefined ? {} : { fullReviewOf }),
      ...(readSince === undefined ? {} : { readSince }),
      ...(readAgain === undefined ? {} : { rereadOnly: true as const }),
      ...(rest === undefined ? {} : { restOf: { runId: rest.review.runId, root: rest.root } }),
      ...(liftPr ? { liftPrCaps: true } : {}),
      ...(keptJudges.length === 0
        ? {}
        : { judgements: keptJudges.map(({ prompt: _, ...rest }) => rest) }),
      ...(ticketsManifest === undefined ? {} : { tickets: ticketsManifest }),
      ...(checksManifest === undefined ? {} : { checks: checksManifest }),
      ...(keptExplains.length === 0
        ? {}
        : { explanations: keptExplains.map(({ prompt: _, ...rest }) => rest) }),
      ...(keptRecheck === undefined
        ? {}
        : { recheck: (({ prompt: _, ...rest }) => rest)(keptRecheck) }),
      ...(planJob === undefined ? {} : { verifyPlan: planJob }),
      ...(planSkipped === undefined ? {} : { verifyPlanSkipped: planSkipped }),
      ...(keptWalkthrough === undefined ? {} : { walkthrough: { index: keptWalkthrough.index } }),
      ...(authorBudgetLeftOut.length === 0 ? {} : { authorBudgetLeftOut }),
      ...(waiting.size === 0
        ? {}
        : {
            blockers: [...waiting].map(([findingId, blocker]) => ({ findingId, ...blocker })),
          }),
      findingsReadAt,
      ...(cap === undefined
        ? {}
        : {
            spendCap: {
              kind: cap.kind,
              batches: cappedReview,
              reason: capReason(cap, notRunBatches, deps.spend?.multiTenant === true),
            },
          }),
      ...(conversationOnly ? { conversationOnly: true as const } : {}),
      ...(activeContributors.length === 0 ? {} : { activeContributors }),
      ...(reviewedBefore === undefined ? {} : { reviewedBefore }),
      ...(unreadFiles === undefined ? {} : { skippedUnread: unreadFiles }),
      ...(prepared.kind === "incremental" && lastReviewed !== undefined
        ? { fromSha: lastReviewed }
        : {}),
      ...(claimsOnly && job.verifySettled === true ? { verifySettled: true as const } : {}),
      ...(resumedFrom.length === 0 ? {} : { resumedFrom }),
      ...(said === undefined ? {} : { notices: said }),
      ...(hasNotice ? { credentialsNotice: { author: pr.author } } : {}),
      // Whenever the run waits on its author, even with no batch of its own to dispatch: the
      // verifier may still check carried findings, and must use their credentials too.
      ...(person?.waitWhenLimited !== true
        ? {}
        : {
            // The verifier runs on the same person's credentials only (`planVerification`).
            authorOnly: {
              author: pr.author,
              batches: authorOnly,
              person,
              personalEventsLeft: eventsLeft,
              ...(access.stored === undefined ? {} : { stored: access.stored }),
              ...(access.furtherAccounts === undefined
                ? {}
                : { furtherAccounts: access.furtherAccounts }),
              ...(access.unchecked === true ? { unchecked: true as const } : {}),
            },
          }),
    };
    await deps.store.putText(keys.prepared, JSON.stringify(manifest));
    await deps.runs.setPlan(run.runId, {
      reviewsCode: !conversationOnly && !claimsOnly,
      filesTotal: conversationOnly || claimsOnly ? 0 : prepared.plan.files.length,
      kind: runKind(prepared, lastReviewed),
      fromSha: prepared.kind === "incremental" ? lastReviewed : undefined,
    });
    deps.log("prepared", {
      runId: run.runId,
      kind: prepared.kind,
      batches: batches.length,
      ...(conversationOnly ? { conversationOnly } : {}),
      done: prepared.done.length,
      carriedBatches: prepared.carried.length,
      carriedFindings: prepared.carried.flatMap((batch) => batch.findings).length,
      ...(prepared.fallbackReason === undefined ? {} : { fallback: prepared.fallbackReason }),
      ...(person === undefined
        ? {}
        : {
            personalUserId: person.userId,
            personalBatches: batches.filter((batch) => batch.person !== undefined).length,
          }),
    });
    const tenantBatchLimit = await deps.runs.batchConcurrency?.();
    const maxConcurrentBatches =
      tenantBatchLimit === undefined ? undefined : Math.max(1, Math.floor(tenantBatchLimit));
    // For the reconciler, which can't read the manifest (NIC-2472). A failure fails the step, as
    // its other writes do: facts an earlier try left mustn't outlive its plan. Last, since a retry
    // replaces the reservation only until it's written (NIC-2475).
    await deps.spend?.store.recordFacts(
      run.runId,
      wanted.filter((batch) => spent.runs(batch.index)),
      settleFactsOf({ ...manifest, firstShared }),
    );
    return {
      runId: run.runId,
      superseded: false,
      batches,
      ...(maxConcurrentBatches === undefined ? {} : { maxConcurrentBatches }),
    };
  } finally {
    await work.remove();
  }
}

/** Clamps a tenant's concurrent batch limit cleanly within `[1, deployMaxConcurrency]`. */
export function resolveTenantBatchConcurrency(input: {
  tenantBatchLimit?: number | undefined;
  deployMaxConcurrency: number;
}): number {
  const deployCap = Math.max(1, Math.floor(input.deployMaxConcurrency));
  if (input.tenantBatchLimit === undefined || !Number.isFinite(input.tenantBatchLimit)) {
    return deployCap;
  }
  return Math.max(1, Math.min(deployCap, Math.floor(input.tenantBatchLimit)));
}

/** Hidden comment marker used to post at most one free-tier size limit notice per PR (`NIC-1072`). */
export const FREE_TIER_SIZE_COMMENT_MARKER = "lgtmoose:free-tier-size-limit";

/** Artifact key tracking the last free-tier size limit notice announced on a PR. */
export function freeTierSizeNoticeKey(repo: string, prNumber: number): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isSafeInteger(prNumber)) {
    throw new Error(`Not a pull request: ${JSON.stringify(repo)}#${prNumber}`);
  }
  return `pulls/${repo.toLowerCase()}/${prNumber}/free-tier-size-notice.json`;
}

/** Polite PR comment explaining the free-tier repo/PR size cap and upgrade path. */
export function freeTierSizeLimitCommentBody(plan: string, violation: RepoSizeViolation): string {
  const planLabel = plan === "open_source" ? "open-source" : plan;
  let capClause: string;
  switch (violation.kind) {
    case "repo_size_kb":
      capClause = `supports repositories up to **${Math.round(violation.limit / 1024).toLocaleString("en-US")} MB** (${violation.limit.toLocaleString("en-US")} KB; this repository is **${violation.actual.toLocaleString("en-US")} KB**)`;
      break;
    case "changed_files":
      capClause = `allows up to **${violation.limit.toLocaleString("en-US")} changed files** per pull request (this pull request changes **${violation.actual.toLocaleString("en-US")}** files)`;
      break;
    case "changed_lines":
      capClause = `allows up to **${violation.limit.toLocaleString("en-US")} changed lines** per pull request (this pull request changes **${violation.actual.toLocaleString("en-US")}** lines)`;
      break;
  }
  return [
    `**LGTMoose skipped automated review for this pull request.** This workspace's \`${planLabel}\` plan ${capClause}.`,
    "",
    "No model calls were run for this update. Reduce the pull request size or upgrade to a paid plan (Pro, Business, or Enterprise) in your LGTMoose Cloud dashboard to lift free-tier size limits.",
  ].join("\n");
}

/** Builds structured CloudWatch EMF payload for `FreeTierSizeLimitBlocked` without secrets or code. */
export function buildFreeTierSizeBlockedEmf(input: {
  runId: string;
  plan: string;
  violation: RepoSizeViolation;
  now?: Date;
}): Record<string, unknown> {
  const at = input.now ?? new Date();
  return {
    _aws: {
      Timestamp: Number.isFinite(at.getTime()) ? at.getTime() : Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: ABUSE_GUARD_NAMESPACE,
          Dimensions: [["Scope"]],
          Metrics: [{ Name: "FreeTierSizeLimitBlocked", Unit: "Count" }],
        },
      ],
    },
    Scope: ABUSE_GUARD_SCOPE,
    FreeTierSizeLimitBlocked: 1,
    runId: input.runId,
    plan: input.plan,
    capKind: input.violation.kind,
    actual: input.violation.actual,
    limit: input.violation.limit,
  };
}
