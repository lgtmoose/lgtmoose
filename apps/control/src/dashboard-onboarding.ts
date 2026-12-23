import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { fifoId, reviewJobGroupId, type ReviewJob } from "@lgtmoose/core";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  findTenantById,
  listTenantOpenPullRequests,
  listTenantRepositories,
  setTenantRepositoriesEnabled,
  type Database,
} from "@lgtmoose/db";
import {
  BUILTIN_RULE_PACK_CATALOG,
  MANDATORY_RULE_PACKS,
  normalizeSelectedRulePacks,
  type BuiltinRulePackSummary,
} from "@lgtmoose/roles";
import { z } from "zod";
import { BOOTSTRAP_DEFAULTS } from "./bootstrap.js";
import type { Bootstrap, BootstrapStore } from "./bootstrap-store.js";
import { json, randomToken, type DashboardResponse } from "./dashboard-http.js";
import { INTERNAL_SETTING_PREFIX, type SettingsStore } from "./dashboard-settings.js";
import type { DashboardSession } from "./dashboard-store.js";
import { BEFORE_ANY_EVENT } from "./job.js";

/**
 * Self-serve onboarding wizard API (`NIC-1557`):
 * - `GET /api/onboarding`
 * - `POST /api/onboarding/repositories` (owner-only)
 * - `POST /api/onboarding/rule-packs` (owner-only)
 * - `POST /api/onboarding/bootstrap` (owner or repo write access; idempotent)
 * - `POST /api/onboarding/sample-review` (owner or repo write access on active enabled PR)
 */

const MAX_BODY = 64 * 1024;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SETTING_REPOS_CONFIRMED = `${INTERNAL_SETTING_PREFIX}repos_confirmed`;
const SETTING_RULEPACKS = `${INTERNAL_SETTING_PREFIX}rulepacks`;
const SETTING_SAMPLE_REVIEW = `${INTERNAL_SETTING_PREFIX}sample_review`;

export const ONBOARDING_PATHS = {
  state: "/api/onboarding",
  repositories: "/api/onboarding/repositories",
  rulePacks: "/api/onboarding/rule-packs",
  bootstrap: "/api/onboarding/bootstrap",
  sampleReview: "/api/onboarding/sample-review",
} as const;

export interface OnboardingRepositoryItem {
  repo: string;
  private: boolean;
  enabled: boolean;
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
  availableRulePacks: readonly BuiltinRulePackSummary[];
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

export interface OnboardingRequestContext {
  session: DashboardSession;
  activeRole?: "owner" | "member" | undefined;
  shadow: boolean;
  body?: string | undefined;
}

export interface OnboardingService {
  getState(context: OnboardingRequestContext): Promise<DashboardResponse>;
  saveRepositories(context: OnboardingRequestContext): Promise<DashboardResponse>;
  saveRulePacks(context: OnboardingRequestContext): Promise<DashboardResponse>;
  triggerBootstrap(context: OnboardingRequestContext): Promise<DashboardResponse>;
  triggerSampleReview(context: OnboardingRequestContext): Promise<DashboardResponse>;
}

const saveRepositoriesSchema = z
  .object({
    repositories: z
      .array(
        z.object({
          repo: z.string().trim().regex(REPO_NAME, "use owner/name"),
          enabled: z.boolean(),
        }),
      )
      .min(1)
      .max(500),
  })
  .strict();

const saveRulePacksSchema = z
  .object({
    rulepacks: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
  })
  .strict();

const triggerBootstrapSchema = z
  .object({
    repositories: z
      .array(z.string().trim().regex(REPO_NAME, "use owner/name"))
      .min(1)
      .max(100)
      .optional(),
  })
  .strict();

const triggerSampleReviewSchema = z
  .object({
    repo: z.string().trim().regex(REPO_NAME, "use owner/name"),
    prNumber: z.number().int().positive().max(2_147_483_647),
  })
  .strict();

function resolveRole(
  session: DashboardSession,
  activeRole?: "owner" | "member",
): "owner" | "member" {
  if (activeRole !== undefined) return activeRole;
  return session.ownerOrgs.length > 0 ? "owner" : "member";
}

function parseJsonBody<T>(
  raw: string | undefined,
  schema: z.ZodType<T>,
  allowEmptyObject = false,
): { ok: true; data: T } | { ok: false; response: DashboardResponse } {
  if (raw === undefined || raw.trim() === "") {
    if (allowEmptyObject) {
      const parsed = schema.safeParse({});
      if (parsed.success) return { ok: true, data: parsed.data };
    }
    return { ok: false, response: json(400, { error: "bad body" }) };
  }
  if (raw.length > MAX_BODY) {
    return { ok: false, response: json(400, { error: "body too large" }) };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { ok: false, response: json(400, { error: "bad body" }) };
  }
  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    return {
      ok: false,
      response: json(400, { error: result.error.issues[0]?.message ?? "invalid request" }),
    };
  }
  return { ok: true, data: result.data };
}

