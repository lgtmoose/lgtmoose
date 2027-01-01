/** What the dashboard API sends, as the pages read it. */
import type { Payer } from "@lgtmoose/config";
import type { AgentFinding, RunOutcome } from "@lgtmoose/core/agent-markdown";
import type { LearningStatus } from "./format.js";

export interface DashboardTenant {
  tenantId: string;
  login: string;
  role: "owner" | "member";
}

export type ByoProviderKind = "anthropic_api_key" | "openai_api_key" | "bedrock_assume_role";
export type ByoCredentialStatus = "active" | "error" | "disabled";

export interface ByoCredential {
  id: string;
  kind: ByoProviderKind;
  fingerprint: string;
  roleArn: string | null;
  externalId: string | null;
  region: string | null;
  fallbackToPool: boolean;
  status: ByoCredentialStatus;
  lastError: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ByoAlert {
  credentialId: string;
  kind: ByoProviderKind;
  reason: string;
  fallbackToPool: boolean;
  paused: boolean;
  updatedAt: string;
}

export interface ByoCredentialsState {
  plan: string;
  eligibility: Record<ByoProviderKind, boolean>;
  bedrockExternalId: string;
  awsAccountId?: string | undefined;
  credentials: ByoCredential[];
  alerts: ByoAlert[];
}

export interface Me {
  login: string;
  orgs: string[];
  repos: number;
  writeRepos: number;
  ownerOrgs: string[];
  expiresAt: string;
  multiTenant?: boolean;
  activeTenantId?: string;
  activeRole?: "owner" | "member";
  tenants?: DashboardTenant[];
  byoAlerts?: ByoAlert[];
}

export interface Learning {
  id: string;
  status: LearningStatus;
  kind: string;
  category: string | undefined;
  scope: string;
  org: string;
  repo: string | undefined;
  text: string;
  author: string;
  sourceRepo: string;
  sourcePr: number;
  hits: number;
  createdAt: string;
  lastUsedAt: string | undefined;
  retiredAt: string | undefined;
}

export interface ProviderUse {
  providerId: string;
  batches: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  limitHits: number;
  fallbacks: number;
  /** Who pays for it (NIC-1499); left out for a provider the deploy config no longer has. */
  payer?: Payer;
}

/** This month's estimated spend against the deploy config's caps (NIC-1079). */
export interface Spend {
  month: string;
  caps: {
    monthlyUsd?: number;
    perRepoMonthlyUsd?: number;
    overageCapUsd?: number;
    prCostPerDayUsd?: number;
    prRunsPerDay?: number;
  };
  /** Only for an owner of one of the deployment's orgs. */
  deploymentUsd?: number;
  repos: { repo: string; usd: number }[];
  /** Billed tiers whose spend is priced for another model (NIC-1501). None when left out. */
  priceWarnings?: PriceWarning[];
  /** For an owner, what to know about spend (NIC-2606). None when left out. */
  spendWarnings?: SpendWarning[];
}

/** No monthly cap, or an access setting that sends reviews to a billed provider (NIC-2606). */
export interface SpendWarning {
  /** The setting it's about. */
  key: string;
  message: string;
}

/**
 * A billed provider's tier that runs a model whose name says no family with a default price,
 * with no `budgets.prices.<tier>` of its own (NIC-1501, `tierPriceWarnings`).
 */
export interface PriceWarning {
  providerId: string;
  tier: string;
  model: string;
  /** The tier, the model, the price used, and what to set. */
  message: string;
}

export interface Cooldown {
  providerId: string;
  until: string;
  reason: string;
}

export interface CategoryReport {
  category: string;
  protected: boolean;
  findings: number;
  fixed: number;
  declined: number;
  disputed: number;
  thumbsUp: number;
  thumbsDown: number;
  accepted: number;
  rejected: number;
  acceptance: number | null;
  flagged: boolean;
}

export interface DeclinedFinding {
  repo: string;
  prNumber: number;
  path: string;
  line: number;
  category: string;
  severity: string;
  title: string;
}

export interface FeedbackReport {
  generatedAt: string;
  windowDays: number;
  threshold: number;
  minSamples: number;
  categories: CategoryReport[];
  declined: DeclinedFinding[];
}

export interface RepoSummary {
  repo: string;
  openFindings: number;
  blocking: number;
  lastRunAt: string | undefined;
}

/** One finding as `/api/findings` lists it: the agent markdown's fields, and the page's. */
export interface Finding extends AgentFinding {
  source: "self" | "bot" | "human" | "verify";
  sourceLogin: string | undefined;
  /** Whether the page offers Fixed and Decline: a hint only, the answer route checks. */
  canAnswer?: boolean;
  /** Whether it can take Fixed: on a line of a file, either side, which a recheck can check. */
  recheckable?: boolean;
  /** When it was raised. */
  createdAt?: string;
}

/** What the API knows of a pull request that has findings or runs (NIC-2717). */
export interface PullRequestState {
  /** owner/name, lowercased */
  repo: string;
  number: number;
  /** Merged or closed. Absent when it isn't known to be, which doesn't say that it's open. */
  closed?: boolean;
  /** The viewer opened it. Absent when they didn't, or that isn't known. */
  yours?: boolean;
}

export interface Run {
  id: string;
  repo: string;
  number: number;
  headSha: string;
  kind: string;
  status: string;
  /** Why a turned-away run never reviewed (NIC-1221); absent for any other run. */
  turnedAway?: string | undefined;
  costUsd: number | undefined;
  filesDone: number;
  filesTotal: number | undefined;
  /** The deployment's providers that ran it; never the PR author's own credential. */
  providers: string[];
  /**
   * The PR author's personal providers that ran it on their credential (NIC-1335): only for org
   * owners and the author.
   */
  personalProviders?: string[] | undefined;
  /** Whether the author's credential ran batches `personalProviders` doesn't name. */
  authorCredential?: boolean | undefined;
  startedAt: string | undefined;
  finishedAt: string | undefined;
  createdAt: string;
  /** What it decided (NIC-1145); absent for a run that decided nothing (covered, failed). */
  decision?: RunOutcome | undefined;
  blocking?: number | undefined;
  shouldFix?: number | undefined;
  nits?: number | undefined;
  /** In shadow mode; absent for a run that decided nothing. */
  shadow?: boolean | undefined;
}

export interface Bootstrap {
  id: string;
  repo: string;
  status: string;
  requestedBy: string;
  prsRead: number;
  commentsRead: number;
  proposed: number;
  costUsd: number;
  capped: boolean;
  error: string | undefined;
  createdAt: string;
  finishedAt: string | undefined;
}

export type BootstrapSource = { pr: number; commentId: number; path?: string } | { file: string };

export interface BootstrapItem {
  bootstrapId: string;
  learning: Learning;
  sources: BootstrapSource[];
}

/** One person's credential for one personal provider. Never a value: the API has none. */
export interface CredentialStatus {
  providerId: string;
  /**
   * Whether they've stored one: `unknown` when no user ID is recorded for them yet or it
   * couldn't be checked, `unavailable` under docker compose, where the dashboard can't see them.
   */
  token: "stored" | "none" | "unknown" | "unavailable";
  /** Whether their reviews run on it now; `unknown` where it can't be seen. */
  runsOn: "own" | "shared" | "unknown" | "expired";
  auth?: string;
  /** Who pays for reviews on it (NIC-1499), by its auth method. */
  payer?: Payer;
  storedAt?: string;
  /** Only a Claude token from claude setup-token expires. */
  expiresAt?: string;
  expiry?: "ok" | "soon" | "expired";
  /** How many accounts they have for it, when more than one: the row is for the one in use. */
  accounts?: number;
  lastUsedAt?: string;
  lastUse?: { outcome: string; fellBackTo?: string; reason?: string };
  coolingDownUntil?: string;
  coolingDownReason?: string;
}

/** One person on the Contributors page (NIC-1231), with a status per personal provider. */
export interface ContributorRow {
  login: string;
  userId?: number;
  you: boolean;
  bot: boolean;
  lastReviewedAt?: string;
  /** Over their providers: whether any is stored, and whether their reviews run on one. */
  token: CredentialStatus["token"];
  runsOn: CredentialStatus["runsOn"];
  credentials: CredentialStatus[];
}

/** One of your own accounts for a provider (NIC-2618). Only you are sent these. */
export interface OwnAccount {
  /** Its number, 1 to 5, which never changes. */
  account: number;
  /** The name you gave it, or "Account <n>". */
  label: string;
  auth?: string;
  storedAt?: string;
  expiresAt?: string;
  expiry?: "ok" | "soon" | "expired";
  /** `unsure`: a wait is recorded, but it may be for the credential this one replaced. */
  state: "ready" | "resting" | "unsure";
  restingUntil?: string;
  /** `rate_limit`, `plan_limit` or `auth`. */
  restingReason?: string;
}

/** Your accounts for one provider, in the order reviews use them. */
export interface OwnAccounts {
  providerId: string;
  accounts: OwnAccount[];
  canAdd: boolean;
  /** Ones you removed, which count until their secrets are deleted. */
  removed: number;
  /** When the first of those stops counting. */
  freeAt?: string;
}

/** A personal provider, and what the page can take for it. */
export interface ProviderForms {
  providerId: string;
  harness: string;
  authMethods: string[];
  /** The auth methods the form takes, each with the warning the CLI shows for it. */
  forms: { auth: string; warning: string }[];
  /** The ones stored with the CLI instead, such as a ChatGPT sign-in, and the command. */
  cli: { auth: string; command: string }[];
  removeCommand: string;
}

export interface Contributors {
  scope: "owner" | "self";
  ownerOrgs: string[];
  available: boolean;
  enabled: boolean;
  canChange: boolean;
  /** `cli` under docker compose: people manage their credentials with the CLI on the host. */
  manage?: "dashboard" | "cli";
  cliCommand?: string;
  cliRemoveCommand?: string;
  lifetimeDays: number;
  warningDays: number;
  /** How long a removed credential can be recovered (AWS). */
  recoveryDays?: number;
  providers?: ProviderForms[];
  rows: ContributorRow[];
  /** Your own accounts, per provider; one that couldn't be looked up is left out. */
  own?: OwnAccounts[];
  /** Your credentials for providers the config no longer has, to remove. */
  orphaned?: OrphanedCredential[];
}

/** A credential you stored for a provider the config no longer has. */
export interface OrphanedCredential {
  providerId: string;
  account: number;
  /** What you call it, when you have several there. */
  label?: string;
  auth?: string;
  storedAt?: string;
  removeCommand: string;
}

/** What LGTMoose learned lately (NIC-1081): new learnings, and ones a decline wasn't covered by. */
export interface LearningActivity {
  days: number;
  learned: Learning[];
  notFollowed: (Learning & { notFollowed: number })[];
}

/**
 * Open pull requests turned away because their author hasn't stored a personal credential, who
 * opened each, and since when (`GET /api/contributors/waiting`, the access gate).
 */
export interface Waiting {
  scope: "owner" | "self";
  available: boolean;
  pulls: { repo: string; number: number; author: string; since: string }[];
}

/**
 * One runtime setting (NIC-1408) as `GET /api/settings` lists it: its effective value, and
 * whether that comes from the deploy file or an override in the database, with who set it when.
 */
export interface Setting {
  key: string;
  /** `null` when neither the file nor an override sets it, and the schema has no default. */
  value: unknown;
  source: "file" | "database";
  /** The schema's default, which applies when the deploy file leaves the setting out. */
  default: unknown;
  description: string;
  updatedBy?: string;
  updatedAt?: string;
}

/** A stored override that applies to nothing (NIC-1474): its value as stored, and why. */
export interface IgnoredOverride {
  key: string;
  value: unknown;
  reason: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface OnboardingRepositoryItem {
  repo: string;
  private: boolean;
  enabled: boolean;
}

export interface OnboardingRulePack {
  id: string;
  title: string;
  description: string;
  mandatory: boolean;
}

export interface OnboardingCandidatePull {
  repo: string;
  prNumber: number;
  headSha: string;
  author: string;
  updatedAt: string;
  prUrl: string;
}

export interface OnboardingBootstrapView {
  id: string;
  repo: string;
  status: string;
  requestedBy: string;
  prsRead: number;
  commentsRead: number;
  proposed: number;
  createdAt: string;
  finishedAt?: string;
}

export interface OnboardingSampleReviewRecord {
  repo: string;
  prNumber: number;
  headSha: string;
  prUrl: string;
  triggeredAt: string;
}

export interface OnboardingState {
  organization: {
    tenantId: string;
    login: string;
    status: string;
    installationId?: number;
    activeRole: "owner" | "member";
  };
  defaults: {
    shadow: boolean;
    incrementalReviews: true;
    statusLabels: true;
    commercialPool: boolean;
    rulepacks: string[];
  };
  repositories: OnboardingRepositoryItem[];
  availableRulePacks: OnboardingRulePack[];
  selectedRulePacks: string[];
  bootstrapAvailable: boolean;
  bootstrapRefusal?: string;
  bootstraps: OnboardingBootstrapView[];
  candidateOpenPulls: OnboardingCandidatePull[];
  lastSampleReview?: OnboardingSampleReviewRecord;
  checklist: {
    orgConfirmed: boolean;
    reposConfigured: boolean;
    rulePacksConfigured: boolean;
    bootstrapTriggered: boolean;
    sampleReviewTriggered: boolean;
  };
}

export interface CloudQueueEntry {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  lane: number;
  laneLabel: string;
  position: number;
  estimatedWaitSeconds: number;
  estimatedStartAt: string;
  status: string;
  actor: string;
  enqueuedAt: string;
}

export interface CloudUsageHeadroom {
  plan: string;
  allowance: {
    billingPeriod: string;
    monthlyUnitsLimit: number;
    monthlyUnitsUsed: number;
    monthlyUnitsReserved: number;
    monthlyUnitsRemaining: number;
    resetsAt: string;
  };
  burst: {
    capacity: number;
    usedToday: number;
    reserved: number;
    remaining: number;
    isWorkingDay: boolean;
    resetsAt: string;
  };
  overage: {
    enabled: boolean;
    unitPriceUsd: number;
    capUsd?: number;
    unitsCap?: number;
    unitsUsed: number;
    unitsReserved: number;
    unitsRemaining?: number;
    usdUsed: number;
  };
  concurrency: {
    active: number;
    limit: number;
  };
  queue: CloudQueueEntry[];
  activeContributors: {
    billingPeriod: string;
    count: number;
  };
}

export interface OrgSettingsRepositoryItem {
  repo: string;
  private: boolean;
  enabled: boolean;
}

export interface OrgSettingsLinearTicketView {
  configured: boolean;
  status: "active" | "paused" | "removed" | "none";
  keyLast4?: string;
  teamKeys: string[];
  updatedBy?: string;
  updatedAt?: string;
}

export interface OrgSettingsMemberView {
  id: string;
  githubUserId: number;
  login: string;
  githubRole: "owner" | "member";
  dashboardRole: "owner" | "member";
  lastSeenAt: string;
  updatedBy?: string;
  updatedAt: string;
}

export interface OrgSettingsSpendView {
  monthlyUsd?: number;
  perRepoMonthlyUsd?: number;
  overageCapUsd?: number;
  overageEnabled: boolean;
  overageUnitPriceUsd: number;
  dailyUsd?: number;
}

export interface OrgSettingsState {
  organization: {
    tenantId: string;
    login: string;
    plan: string;
    status: string;
    billingUrl?: string;
  };
  repositories: OrgSettingsRepositoryItem[];
  availableRulePacks: OnboardingRulePack[];
  selectedRulePacks: string[];
  tickets: {
    linear: OrgSettingsLinearTicketView;
  };
  spend: OrgSettingsSpendView;
  members: OrgSettingsMemberView[];
}

/**
 * One verify environment as `GET /api/verify/environments` lists it (NIC-1875): its name and its
 * variables' names, never a value.
 */
export interface VerifyEnvironment {
  environment: string;
  /** Whether it has its own secret; false when it has only settings and secret variables. */
  legacy?: boolean;
  /** Its own secret's names, from its tag. */
  names: string[];
  /** How many variables its own secret has, when that's more than `names` holds. */
  count?: number;
  lastChanged?: string;
  /** Its settings (NIC-1910): public values, so the API returns them. */
  settings?: VerifySetting[];
  /** Its secret variables, by name only: their values are never read. */
  secrets?: VerifySecretVariable[];
}

/** A verify environment's setting: a public value. */
export interface VerifySetting {
  name: string;
  value: string;
  lastChanged?: string;
}

/** A verify environment's secret variable, by name only. */
export interface VerifySecretVariable {
  name: string;
  lastChanged?: string;
}

/**
 * A repository's verify environments, or why the API won't manage them (`refused`: its message,
 * such as verify runs being off for the repository, or the CLI's command under docker compose).
 */
export type VerifyEnvironmentsView =
  { repo: string; environments: VerifyEnvironment[] } | { repo: string; refused: string };
