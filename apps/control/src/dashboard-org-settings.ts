import { DEFAULT_OVERAGE_UNIT_PRICE_USD } from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  assertTenantId,
  buildLinearTicketSecretName,
  findTenantById,
  getTenantBudgetConfig,
  getTenantTicketCredential,
  listTenantMembers,
  listTenantRepositories,
  normalizeLinearTeamKeys,
  removeTenantTicketCredential,
  setTenantRepositoriesEnabled,
  updateTenantMemberDashboardRole,
  updateTenantSpendLimits,
  upsertTenantTicketCredential,
  validateLinearApiKeyLast4,
  type TenantMemberRole,
  type TenantPlan,
} from "@lgtmoose/db";
import {
  BUILTIN_RULE_PACK_CATALOG,
  MANDATORY_RULE_PACKS,
  normalizeSelectedRulePacks,
  type BuiltinRulePackSummary,
} from "@lgtmoose/roles";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { z } from "zod";
import { json, type DashboardResponse } from "./dashboard-http.js";
import { INTERNAL_SETTING_PREFIX, type SettingsStore } from "./dashboard-settings.js";
import type { DashboardSession } from "./dashboard-store.js";
import type { TicketSecretStore } from "./ticket-credentials.js";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/**
 * Cloud Organization Settings API (`NIC-1566`, owner-only in multi-tenant Cloud mode):
 * - `GET  /api/org/settings`
 * - `POST /api/org/settings/repositories`
 * - `POST /api/org/settings/rule-packs`
 * - `POST /api/org/settings/tickets/linear`
 * - `POST /api/org/settings/tickets/linear/remove`
 * - `POST /api/org/settings/spend`
 * - `POST /api/org/settings/members`
 */

const MAX_BODY = 64 * 1024;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SETTING_REPOS_CONFIRMED = `${INTERNAL_SETTING_PREFIX}repos_confirmed`;
const SETTING_RULEPACKS = `${INTERNAL_SETTING_PREFIX}rulepacks`;

export const ORG_SETTINGS_PATHS = {
  root: "/api/org/settings",
  repositories: "/api/org/settings/repositories",
  rulePacks: "/api/org/settings/rule-packs",
  linearSave: "/api/org/settings/tickets/linear",
  linearRemove: "/api/org/settings/tickets/linear/remove",
  spend: "/api/org/settings/spend",
  members: "/api/org/settings/members",
} as const;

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
  githubRole: TenantMemberRole;
  dashboardRole: TenantMemberRole;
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
    plan: TenantPlan;
    status: string;
    billingUrl?: string;
  };
  repositories: OrgSettingsRepositoryItem[];
  availableRulePacks: readonly BuiltinRulePackSummary[];
  selectedRulePacks: string[];
  tickets: {
    linear: OrgSettingsLinearTicketView;
  };
  spend: OrgSettingsSpendView;
  members: OrgSettingsMemberView[];
}

export interface OrgSettingsRequestContext {
  session: DashboardSession;
  activeRole?: TenantMemberRole | undefined;
  body?: string | undefined;
}

