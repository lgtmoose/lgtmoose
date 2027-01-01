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
  spendWarnings,
  tierPriceWarnings,
  type SpendWarning,
  type TierPriceWarning,
} from "@lgtmoose/config";
import { json, type DashboardRequest, type DashboardResponse } from "./dashboard-http.js";
import type { Asker } from "./dashboard-findings.js";
import type { DashboardDeps } from "./dashboard.js";
import { runtimeWithOverrides } from "./runtime-settings.js";
import { budgetsWithOverrides, type ResolvedBudgets } from "./spend.js";

/**
 * Runtime settings (NIC-1408): the deploy file's values with an owner's overrides on top, read
 * and changed without a redeploy. The control tasks read them when they start, so a change
 * applies to the next task.
 *
 * - `GET /api/settings`: every runtime setting's effective value, whether it comes from the
 *   deploy file or the database, its default and its description. Any member of an allowed org.
 *   If a stored override is invalid, a 409 with zod's message (`error`) and the stored keys
 *   of current settings (`stored`). An owner also gets `ignored` (NIC-1474, NIC-2102): the
 *   stored overrides that apply to nothing, each with why, so each can be unset.
 * - `PUT /api/settings/{key}` with `{"value": …}` sets an override; `DELETE` removes it, so the
 *   file's value applies again. Only an owner of an allowed org, and with a token, only a token
 *   GitHub shows can administer orgs (NIC-1414). A `PUT` is checked against the merged config
 *   before it's stored, and refused with zod's message if it's invalid, or with why the
 *   deployment has no such setting (`runtimeSettingRefusal`: a provider setting for a provider the
 *   deploy file doesn't have, or a price or the push wait in Cloud mode). A `DELETE` isn't, so an
 *   override a later release made invalid, or one for a provider since removed, can always be
 *   removed. So can a stored override of a setting a later release dropped (NIC-2102); any other
 *   key that isn't a setting is a 404.
 * - Both answer with `priceWarnings` (NIC-1501, `tierPriceWarnings`): each billed provider's tier
 *   that runs a model whose name says no family with a default price, with no price of its own. A change's
 *   answer marks the ones it caused `created`, for the CLI to print.
 * - An owner's answers have `spendWarnings` too (NIC-2606), marked the same way: no monthly cap,
 *   or one no alarm watches (NIC-2609), and the access settings that send reviews to a billed
 *   provider. None with several tenants.
 * - Every change is recorded in `setting_events` (in the same transaction, with the overrides
 *   before and after, who, and whether by session or token) and logged (`dashboard setting
 *   changed`) with who, the key, and the effective value before and after.
 * - With several tenants, neither answer gives the deployment's monthly cap (`shownFileValue`).
 *   The log line, which is the operator's, does.
 *
 * With several tenants, a token request names its organization: `?org=<login>` (NIC-2496,
 * `resolveTokenDeps`), or the tenant header. A session has its own.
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
    check: (
      overrides: Record<string, unknown>,
      stored: boolean,
      before: unknown,
    ) => string | undefined,
  ): Promise<{ refused: string } | { before: { value: unknown } | undefined }>;
}

/** A key such as `budgets.monthlyUsd`, or `providers.claude-api.models.standard` (NIC-1469). */
const SETTING_PATH = /^\/api\/settings\/([A-Za-z0-9.-]{1,200})$/;
/**
 * The keys in the `settings` table that aren't runtime settings: the onboarding wizard's own
 * state. They're never listed or removed here.
 */
export const INTERNAL_SETTING_PREFIX = "onboarding.";

/**
 * Whether a stored key is an override of a setting a later release dropped (NIC-2102): no current
 * setting's shape, not one of our own keys, and one `DELETE` can name in its path.
 */
function isDroppedSettingKey(key: string): boolean {
  return (
    !isRuntimeSettingKey(key) &&
    !key.startsWith(INTERNAL_SETTING_PREFIX) &&
    SETTING_PATH.test(`/api/settings/${key}`)
  );
}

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

