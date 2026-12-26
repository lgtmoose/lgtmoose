import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import {
  DEFAULT_TENANT_ID,
  listActiveInstallationTenants,
  listTenantRepositories,
  readSettingOverrides,
  resolveTenantForInstallation,
} from "@lgtmoose/db";
import { withPrintableErrors } from "@lgtmoose/db/errors";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { databasePool, parseSecret, readSecret } from "./database.js";
import { readLearningsSyncEnv } from "./env.js";
import {
  syncLearnings,
  type LearningsSyncCounts,
  type LearningsSyncDeps,
  type LearningsSyncGitHub,
} from "./learnings-sync.js";
import { drizzleLearningSyncStore, githubLearningsSync } from "./learnings-sync-aws.js";
import { log, logTenantGateDrop } from "./log.js";
import { RUNTIME_READS, readRuntimeFile, runtimeWithOverrides } from "./runtime-settings.js";

/**
 * The learnings sync Lambda (NIC-838), run daily on its own schedule, so it never holds up the
 * reconciler. Like the reconciler, it runs in the VPC for the database and reaches GitHub as
 * the App; it makes no model calls. Each run starts work (listing, settling merged sync PRs and
 * syncing due repositories) for `SYNC_BUDGET_MS` from its start, well inside the Lambda's
 * timeout, and the next run picks up the rest.
 */

/** Each GitHub call gives up after this long. */
const GITHUB_TIMEOUT_MS = 30_000;

/** Work is started for this long from the start of a run; the Lambda's timeout is 15 minutes. */
const SYNC_BUDGET_MS = 10 * 60_000;

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

/** The database, and every dep but shadow mode, which each run reads (NIC-1408). */
type SyncParts = {
  db: ReturnType<typeof drizzle>;
  multiTenant: boolean;
  github: LearningsSyncGitHub;
  deps(tenantId?: string, githubOverride?: LearningsSyncGitHub): Omit<LearningsSyncDeps, "shadow">;
};

let deps: Promise<SyncParts> | undefined;

/** Built once per container: the pool outlives invocations. */
function syncDeps(): Promise<SyncParts> {
  deps ??= (async () => {
    const env = readLearningsSyncEnv(process.env);
    if ("missing" in env) {
      throw new Error(`Missing environment variables: ${env.missing.join(", ")}`);
    }
    const secrets = new SecretsManagerClient({});
    const app = parseSecret(
      appSecretSchema,
      await readSecret(secrets, env.githubAppSecretArn),
      "GitHub App",
    );
    const pool = await databasePool(secrets, env.databaseSecretArn, env.databaseName, 1);
    // An idle connection can drop while the container is frozen; the next query reconnects.
    pool.on("error", (error) => log("database connection dropped", { error: error.message }));
    const db = drizzle({ client: pool });
    const baseGithub = githubLearningsSync(app, { timeoutMs: GITHUB_TIMEOUT_MS, log });
    return {
      db,
      multiTenant: env.multiTenant === true,
      github: baseGithub,
      deps: (tenantId: string = DEFAULT_TENANT_ID, githubOverride?: LearningsSyncGitHub) => ({
        github: githubOverride ?? baseGithub,
        store: drizzleLearningSyncStore(db, undefined, tenantId),
        learnings: drizzleLearningStore(db, undefined, tenantId),
        allowedOrgs: env.allowedOrgs,
        ...(env.multiTenant === true ? { multiTenant: true } : {}),
        budgetMs: SYNC_BUDGET_MS,
        log,
      }),
    };
  })().catch((error: unknown) => {
    // Try again on the next invocation rather than keep a failed setup.
    deps = undefined;
    throw error;
  });
  return deps;
}

function addCounts(total: LearningsSyncCounts, part: LearningsSyncCounts): void {
  for (const key of Object.keys(total) as (keyof LearningsSyncCounts)[]) {
    total[key] += part[key];
  }
}