export interface OrgSettingsService {
  getState(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
  saveRepositories(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
  saveRulePacks(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
  saveLinearTicket(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
  removeLinearTicket(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
  saveSpendCaps(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
  updateMemberRole(context: OrgSettingsRequestContext): Promise<DashboardResponse>;
}

const repositoriesSchema = z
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

const rulePacksSchema = z
  .object({
    rulepacks: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
    /** The list the page loaded: nothing is saved when another one is stored by now. */
    was: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  })
  .strict();

const linearTicketSchema = z
  .object({
    apiKey: z.string().trim().min(16).max(512),
    teamKeys: z.array(z.string().trim().min(1).max(32)).max(50).optional().default([]),
  })
  .strict();

const spendCapValue = z.number().finite().min(0).max(1_000_000).nullable().optional();
const spendSchema = z
  .object({
    monthlyUsd: spendCapValue,
    perRepoMonthlyUsd: spendCapValue,
    overageCapUsd: spendCapValue,
    overageEnabled: z.boolean().optional(),
  })
  .strict();

const memberRoleSchema = z
  .object({
    memberId: z.string().uuid().optional(),
    githubUserId: z.number().int().positive().optional(),
    login: z.string().trim().min(1).max(100).optional(),
    role: z.enum(["owner", "member"]),
  })
  .strict()
  .refine(
    (v) => v.memberId !== undefined || v.githubUserId !== undefined || v.login !== undefined,
    "Specify memberId, githubUserId, or login.",
  );

function resolveOwnerRole(
  session: DashboardSession,
  activeRole?: TenantMemberRole,
): TenantMemberRole {
  if (activeRole !== undefined) return activeRole;
  return session.ownerOrgs.length > 0 ? "owner" : "member";
}

function parseJsonBody<T>(
  raw: string | undefined,
  schema: z.ZodType<T>,
): { ok: true; data: T } | { ok: false; response: DashboardResponse } {
  if (raw === undefined || raw.trim() === "") {
    return { ok: false, response: json(400, { error: "bad body" }) };
  }
  if (raw.length > MAX_BODY) {
    return { ok: false, response: json(400, { error: "body too large" }) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: json(400, { error: "bad body" }) };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      response: json(400, { error: result.error.issues[0]?.message ?? "invalid request" }),
    };
  }
  return { ok: true, data: result.data };
}

/** Validates an optional hosted billing portal URL, allowing strictly HTTPS targets. */
export function resolveBillingPortalUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function readStoredRulePacks(rows: readonly { key: string; value: unknown }[]): string[] {
  return rulePacksOf(rows.find((item) => item.key === SETTING_RULEPACKS)?.value);
}

/** The rule packs a stored value stands for; the mandatory ones when nothing valid is stored. */
function rulePacksOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [...MANDATORY_RULE_PACKS];
  const ids = value.filter((entry): entry is string => typeof entry === "string");
  const normalized = normalizeSelectedRulePacks(ids);
  return normalized.ok ? normalized.rulepacks : [...MANDATORY_RULE_PACKS];
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const [one, other] = [new Set(a), new Set(b)];
  return one.size === other.size && [...one].every((id) => other.has(id));
}

export interface DrizzleOrgSettingsServiceDeps {
  db: AnyPgDb;
  tenantId?: string;
  multiTenant?: boolean;
  settings?: SettingsStore;
  ticketSecrets?: TicketSecretStore;
  billingUrl?: string | undefined;
  now?: () => Date;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** Tenant-scoped Postgres + KMS Secrets Manager org settings service (`NIC-1566`). */
export function drizzleOrgSettingsService(deps: DrizzleOrgSettingsServiceDeps): OrgSettingsService {
  const tenantId = deps.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const clock = deps.now ?? (() => new Date());
  const billingUrl = resolveBillingPortalUrl(deps.billingUrl);

  async function buildState(context: OrgSettingsRequestContext): Promise<OrgSettingsState> {
    const [tenant, repoRows, settingRows, ticketRow, memberRows, budgets] = await Promise.all([
      findTenantById(deps.db, tenantId),
      listTenantRepositories(deps.db, tenantId),
      deps.settings === undefined ? Promise.resolve([]) : deps.settings.list(),
      getTenantTicketCredential(deps.db, tenantId, "linear"),
      listTenantMembers(deps.db, tenantId),
      getTenantBudgetConfig(deps.db, tenantId),
    ]);

    const visibleSet = new Set(context.session.repos.map((r) => r.toLowerCase()));
    const repositories: OrgSettingsRepositoryItem[] =
      repoRows.length > 0 || deps.multiTenant === true
        ? repoRows
            .filter((row) => visibleSet.has(row.repo.toLowerCase()))
            .map((row) => ({
              repo: row.repo.toLowerCase(),
              private: row.private,
              enabled: row.enabled,
            }))
        : [...visibleSet].sort().map((repo) => ({ repo, private: false, enabled: true }));

    const selectedRulePacks = readStoredRulePacks(settingRows);
    const linearView: OrgSettingsLinearTicketView =
      ticketRow === undefined || ticketRow.status === "removed"
        ? {
            configured: false,
            status: ticketRow?.status ?? "none",
            teamKeys: [],
            ...(ticketRow?.updatedBy ? { updatedBy: ticketRow.updatedBy } : {}),
            ...(ticketRow?.updatedAt ? { updatedAt: ticketRow.updatedAt.toISOString() } : {}),
          }
        : {
            configured: ticketRow.status === "active",
            status: ticketRow.status,
            keyLast4: ticketRow.keyLast4,
            teamKeys: ticketRow.teamKeys,
            ...(ticketRow.updatedBy ? { updatedBy: ticketRow.updatedBy } : {}),
            updatedAt: ticketRow.updatedAt.toISOString(),
          };

    return {
      organization: {
        tenantId,
        login: tenant?.login ?? context.session.orgs[0] ?? context.session.login,
        plan: budgets.plan,
        status: tenant?.status ?? "active",
        ...(billingUrl === undefined ? {} : { billingUrl }),
      },
      repositories,
      availableRulePacks: BUILTIN_RULE_PACK_CATALOG,
      selectedRulePacks,
      tickets: {
        linear: linearView,
      },
      spend: {
        ...(budgets.dailyUsd === undefined ? {} : { dailyUsd: budgets.dailyUsd }),
        ...(budgets.monthlyUsd === undefined ? {} : { monthlyUsd: budgets.monthlyUsd }),
        ...(budgets.perRepoMonthlyUsd === undefined
          ? {}
          : { perRepoMonthlyUsd: budgets.perRepoMonthlyUsd }),
        ...(budgets.overageCapUsd === undefined ? {} : { overageCapUsd: budgets.overageCapUsd }),
        overageEnabled: budgets.overageEnabled === true,
        overageUnitPriceUsd: DEFAULT_OVERAGE_UNIT_PRICE_USD,
      },
      members: memberRows.map((m) => ({
        id: m.id,
        githubUserId: m.githubUserId,
        login: m.login,
        githubRole: m.githubRole,
        dashboardRole: m.dashboardRole,
        lastSeenAt: m.lastSeenAt.toISOString(),
        ...(m.updatedBy ? { updatedBy: m.updatedBy } : {}),
        updatedAt: m.updatedAt.toISOString(),
      })),
    };
  }

  function requireOwner(context: OrgSettingsRequestContext): DashboardResponse | undefined {
    if (resolveOwnerRole(context.session, context.activeRole) !== "owner") {
      return json(403, { error: "Only an organization owner may manage organization settings." });
    }
    return undefined;
  }

  return {
    async getState(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      return json(200, await buildState(context));
    },

    async saveRepositories(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      const parsed = parseJsonBody(context.body, repositoriesSchema);
      if (!parsed.ok) return parsed.response;

      const at = clock();
      const repoRows = await listTenantRepositories(deps.db, tenantId);
      const knownRepos = new Set(repoRows.map((row) => row.repo.toLowerCase()));
      const visibleSet = new Set(context.session.repos.map((r) => r.toLowerCase()));
      const updates = parsed.data.repositories.map((entry) => ({
        repo: entry.repo.toLowerCase(),
        enabled: entry.enabled,
      }));
      for (const update of updates) {
        if (!knownRepos.has(update.repo) || !visibleSet.has(update.repo)) {
          return json(404, { error: `Unknown repository for active tenant: ${update.repo}` });
        }
      }

      await setTenantRepositoriesEnabled(deps.db, tenantId, updates, at);
      if (deps.settings !== undefined) {
        await deps.settings.change(
          SETTING_REPOS_CONFIRMED,
          true,
          { login: context.session.login, source: "session" },
          () => undefined,
        );
      }
      deps.log("org settings repositories saved", {
        tenantId,
        enabledCount: updates.filter((u) => u.enabled).length,
        totalCount: updates.length,
      });
      return json(200, await buildState(context));
    },

    async saveRulePacks(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      if (deps.settings === undefined) {
        return json(404, { error: "settings unavailable" });
      }
      const parsed = parseJsonBody(context.body, rulePacksSchema);
      if (!parsed.ok) return parsed.response;

      const normalized = normalizeSelectedRulePacks(parsed.data.rulepacks);
      if (!normalized.ok) {
        return json(400, { error: `Unknown rule pack(s): ${normalized.unknown.join(", ")}` });
      }

      const { was } = parsed.data;
      const conflict: { rulepacks?: string[] } = {};
      const changed = await deps.settings.change(
        SETTING_RULEPACKS,
        normalized.rulepacks,
        { login: context.session.login, source: "session" },
        (_overrides, _stored, before) => {
          const stored = rulePacksOf(before);
          if (was === undefined || sameIds(was, stored)) return undefined;
          conflict.rulepacks = stored;
          return "The rule packs were changed since this page loaded.";
        },
      );
      if ("refused" in changed) {
        if (conflict.rulepacks !== undefined) {
          return json(409, { error: changed.refused, rulepacks: conflict.rulepacks });
        }
        return json(400, { error: changed.refused });
      }
      deps.log("org settings rulepacks saved", {
        tenantId,
        rulepacks: normalized.rulepacks,
      });
      return json(200, { rulepacks: normalized.rulepacks, state: await buildState(context) });
    },

    async saveLinearTicket(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      if (deps.ticketSecrets === undefined) {
        return json(409, {
          error: "Linear credential storage is not configured in this deployment.",
        });
      }
      const parsed = parseJsonBody(context.body, linearTicketSchema);
      if (!parsed.ok) return parsed.response;

      let keyLast4: string;
      let teamKeys: string[];
      try {
        keyLast4 = validateLinearApiKeyLast4(parsed.data.apiKey);
        teamKeys = normalizeLinearTeamKeys(parsed.data.teamKeys);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : String(error) });
      }

      const secretName = buildLinearTicketSecretName(tenantId);
      const { secretArn } = await deps.ticketSecrets.store({
        tenantId,
        secretName,
        apiKey: parsed.data.apiKey,
      });

      const at = clock();
      await upsertTenantTicketCredential(deps.db, tenantId, {
        secretArn,
        keyLast4,
        teamKeys,
        status: "active",
        updatedBy: context.session.login,
        now: at,
      });

      deps.log("org settings linear credential saved", {
        tenantId,
        keyLast4,
        teamCount: teamKeys.length,
      });
      return json(200, await buildState(context));
    },

    async removeLinearTicket(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      const now = clock();
      const existing = await getTenantTicketCredential(deps.db, tenantId, "linear");
      if (deps.ticketSecrets !== undefined) {
        await deps.ticketSecrets.remove(
          existing?.secretArn ?? buildLinearTicketSecretName(tenantId),
        );
      }
      await removeTenantTicketCredential(deps.db, tenantId, {
        updatedBy: context.session.login,
        now,
      });
      if (deps.settings !== undefined) {
        const stored = await deps.settings.list();
        for (const row of stored) {
          if (row.key.startsWith("tickets.")) {
            await deps.settings.change(
              row.key,
              undefined,
              { login: context.session.login, source: "session" },
              () => undefined,
            );
          }
        }
      }
      deps.log("org settings linear credential removed", { tenantId });
      return json(200, await buildState(context));
    },

    async saveSpendCaps(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      const parsed = parseJsonBody(context.body, spendSchema);
      if (!parsed.ok) return parsed.response;

      const existingBudgets = await getTenantBudgetConfig(deps.db, tenantId);
      const nextEnabled = parsed.data.overageEnabled ?? existingBudgets.overageEnabled === true;
      if (nextEnabled) {
        const nextCap =
          parsed.data.overageCapUsd === undefined
            ? existingBudgets.overageCapUsd
            : parsed.data.overageCapUsd;
        if (nextCap === undefined || nextCap === null || nextCap <= 0) {
          return json(400, {
            error:
              "Set a positive monthly overage cap (USD) before enabling pay-as-you-go overage.",
          });
        }
      }

      const updated = await updateTenantSpendLimits(deps.db, tenantId, parsed.data, clock());
      if (updated === undefined) {
        return json(404, { error: "Active organization tenant not found." });
      }
      deps.log("org settings spend caps saved", {
        tenantId,
        hasMonthly: parsed.data.monthlyUsd !== undefined,
        hasPerRepo: parsed.data.perRepoMonthlyUsd !== undefined,
        hasOverage: parsed.data.overageCapUsd !== undefined,
        ...(parsed.data.overageEnabled === undefined
          ? {}
          : { overageEnabled: parsed.data.overageEnabled }),
      });
      return json(200, await buildState(context));
    },

    async updateMemberRole(context) {
      const denied = requireOwner(context);
      if (denied !== undefined) return denied;
      const parsed = parseJsonBody(context.body, memberRoleSchema);
      if (!parsed.ok) return parsed.response;

      const result = await updateTenantMemberDashboardRole(deps.db, tenantId, {
        ...(parsed.data.memberId === undefined ? {} : { memberId: parsed.data.memberId }),
        ...(parsed.data.githubUserId === undefined
          ? {}
          : { githubUserId: parsed.data.githubUserId }),
        ...(parsed.data.login === undefined ? {} : { login: parsed.data.login }),
        dashboardRole: parsed.data.role,
        updatedBy: context.session.login,
        now: clock(),
      });
      if (!result.ok) {
        if (result.reason === "not_found") {
          return json(404, { error: "Organization member not found." });
        }
        return json(409, {
          error: "Cannot demote the last remaining organization owner.",
        });
      }
      deps.log("org settings member role updated", {
        tenantId,
        targetUserId: result.member.githubUserId,
        dashboardRole: result.member.dashboardRole,
      });
      return json(200, await buildState(context));
    },
  };
}

/** Handles `/api/org/settings*` routes; returns undefined when path does not match. */
export async function handleOrgSettingsRoute(
  service: OrgSettingsService | undefined,
  context: OrgSettingsRequestContext,
  method: string,
  path: string,
): Promise<DashboardResponse | undefined> {
  if (path !== ORG_SETTINGS_PATHS.root && !path.startsWith(`${ORG_SETTINGS_PATHS.root}/`)) {
    return undefined;
  }
  if (service === undefined) return json(404, { error: "not found" });
  const key = `${method} ${path}`;
  switch (key) {
    case `GET ${ORG_SETTINGS_PATHS.root}`:
      return service.getState(context);
    case `POST ${ORG_SETTINGS_PATHS.repositories}`:
      return service.saveRepositories(context);
    case `POST ${ORG_SETTINGS_PATHS.rulePacks}`:
      return service.saveRulePacks(context);
    case `POST ${ORG_SETTINGS_PATHS.linearSave}`:
      return service.saveLinearTicket(context);
    case `POST ${ORG_SETTINGS_PATHS.linearRemove}`:
      return service.removeLinearTicket(context);
    case `POST ${ORG_SETTINGS_PATHS.spend}`:
      return service.saveSpendCaps(context);
    case `POST ${ORG_SETTINGS_PATHS.members}`:
      return service.updateMemberRole(context);
    default:
      return undefined;
  }
}
