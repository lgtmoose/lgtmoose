import {
  applyRuntimeSettings,
  budgetsSchema,
  isCloudModeEnv,
  isRuntimeSettingKey,
  providerSettingOf,
  runtimeSettingInfo,
  runtimeSettingKeys,
  runtimeSettingRefusal,
  settingAt,
  tierPriceWarnings,
  type Budgets,
  type TierPriceWarning,
} from "@lgtmoose/config";
import { json, type DashboardRequest, type DashboardResponse } from "./dashboard-http.js";
import type { Asker } from "./dashboard-findings.js";
import type { DashboardDeps } from "./dashboard.js";
import { runtimeWithOverrides } from "./runtime-settings.js";
import { budgetsWithOverrides } from "./spend.js";

/**
 * Runtime settings (NIC-1408): the deploy file's values with an owner's overrides on top, read
 * and changed without a redeploy. The control tasks read them when they start, so a change
 * applies to the next task.
 *
 * - `GET /api/settings`: every runtime setting's effective value, whether it comes from the
 *   deploy file or the database, its default and its description. Any member of an allowed org.
 *   If a stored override is invalid, a 409 with zod's message (`error`) and the stored keys
 *   of current settings (`stored`). An owner also gets `ignored` (NIC-1474): the stored overrides
 *   for a provider the deploy file no longer has, which apply to nothing, so each can be unset.
 * - `PUT /api/settings/{key}` with `{"value": …}` sets an override; `DELETE` removes it, so the
 *   file's value applies again. Only an owner of an allowed org, and with a token, only a token
 *   GitHub shows can administer orgs (NIC-1414). A `PUT` is checked against the merged config
 *   before it's stored, and refused with zod's message if it's invalid, or with why the
 *   deployment has no such setting (`runtimeSettingRefusal`: a provider setting for a provider the
 *   deploy file doesn't have, say). A `DELETE` isn't, so an override a later release made invalid,
 *   or one for a provider since removed, can always be removed.
 * - Both answer with `priceWarnings` (NIC-1501, `tierPriceWarnings`): each billed provider's tier
 *   that runs a model its tier's default price isn't for, with no price of its own. A change's
 *   answer marks the ones it caused `created`, for the CLI to print.
 * - Every change is recorded in `setting_events` (in the same transaction, with the overrides
 *   before and after, who, and whether by session or token) and logged (`dashboard setting
 *   changed`) with who, the key, and the effective value before and after.
 *
 * With the session, writes come from the dashboard's own origin, as every write does; the CLI
 * sends a GitHub token instead (`dashboard-findings.ts`), and GitHub says what the person's role
 * is in each allowed org. Reading membership only takes `read:org`, which `gh auth token` and
 * many tools' tokens have, so a token's writes also need the `admin:org` or `write:org` scope,
 * read as the findings answers read `repo` (`X-OAuth-Scopes`). GitHub doesn't report a
 * fine-grained token's permissions, so one can read settings, never change them.
 */

/** The overrides in the database (`postgresSettings` in @lgtmoose/db). */
export interface SettingsStore {
  list(): Promise<{ key: string; value: unknown; updatedBy: string; updatedAt: Date }[]>;
  change(
    key: string,
    value: unknown,
    who: { login: string; source: "session" | "token" },
    check: (overrides: Record<string, unknown>) => string | undefined,
  ): Promise<{ refused: string } | { before: { value: unknown } | undefined }>;
}

/** A key such as `budgets.monthlyUsd`, or `providers.claude-api.models.standard` (NIC-1469). */
const SETTING_PATH = /^\/api\/settings\/([A-Za-z0-9.-]{1,200})$/;
/** The longest PUT body: a setting is one small JSON value. */
const MAX_BODY = 4 * 1024;

export function isSettingsRequest(request: DashboardRequest): boolean {
  if (request.method === "GET") return request.path === "/api/settings";
  return (
    (request.method === "PUT" || request.method === "DELETE") && SETTING_PATH.test(request.path)
  );
}

/**
 * The deploy file's runtime sections, as the dashboard gets them: `LGTMOOSE_BUDGETS` and
 * `LGTMOOSE_RUNTIME_FILE` (`runtimeFileOf`).
 */
function fileConfig(deps: DashboardDeps) {
  return { ...deps.runtimeFile, budgets: deps.budgets ?? budgetsSchema.parse({}) };
}

function isCloudSettings(deps: DashboardDeps): boolean {
  return deps.multiTenant === true || isCloudModeEnv(process.env);
}

/**
 * Whether reviews are in shadow mode (NIC-1141), with its override, read now: the dashboard
 * counts unposted shadow findings only while they are.
 */
export async function effectiveShadow(deps: DashboardDeps): Promise<boolean> {
  const file = { shadow: deps.runtimeFile?.shadow };
  const overrides = deps.settings === undefined ? [] : await deps.settings.list();
  return runtimeWithOverrides(file, asMap(overrides), { cloud: isCloudSettings(deps) }).shadow;
}