/** The budgets reviews run with (`budgetsWithOverrides`), read now. */
export async function effectiveBudgets(deps: DashboardDeps): Promise<ResolvedBudgets> {
  const file = fileConfig(deps).budgets;
  const overrides = deps.settings === undefined ? [] : await deps.settings.list();
  return budgetsWithOverrides(file, asMap(overrides), deps.multiTenant === true);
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
  return applied.success ? tierPriceWarnings(applied.config, { cloud }) : [];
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
 * Why a stored override applies to nothing (NIC-1474, NIC-2102), or undefined when it applies.
 * `active` has the overrides left after `filterTicketOverridesWhenInactive`. Nothing is said of a
 * provider's override when the dashboard wasn't given the file's providers: it can't tell then.
 */
function ignoredReason(
  file: Readonly<Record<string, unknown>>,
  key: string,
  active: Readonly<Record<string, unknown>>,
  cloud: boolean,
): string | undefined {
  if (isDroppedSettingKey(key)) return "no longer a setting";
  if (!isRuntimeSettingKey(key)) return undefined;
  if (!Object.hasOwn(active, key)) return "Linear isn't connected";
  if (cloud && key.startsWith("budgets.prices.")) return "the deploy file sets the prices";
  if (cloud && key === "reviewDebounceSeconds") return "the deploy file sets the push wait";
  const setting = providerSettingOf(key);
  const { providers } = file;
  if (setting === undefined || typeof providers !== "object" || providers === null) {
    return undefined;
  }
  if (!Object.hasOwn(providers, setting.providerId)) return "provider not in deploy file";
  // The only settings a provider in the file can lack: a Bedrock or Vertex one's models.
  return runtimeSettingKeys(file).includes(key)
    ? undefined
    : "a Bedrock or Vertex provider's models are set in the deploy file";
}

/** The stored overrides that apply to nothing, each with why. The values are as stored. */
function ignoredOverrides(
  file: Readonly<Record<string, unknown>>,
  rows: Awaited<ReturnType<SettingsStore["list"]>>,
  active: Readonly<Record<string, unknown>>,
  cloud: boolean,
) {
  return rows.flatMap(({ key, value, updatedBy, updatedAt }) => {
    const reason = ignoredReason(file, key, active, cloud);
    return reason === undefined
      ? []
      : [{ key, value, reason, updatedBy, updatedAt: updatedAt.toISOString() }];
  });
}

/**
 * The deploy file's value for `key` as this deployment's people may see it. With several tenants,
 * the file's `budgets.monthlyUsd` caps them all together, so it's left out (NIC-2446): an
 * organization could take its own spend off it and know what the others spent. Its own cap
 * (`budgetsWithOverrides`) is then unset.
 */
function shownFileValue(deps: DashboardDeps, key: string, value: unknown): unknown {
  return deps.multiTenant === true && key === "budgets.monthlyUsd" ? undefined : value;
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
    // the page's Reset buttons: a key a later release dropped is ignored, so it isn't the invalid one.
    const keys = rows.map((row) => row.key);
    return json(409, {
      error: `the stored settings are invalid, so none can be shown: ${applied.message} (overrides stored: ${keys.join(", ")}). Unset the invalid one, and the deploy config's value applies again`,
      stored: keys.filter(isRuntimeSettingKey),
    });
  }
  return json(200, {
    priceWarnings: tierPriceWarnings(applied.config, { cloud }),
    settings: runtimeSettingKeys(file, { cloud }).map((key) => {
      // An override left over from a removed Linear connection is in `ignored`, not here.
      const row = rows.find((stored) => stored.key === key && Object.hasOwn(overrides, key));
      const info = runtimeSettingInfo(key, file, { cloud });
      const value = settingAt(applied.config, key);
      return {
        key,
        value: (row === undefined ? shownFileValue(deps, key, value) : value) ?? null,
        source: row === undefined ? "file" : "database",
        default: info.default ?? null,
        description: info.description ?? "",
        ...(row === undefined
          ? {}
          : { updatedBy: row.updatedBy, updatedAt: row.updatedAt.toISOString() }),
      };
    }),
    ...(owner
      ? {
          ignored: ignoredOverrides(file, rows, overrides, cloud),
          spendWarnings: spendWarningsWith(file, overrides, cloud),
        }
      : {}),
  });
}