export async function syncLearningsMultiTenant<TInstallation extends { id: number }>(deps: {
  installations: () => Promise<readonly TInstallation[]>;
  activeTenants: () => Promise<
    readonly { tenantId: string; githubInstallationId: number; login: string }[]
  >;
  resolveTenant: (
    installationId: number,
  ) => Promise<Awaited<ReturnType<typeof resolveTenantForInstallation>>>;
  enabledRepos: (tenantId: string) => Promise<readonly { repo: string }[]>;
  runTenant: (
    tenant: { tenantId: string; githubInstallationId: number; login: string },
    installation: TInstallation,
    allowedRepos: ReadonlySet<string> | undefined,
  ) => Promise<LearningsSyncCounts>;
  log: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<LearningsSyncCounts> {
  const total: LearningsSyncCounts = {
    reposChecked: 0,
    disabled: 0,
    skippedPermission: 0,
    unchanged: 0,
    pullsUpdated: 0,
    pullsClosed: 0,
    learningsRetired: 0,
    deferred: 0,
    expired: 0,
    suspended: 0,
    errors: 0,
  };
  const appInstallations = await deps.installations();
  const byInstallId = new Map(appInstallations.map((inst) => [inst.id, inst]));
  const activeTenants = await deps.activeTenants();
  const activeIds = new Set(activeTenants.map((tenant) => tenant.githubInstallationId));

  for (const inst of appInstallations) {
    if (activeIds.has(inst.id)) continue;
    try {
      const decision = await deps.resolveTenant(inst.id);
      if (!decision.allowed) {
        logTenantGateDrop((message, fields) => deps.log(message, fields), {
          component: "learnings-sync",
          reason: decision.reason,
          installationId: inst.id,
          ...(decision.tenantId === undefined ? {} : { tenantId: decision.tenantId }),
          ...(decision.status === undefined ? {} : { status: decision.status }),
        });
      }
    } catch (error) {
      total.errors += 1;
      deps.log("learnings sync: inactive installation check failed", {
        installationId: inst.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const tenant of activeTenants) {
    const installation = byInstallId.get(tenant.githubInstallationId);
    if (installation === undefined) continue;
    try {
      const syncedRepos = await deps.enabledRepos(tenant.tenantId);
      const allowedRepos =
        syncedRepos.length === 0
          ? undefined
          : new Set(syncedRepos.map((row) => row.repo.toLowerCase()));
      const counts = await deps.runTenant(tenant, installation, allowedRepos);
      addCounts(total, counts);
    } catch (error) {
      total.errors += 1;
      deps.log("learnings sync: tenant pass failed", {
        tenantId: tenant.tenantId,
        installationId: tenant.githubInstallationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return total;
}

async function handle(): Promise<LearningsSyncCounts> {
  const parts = await syncDeps();
  const runtimeFile = readRuntimeFile(process.env, RUNTIME_READS.learningsSync);
  if (!parts.multiTenant) {
    // Runtime settings (NIC-1408): read as each run starts, so a change applies to the next.
    const runtime = runtimeWithOverrides(runtimeFile, await readSettingOverrides(parts.db));
    return syncLearnings({
      ...parts.deps(),
      shadow: runtime.shadow,
      commandAliases: runtime.commandAliases,
    });
  }

  return syncLearningsMultiTenant({
    installations: () => parts.github.installations(),
    activeTenants: () => listActiveInstallationTenants(parts.db),
    resolveTenant: (installationId) =>
      resolveTenantForInstallation(parts.db, { githubInstallationId: installationId }),
    enabledRepos: (tenantId) => listTenantRepositories(parts.db, tenantId),
    runTenant: async (tenant, installation, allowedRepos) => {
      const slugFn = parts.github.slug;
      const tenantGithub: LearningsSyncGitHub = {
        ...(slugFn === undefined ? {} : { slug: () => slugFn() }),
        installations: async () => [installation],
        forInstallation: async (installationId) => {
          const ig = await parts.github.forInstallation(installationId);
          if (allowedRepos === undefined) return ig;
          return {
            ...ig,
            repositories: async () =>
              (await ig.repositories()).filter((item) => allowedRepos.has(item.repo.toLowerCase())),
          };
        },
      };
      const runtime = runtimeWithOverrides(
        runtimeFile,
        await readSettingOverrides(parts.db, tenant.tenantId),
      );
      return syncLearnings({
        ...parts.deps(tenant.tenantId, tenantGithub),
        shadow: runtime.shadow,
        commandAliases: runtime.commandAliases,
      });
    },
    log,
  });
}

export const handler = withPrintableErrors(handle);