/** The effective budgets: the file's with the overrides on top, read now. */
export async function effectiveBudgets(deps: DashboardDeps): Promise<Budgets> {
  const file = fileConfig(deps).budgets;
  return deps.settings === undefined
    ? file
    : budgetsWithOverrides(file, asMap(await deps.settings.list()));
}

/** The tiers priced for another model (`tierPriceWarnings`) in the effective settings, read now. */
export async function effectivePriceWarnings(deps: DashboardDeps): Promise<TierPriceWarning[]> {
  const rows = deps.settings === undefined ? [] : await deps.settings.list();
  const file = await fileConfigForTenant(deps);
  const overrides = filterTicketOverridesWhenInactive(deps, file, asMap(rows));
  return priceWarningsWith(file, overrides, isCloudSettings(deps));
}

/** `tierPriceWarnings` for the file with these overrides; none when they're invalid. */
function priceWarningsWith(
  file: ReturnType<typeof fileConfig>,
  overrides: Record<string, unknown>,
  cloud = false,
): TierPriceWarning[] {
  const applied = applyRuntimeSettings(file, overrides, { cloud });
  return applied.success ? tierPriceWarnings(applied.config) : [];
}

function asMap(rows: readonly { key: string; value: unknown }[]): Record<string, unknown> {
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

/**
 * In Cloud mode (`activeTickets` defined), removing Linear leaves `file.tickets` unset; strip any
 * leftover `tickets.*` overrides before schema validation so `/api/settings` stays 200 OK.
 */
function filterTicketOverridesWhenInactive(
  deps: DashboardDeps,
  file: Record<string, unknown>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  if (deps.activeTickets === undefined || file.tickets !== undefined) return overrides;
  return Object.fromEntries(
    Object.entries(overrides).filter(([key]) => !key.startsWith("tickets.")),
  );
}

/** The person's highest role in the allowed orgs. */
async function roleOf(deps: DashboardDeps, asker: Asker): Promise<"admin" | "member" | "none"> {
  let best: "admin" | "member" | "none" = "none";
  for (const org of deps.allowedOrgs) {
    const role = await asker.orgRole(org);
    if (role === "admin") return role;
    if (role === "member") best = role;
  }
  return best;
}

async function fileConfigForTenant(deps: DashboardDeps) {
  const base = fileConfig(deps);
  if (deps.activeTickets === undefined) return base;
  const active = await deps.activeTickets();
  if (active === undefined) return base;
  return { ...base, tickets: { provider: "linear", teamKeys: active.teamKeys } };
}

/**
 * The stored overrides for a provider the deploy file doesn't have (NIC-1474), which
 * `applyRuntimeSettings` ignores. Only keys with a current setting's shape, as `DELETE` refuses
 * any other. The values are as stored, never checked. None when the dashboard wasn't given the
 * file's providers, since it can't tell then.
 */
function ignoredOverrides(
  file: Readonly<Record<string, unknown>>,
  rows: Awaited<ReturnType<SettingsStore["list"]>>,
) {
  const { providers } = file;
  if (typeof providers !== "object" || providers === null) return [];
  return rows
    .filter(({ key }) => {
      const setting = providerSettingOf(key);
      return setting !== undefined && !Object.hasOwn(providers, setting.providerId);
    })
    .map(({ key, value, updatedBy, updatedAt }) => ({
      key,
      value,
      reason: "provider not in deploy file",
      updatedBy,
      updatedAt: updatedAt.toISOString(),
    }));
}

async function listSettings(
  deps: DashboardDeps,
  store: SettingsStore,
  owner: boolean,
): Promise<DashboardResponse> {
  const cloud = isCloudSettings(deps);
  const rows = await store.list();
  const file = await fileConfigForTenant(deps);
  const overrides = filterTicketOverridesWhenInactive(deps, file, asMap(rows));
  const applied = applyRuntimeSettings(file, overrides, { cloud });
  if (!applied.success) {
    // An override a later release's schema refuses: zod's message names it, so an owner can
    // remove it, which is never refused. `stored` lists the overrides of current settings, for
    // the page's Reset buttons: a key a later release dropped is ignored, and can't be unset here.
    const keys = rows.map((row) => row.key);
    return json(409, {
      error: `the stored settings are invalid, so none can be shown: ${applied.message} (overrides stored: ${keys.join(", ")}). Unset the invalid one, and the deploy config's value applies again`,
      stored: keys.filter(isRuntimeSettingKey),
    });
  }
  return json(200, {
    priceWarnings: tierPriceWarnings(applied.config),
    settings: runtimeSettingKeys(file, { cloud }).map((key) => {
      const row = rows.find((stored) => stored.key === key);
      const info = runtimeSettingInfo(key, file, { cloud });
      return {
        key,
        value: settingAt(applied.config, key) ?? null,
        source: row === undefined ? "file" : "database",
        default: info.default ?? null,
        description: info.description ?? "",
        ...(row === undefined
          ? {}
          : { updatedBy: row.updatedBy, updatedAt: row.updatedAt.toISOString() }),
      };
    }),
    ...(owner ? { ignored: ignoredOverrides(file, rows) } : {}),
  });
}

async function changeSetting(
  deps: DashboardDeps,
  store: SettingsStore,
  asker: Asker,
  source: "session" | "token",
  key: string,
  body: string | undefined,
): Promise<DashboardResponse> {
  const cloud = isCloudSettings(deps);
  if ((await roleOf(deps, asker)) !== "admin") {
    return json(403, {
      error:
        "only an owner of an allowed org may change settings (a token must be able to read your org membership: `gh auth token` can)",
    });
  }
  if (source === "token" && (await asker.orgWriteScope?.()) !== true) {
    return json(403, {
      error:
        "this token can't change settings: it needs the admin:org or write:org scope, on a classic or OAuth token (`gh auth refresh --scopes write:org` adds it to `gh auth token`). GitHub doesn't report a fine-grained token's permissions, so one can read settings, never change them",
    });
  }
  if (!isRuntimeSettingKey(key)) return json(404, { error: `no runtime setting ${key}` });
  let value: unknown;
  if (body !== undefined) {
    if (body.length > MAX_BODY) return json(400, { error: "bad body" });
    try {
      value = (JSON.parse(body) as { value?: unknown } | null)?.value;
    } catch {
      return json(400, { error: "bad body" });
    }
    if (value === undefined) return json(400, { error: 'give the new value as {"value": …}' });
  }
  const file = await fileConfigForTenant(deps);
  const refused = body === undefined ? undefined : runtimeSettingRefusal(file, key, { cloud });
  if (refused !== undefined) return json(400, { error: refused });
  const fromFile = applyRuntimeSettings(file, {}, { cloud });
  const fileValue = fromFile.success ? settingAt(fromFile.config, key) : undefined;
  // A removal brings back the file's value.
  let after = fileValue;
  let afterOverrides: Record<string, unknown> = {};
  const who = { login: asker.login, source };
  const changed = await store.change(key, value, who, (overrides) => {
    const activeOverrides = filterTicketOverridesWhenInactive(deps, file, overrides);
    afterOverrides = activeOverrides;
    // A removal is never refused: it only brings back the file's value, and checking the other
    // overrides would keep one a later release made invalid from ever being removed.
    if (value === undefined) return undefined;
    const applied = applyRuntimeSettings(file, activeOverrides, { cloud });
    if (!applied.success) return applied.message;
    after = settingAt(applied.config, key);
    return undefined;
  });
  if ("refused" in changed) return json(400, { error: changed.refused });
  // With no override before, the value was the file's.
  const before = changed.before === undefined ? fileValue : changed.before.value;
  deps.log("dashboard setting changed", {
    login: asker.login,
    key,
    old: before ?? null,
    new: after ?? null,
    source: value === undefined ? "file" : "database",
  });
  const beforeOverrides = { ...afterOverrides };
  if (changed.before === undefined) delete beforeOverrides[key];
  else beforeOverrides[key] = changed.before.value;
  const had = new Set(priceWarningsWith(file, beforeOverrides, cloud).map(warningId));
  return json(200, {
    key,
    value: after ?? null,
    source: value === undefined ? "file" : "database",
    priceWarnings: priceWarningsWith(file, afterOverrides, cloud).map((warning) => ({
      ...warning,
      created: !had.has(warningId(warning)),
    })),
  });
}

/** What makes a price warning the same one before and after a change. */
const warningId = (warning: TierPriceWarning) =>
  JSON.stringify([warning.providerId, warning.tier, warning.model]);

/**
 * `GET /api/settings`, `PUT` and `DELETE /api/settings/{key}`, with the session or a token:
 * `source` says which, for the change's record in `setting_events`.
 */
export async function handleSettingsRequest(
  deps: DashboardDeps,
  asker: Asker,
  source: "session" | "token",
  request: DashboardRequest,
): Promise<DashboardResponse> {
  const store = deps.settings;
  if (store === undefined) return json(404, { error: "not found" });
  if (request.method === "GET") {
    const role = await roleOf(deps, asker);
    if (role === "none") {
      return json(403, { error: "only a member of an allowed org may read settings" });
    }
    return listSettings(deps, store, role === "admin");
  }
  const key = SETTING_PATH.exec(request.path)?.[1] ?? "";
  // A PUT without a body is a bad request, never a removal.
  const body = request.method === "PUT" ? (request.body ?? "") : undefined;
  return changeSetting(deps, store, asker, source, key, body);
}