function toBootstrapView(row: Bootstrap): OnboardingBootstrapView {
  return {
    id: row.id,
    repo: row.repo,
    status: row.status,
    requestedBy: row.requestedBy,
    prsRead: row.prsRead,
    commentsRead: row.commentsRead,
    proposed: row.proposed,
    createdAt: row.createdAt.toISOString(),
    ...(row.finishedAt === undefined ? {} : { finishedAt: row.finishedAt.toISOString() }),
  };
}

function readStoredRulePacks(rows: readonly { key: string; value: unknown }[]): {
  configured: boolean;
  rulepacks: string[];
} {
  const row = rows.find((item) => item.key === SETTING_RULEPACKS);
  if (row === undefined || !Array.isArray(row.value)) {
    return { configured: false, rulepacks: [...MANDATORY_RULE_PACKS] };
  }
  const ids = row.value.filter((entry): entry is string => typeof entry === "string");
  const normalized = normalizeSelectedRulePacks(ids);
  return normalized.ok
    ? { configured: true, rulepacks: normalized.rulepacks }
    : { configured: false, rulepacks: [...MANDATORY_RULE_PACKS] };
}

function readStoredSampleReview(
  rows: readonly { key: string; value: unknown }[],
): OnboardingSampleReviewRecord | undefined {
  const row = rows.find((item) => item.key === SETTING_SAMPLE_REVIEW);
  if (row === undefined || typeof row.value !== "object" || row.value === null) return undefined;
  const record = row.value as Record<string, unknown>;
  if (
    typeof record.repo === "string" &&
    typeof record.prNumber === "number" &&
    typeof record.headSha === "string" &&
    typeof record.prUrl === "string" &&
    typeof record.triggeredAt === "string"
  ) {
    return {
      repo: record.repo,
      prNumber: record.prNumber,
      headSha: record.headSha,
      prUrl: record.prUrl,
      triggeredAt: record.triggeredAt,
    };
  }
  return undefined;
}

/** SQS FIFO enqueue helper for onboarding sample PR reviews (`JOB_QUEUE_URL`). */
export function sqsOnboardingReviewQueue(
  sqs: Pick<SQSClient, "send">,
  queueUrl: string,
): (job: ReviewJob) => Promise<void> {
  return async (job) => {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(job),
        MessageGroupId: fifoId(reviewJobGroupId(job)),
        MessageDeduplicationId: fifoId(job.deliveryId),
      }),
    );
  };
}