/** The refusal for someone without the role `method` needs in an allowed org. */
export function settingsRefused(method: string): DashboardResponse {
  return json(403, {
    error:
      method === "GET"
        ? "only a member of an allowed org may read settings"
        : "only an owner of an allowed org may change settings (a token must be able to read your org membership: `gh auth token` can)",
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
  if ((await roleOf(deps, asker)) !== "admin") return settingsRefused("PUT");
  if (source === "token" && (await asker.orgWriteScope?.()) !== true) {
    return json(403, {
      error:
        "this token can't change settings: it needs the admin:org or write:org scope, on a classic or OAuth token (`gh auth refresh --scopes write:org` adds it to `gh auth token`). GitHub doesn't report a fine-grained token's permissions, so one can read settings, never change them",
    });
  }
  const notFound = () => json(404, { error: `no runtime setting ${key}` });
  // One a later release dropped can only be removed, and only while it's stored.
  const dropped = isDroppedSettingKey(key);
  if (!isRuntimeSettingKey(key) && (body !== undefined || !dropped)) return notFound();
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
  const changed = await store.change(key, value, who, (overrides, stored) => {
    const activeOverrides = filterTicketOverridesWhenInactive(deps, file, overrides);
    afterOverrides = activeOverrides;
    // A removal is never refused: it only brings back the file's value, and checking the other
    // overrides would keep one a later release made invalid from ever being removed. A dropped
    // setting's must be stored, or there's nothing to remove or record.
    if (value === undefined) return dropped && !stored ? "not stored" : undefined;
    const applied = applyRuntimeSettings(file, activeOverrides, { cloud });
    if (!applied.success) return applied.message;
    after = settingAt(applied.config, key);
    return undefined;
  });
  if ("refused" in changed) return dropped ? notFound() : json(400, { error: changed.refused });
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
  const hadSpend = new Set(
    spendWarningsWith(file, beforeOverrides, cloud).map((warning) => warning.message),
  );
  return json(200, {
    key,
    value: (value === undefined ? shownFileValue(deps, key, after) : after) ?? null,
    source: value === undefined ? "file" : "database",
    priceWarnings: priceWarningsWith(file, afterOverrides, cloud).map((warning) => ({
      ...warning,
      created: !had.has(warningId(warning)),
    })),
    spendWarnings: spendWarningsWith(file, afterOverrides, cloud).map((warning) => ({
      ...warning,
      created: !hadSpend.has(warning.message),
    })),
  });
}

/**
 * What an owner is told about spend (`spendWarnings`, NIC-2606) in the effective settings, read
 * now. None with several tenants or in Cloud mode: an organization there must not learn how the
 * deployment is capped or paid for.
 */
export async function effectiveSpendWarnings(deps: DashboardDeps): Promise<SpendWarning[]> {
  const rows = deps.settings === undefined ? [] : await deps.settings.list();
  const file = await fileConfigForTenant(deps);
  const overrides = filterTicketOverridesWhenInactive(deps, file, asMap(rows));
  return spendWarningsWith(file, overrides, isCloudSettings(deps));
}

/** `spendWarnings` for the file with these overrides; none when they're invalid. */
function spendWarningsWith(
  file: ReturnType<typeof fileConfig>,
  overrides: Record<string, unknown>,
  cloud: boolean,
): SpendWarning[] {
  if (cloud) return [];
  const applied = applyRuntimeSettings(file, overrides);
  return applied.success
    ? spendWarnings(applied.config, { runtimeCapOnly: file.budgets.monthlyUsd === undefined })
    : [];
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
    if (role === "none") return settingsRefused("GET");
    return listSettings(deps, store, role === "admin");
  }
  const key = SETTING_PATH.exec(request.path)?.[1] ?? "";
  // A PUT without a body is a bad request, never a removal.
  const body = request.method === "PUT" ? (request.body ?? "") : undefined;
  return changeSetting(deps, store, asker, source, key, body);
}