export interface DrizzleOnboardingServiceDeps {
  db: unknown;
  tenantId?: string;
  multiTenant?: boolean;
  settings?: SettingsStore;
  bootstraps?: {
    store: BootstrapStore;
    maxPrs: number;
    refusal?: string;
  };
  enqueueSampleReview?: (job: ReviewJob) => Promise<void>;
  now?: () => Date;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** Tenant-scoped Postgres + SQS onboarding wizard service (`NIC-1557`). */
export function drizzleOnboardingService(deps: DrizzleOnboardingServiceDeps): OnboardingService {
  const tenantId = deps.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const clock = deps.now ?? (() => new Date());
  const db = deps.db as Database;

  async function buildState(context: OnboardingRequestContext): Promise<OnboardingState> {
    const role = resolveRole(context.session, context.activeRole);
    const tenant = await findTenantById(db, tenantId);
    const repoRows = await listTenantRepositories(db, tenantId).catch(() => []);
    const visibleSet = new Set(context.session.repos.map((repo) => repo.toLowerCase()));

    let repositories: OnboardingRepositoryItem[];
    if (repoRows.length > 0 || deps.multiTenant === true) {
      repositories = repoRows
        .filter((row) => visibleSet.has(row.repo.toLowerCase()))
        .map((row) => ({
          repo: row.repo.toLowerCase(),
          private: row.private,
          enabled: row.enabled,
        }));
    } else {
      repositories = [...visibleSet].sort().map((repo) => ({
        repo,
        private: false,
        enabled: true,
      }));
    }

    const enabledRepos = repositories.filter((r) => r.enabled).map((r) => r.repo);
    const settingRows = deps.settings === undefined ? [] : await deps.settings.list();
    const rulePacksInfo = readStoredRulePacks(settingRows);
    const reposConfirmed = settingRows.some(
      (row) => row.key === SETTING_REPOS_CONFIRMED && row.value === true,
    );
    const lastSampleReview = readStoredSampleReview(settingRows);

    const recentBootstraps =
      deps.bootstraps !== undefined && enabledRepos.length > 0
        ? await deps.bootstraps.store.recent(enabledRepos, 20)
        : [];
    const openPulls = await listTenantOpenPullRequests(db, tenantId, enabledRepos, 20).catch(
      () => [],
    );

    const orgLogin = tenant?.login ?? context.session.orgs[0] ?? context.session.login;
    return {
      organization: {
        tenantId,
        login: orgLogin,
        status: tenant?.status ?? "active",
        ...(tenant?.githubInstallationId === null || tenant?.githubInstallationId === undefined
          ? {}
          : { installationId: tenant.githubInstallationId }),
        activeRole: role,
      },
      defaults: {
        shadow: context.shadow,
        incrementalReviews: true,
        statusLabels: true,
        commercialPool: deps.multiTenant === true,
        rulepacks: rulePacksInfo.rulepacks,
      },
      repositories,
      availableRulePacks: BUILTIN_RULE_PACK_CATALOG,
      selectedRulePacks: rulePacksInfo.rulepacks,
      bootstrapAvailable: deps.bootstraps !== undefined && deps.bootstraps.refusal === undefined,
      ...(deps.bootstraps?.refusal === undefined
        ? {}
        : { bootstrapRefusal: deps.bootstraps.refusal }),
      bootstraps: recentBootstraps.map(toBootstrapView),
      candidateOpenPulls: openPulls.map((pr) => ({
        repo: pr.repo,
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        author: pr.author,
        updatedAt: pr.updatedAt.toISOString(),
        prUrl: `https://github.com/${pr.repo}/pull/${pr.prNumber}`,
      })),
      ...(lastSampleReview === undefined ? {} : { lastSampleReview }),
      checklist: {
        orgConfirmed: true,
        reposConfigured: reposConfirmed || repositories.some((r) => r.enabled),
        rulePacksConfigured: rulePacksInfo.configured,
        bootstrapTriggered: recentBootstraps.length > 0,
        sampleReviewTriggered: lastSampleReview !== undefined,
      },
    };
  }

  return {
    async getState(context) {
      return json(200, await buildState(context));
    },

    async saveRepositories(context) {
      const role = resolveRole(context.session, context.activeRole);
      if (role !== "owner") {
        return json(403, {
          error: "Only an organization owner may update onboarding repositories.",
        });
      }
      const parsed = parseJsonBody(context.body, saveRepositoriesSchema);
      if (!parsed.ok) return parsed.response;

      const at = clock();
      const repoRows = await listTenantRepositories(db, tenantId).catch(() => []);
      const knownRepos = new Set(repoRows.map((row) => row.repo.toLowerCase()));
      const visibleSet = new Set(context.session.repos.map((repo) => repo.toLowerCase()));
      const updates = parsed.data.repositories.map((entry) => ({
        repo: entry.repo.toLowerCase(),
        enabled: entry.enabled,
      }));
      for (const update of updates) {
        if (!knownRepos.has(update.repo) || !visibleSet.has(update.repo)) {
          return json(404, { error: `Unknown repository for active tenant: ${update.repo}` });
        }
      }

      await setTenantRepositoriesEnabled(db, tenantId, updates, at);
      if (deps.settings !== undefined) {
        await deps.settings.change(
          SETTING_REPOS_CONFIRMED,
          true,
          { login: context.session.login, source: "session" },
          () => undefined,
        );
      }
      deps.log("onboarding repositories saved", {
        tenantId,
        enabledCount: updates.filter((u) => u.enabled).length,
        totalCount: updates.length,
      });
      return json(200, await buildState(context));
    },

    async saveRulePacks(context) {
      const role = resolveRole(context.session, context.activeRole);
      if (role !== "owner") {
        return json(403, { error: "Only an organization owner may update default rule packs." });
      }
      if (deps.settings === undefined) {
        return json(404, { error: "settings unavailable" });
      }
      const parsed = parseJsonBody(context.body, saveRulePacksSchema);
      if (!parsed.ok) return parsed.response;
      const normalized = normalizeSelectedRulePacks(parsed.data.rulepacks);
      if (!normalized.ok) {
        return json(400, { error: `Unknown rule pack(s): ${normalized.unknown.join(", ")}` });
      }

      const changed = await deps.settings.change(
        SETTING_RULEPACKS,
        normalized.rulepacks,
        { login: context.session.login, source: "session" },
        () => undefined,
      );
      if ("refused" in changed) {
        return json(400, { error: changed.refused });
      }
      deps.log("onboarding rulepacks saved", {
        tenantId,
        rulepacks: normalized.rulepacks,
      });
      return json(200, { rulepacks: normalized.rulepacks, state: await buildState(context) });
    },

    async triggerBootstrap(context) {
      if (deps.bootstraps === undefined) {
        return json(404, { error: "Review-history learning is not configured." });
      }
      if (deps.bootstraps.refusal !== undefined) {
        return json(409, { error: deps.bootstraps.refusal });
      }
      const parsed = parseJsonBody(context.body, triggerBootstrapSchema, true);
      if (!parsed.ok) return parsed.response;

      const role = resolveRole(context.session, context.activeRole);
      const stateBefore = await buildState(context);
      const enabledSet = new Set(
        stateBefore.repositories.filter((r) => r.enabled).map((r) => r.repo),
      );
      const writeSet = new Set(context.session.writeRepos.map((repo) => repo.toLowerCase()));
      const canTrigger = (repo: string) => role === "owner" || writeSet.has(repo);
      const requestedRepos =
        parsed.data.repositories === undefined
          ? [...enabledSet].filter(canTrigger)
          : [...new Set(parsed.data.repositories.map((repo) => repo.toLowerCase()))];

      for (const repo of requestedRepos) {
        if (!enabledSet.has(repo)) {
          return json(404, { error: `Repository is not enabled for onboarding: ${repo}` });
        }
        if (!canTrigger(repo)) {
          return json(403, { error: `Write access is required on ${repo} to start learning.` });
        }
      }
      if (requestedRepos.length === 0) {
        return json(400, {
          error: "Select and enable at least one repository with write access first.",
        });
      }

      const started: OnboardingBootstrapView[] = [];
      const alreadyRunning: OnboardingBootstrapView[] = [];
      for (const repo of requestedRepos) {
        const res = await deps.bootstraps.store.request({
          repo,
          requestedBy: context.session.login,
          maxPrs: deps.bootstraps.maxPrs,
          maxCostUsd: BOOTSTRAP_DEFAULTS.maxCostUsdLimit,
          resume: false,
        });
        if (res.created) started.push(toBootstrapView(res.bootstrap));
        else alreadyRunning.push(toBootstrapView(res.active));
      }

      deps.log("onboarding bootstrap requested", {
        tenantId,
        started: started.length,
        alreadyRunning: alreadyRunning.length,
      });
      return json(202, {
        started,
        alreadyRunning,
        state: await buildState(context),
      });
    },

    async triggerSampleReview(context) {
      const parsed = parseJsonBody(context.body, triggerSampleReviewSchema);
      if (!parsed.ok) return parsed.response;
      const repo = parsed.data.repo.toLowerCase();
      const prNumber = parsed.data.prNumber;
      const role = resolveRole(context.session, context.activeRole);
      const visibleSet = new Set(context.session.repos.map((r) => r.toLowerCase()));
      const writeSet = new Set(context.session.writeRepos.map((r) => r.toLowerCase()));
      if (!visibleSet.has(repo)) {
        return json(404, { error: `Repository not found: ${repo}` });
      }
      if (role !== "owner" && !writeSet.has(repo)) {
        return json(403, { error: `Write access or org owner role is required for ${repo}.` });
      }

      const repoRows = await listTenantRepositories(db, tenantId).catch(() => []);
      if (repoRows.length > 0 || deps.multiTenant === true) {
        const matched = repoRows.find((r) => r.repo.toLowerCase() === repo);
        if (matched === undefined || !matched.enabled) {
          return json(404, { error: `Repository is not enabled for active tenant: ${repo}` });
        }
      }

      const openPulls = await listTenantOpenPullRequests(db, tenantId, [repo], 100).catch(() => []);
      const openPr = openPulls.find((p) => p.repo === repo && p.prNumber === prNumber);
      if (openPr === undefined) {
        return json(404, {
          error: `No open pull request #${prNumber} found for ${repo}. Open a PR or push a commit to sync.`,
        });
      }

      const tenant = await findTenantById(db, tenantId);
      const installationId = tenant?.githubInstallationId;
      if (installationId === null || installationId === undefined) {
        return json(409, {
          error: "Active GitHub App installation is required to trigger reviews.",
        });
      }
      if (deps.enqueueSampleReview === undefined) {
        return json(409, { error: "Sample review queue is not configured in this deployment." });
      }

      const at = clock();
      const deliveryId = `onboarding-${randomToken(12)}`;
      const job: ReviewJob = {
        installationId,
        ...(deps.multiTenant === true ? { tenantId } : {}),
        repo,
        prNumber,
        headSha: openPr.headSha,
        kind: "pr_updated",
        requested: "full_review",
        actor: context.session.login,
        receivedAt: at.toISOString(),
        // The head above can be behind a push still waiting to start, which this must not stop.
        eventAt: BEFORE_ANY_EVENT,
        deliveryId,
      };
      await deps.enqueueSampleReview(job);

      const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
      const record: OnboardingSampleReviewRecord = {
        repo,
        prNumber,
        headSha: openPr.headSha,
        prUrl,
        triggeredAt: at.toISOString(),
      };
      if (deps.settings !== undefined) {
        await deps.settings.change(
          SETTING_SAMPLE_REVIEW,
          record,
          { login: context.session.login, source: "session" },
          () => undefined,
        );
      }

      deps.log("onboarding sample review queued", {
        tenantId,
        repo,
        prNumber,
        deliveryId,
      });

      return json(202, {
        queued: true,
        ...record,
        deliveryId,
        state: await buildState(context),
      });
    },
  };
}

/** Handles `/api/onboarding*` routes; returns undefined when path does not match. */
export async function handleOnboardingRoute(
  service: OnboardingService | undefined,
  context: OnboardingRequestContext,
  method: string,
  path: string,
): Promise<DashboardResponse | undefined> {
  if (path !== ONBOARDING_PATHS.state && !path.startsWith(`${ONBOARDING_PATHS.state}/`)) {
    return undefined;
  }
  if (service === undefined) return json(404, { error: "not found" });
  const key = `${method} ${path}`;
  switch (key) {
    case `GET ${ONBOARDING_PATHS.state}`:
      return service.getState(context);
    case `POST ${ONBOARDING_PATHS.repositories}`:
      return service.saveRepositories(context);
    case `POST ${ONBOARDING_PATHS.rulePacks}`:
      return service.saveRulePacks(context);
    case `POST ${ONBOARDING_PATHS.bootstrap}`:
      return service.triggerBootstrap(context);
    case `POST ${ONBOARDING_PATHS.sampleReview}`:
      return service.triggerSampleReview(context);
    default:
      return undefined;
  }
}
