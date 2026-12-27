import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { budgetsSchema } from "@lgtmoose/config";
import { postgresSettings, settingEvents, settings, tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { TOKEN_HEADER, clearTokenCache } from "./dashboard-findings.js";
import { DashboardGitHubError, type DashboardGitHub } from "./dashboard-github.js";
import {
  SESSION_COOKIE,
  TENANT_COOKIE,
  TENANT_HEADER,
  sha256Hex,
  sign,
  type DashboardRequest,
} from "./dashboard-http.js";
import { drizzleDashboardStore } from "./dashboard-store.js";

/**
 * Runtime settings (NIC-1408) through the dashboard API, against the real Postgres stores: with
 * the CLI's GitHub token, and with the dashboard's session.
 */

const ORIGIN = "https://d123.cloudfront.net";
const NOW = new Date("2026-12-09T10:00:00Z");
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const OWNER = "ghp_owner_token_aaaaaaaaaaaaa";
const MEMBER = "ghp_member_token_bbbbbbbbbbbb";
const OUTSIDER = "ghp_outsider_token_cccccccccc";
/** The owner's tokens GitHub doesn't show can administer the org (NIC-1414). */
const OWNER_READ_ORG = "ghp_owner_readorg_ddddddddd";
const OWNER_FINE_GRAINED = "github_pat_owner_eeeeeeeeeeee";

const people: Record<
  string,
  { login: string; role: "admin" | "member" | "none"; orgWrite: boolean }
> = {
  [OWNER]: { login: "Olga", role: "admin", orgWrite: true },
  [OWNER_READ_ORG]: { login: "Olga", role: "admin", orgWrite: false },
  [OWNER_FINE_GRAINED]: { login: "Olga", role: "admin", orgWrite: false },
  [MEMBER]: { login: "Mo", role: "member", orgWrite: true },
  [OUTSIDER]: { login: "Kim", role: "none", orgWrite: true },
};

const github = {
  async login(token: string) {
    const person = people[token];
    if (person === undefined) throw new DashboardGitHubError("reading the signed-in user", 401);
    return person.login;
  },
  orgRole: async (token: string, org: string) =>
    org === "acme" ? (people[token]?.role ?? "none") : "none",
  orgWriteScope: async (token: string) => people[token]?.orgWrite === true,
} as unknown as DashboardGitHub;

const logged: { message: string; fields?: Record<string, unknown> }[] = [];

const deps: DashboardDeps = {
  store: drizzleDashboardStore(db),
  learnings: drizzleLearningStore(db),
  feedbackReport: async () => undefined,
  github,
  oauthClient: async () => ({ clientId: "c", clientSecret: "s" }),
  signingKey: async () => Buffer.from("k".repeat(64)),
  origin: async () => ORIGIN,
  allowedOrgs: ["acme"],
  // The deploy file's budgets, as `LGTMOOSE_BUDGETS` gives them.
  budgets: budgetsSchema.parse({ monthlyUsd: 100, perRepoMonthlyUsd: 40 }),
  // The file's other runtime sections, as `LGTMOOSE_RUNTIME_FILE` gives them: tickets off.
  runtimeFile: {
    shadow: true,
    maxExplanations: 3,
    reconcileIntervalMinutes: 120,
    providers: {
      "claude-api": {
        harness: "claude-code",
        auth: "api-key",
        models: { deep: "claude-opus-5-5" },
      },
      bedrock: { harness: "claude-code", auth: "bedrock" },
    },
  },
  settings: postgresSettings(db),
  now: () => NOW,
  log: (message, fields) => logged.push({ message, ...(fields === undefined ? {} : { fields }) }),
};

function request(
  method: string,
  path: string,
  options: Partial<Omit<DashboardRequest, "method" | "path">> = {},
): DashboardRequest {
  return { method, path, query: {}, headers: {}, cookies: {}, ...options };
}

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await handleDashboardRequest(
    deps,
    request(method, path, {
      headers: { [TOKEN_HEADER]: token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: JSON.parse(response.body) as Record<string, unknown> };
}

type Listed = { key: string; value: unknown; source: string; default: unknown }[];

async function listed(token = MEMBER): Promise<Listed> {
  const { status, body } = await call(token, "GET", "/api/settings");
  expect(status).toBe(200);
  return body.settings as Listed;
}

const entry = async (key: string) => (await listed()).find((setting) => setting.key === key);

beforeEach(async () => {
  clearTokenCache();
  logged.length = 0;
  await db.delete(settings);
  await db.delete(settingEvents);
});

const recorded = () =>
  db
    .select({
      key: settingEvents.key,
      oldValue: settingEvents.oldValue,
      newValue: settingEvents.newValue,
      changedBy: settingEvents.changedBy,
      source: settingEvents.source,
    })
    .from(settingEvents);

describe("GET /api/settings", () => {
  it("lists every budgets setting with its value, source, default and description", async () => {
    const all = await listed();
    expect(all.map((setting) => setting.key)).toContain("budgets.verifyPerRepoMonthlyUsd");
    expect(all.find((setting) => setting.key === "budgets.monthlyUsd")).toMatchObject({
      value: 100,
      source: "file",
      default: null,
      description: expect.stringContaining("whole deployment") as unknown,
    });
    expect(all.find((setting) => setting.key === "budgets.verifyPerRepoMonthlyUsd")).toMatchObject({
      value: 20,
      source: "file",
      default: 20,
    });
    expect(all.find((setting) => setting.key === "budgets.prices.deep.input")?.value).toBeNull();
  });

  it("is refused to someone outside the allowed orgs", async () => {
    expect((await call(OUTSIDER, "GET", "/api/settings")).status).toBe(403);
  });
});

describe("PUT and DELETE /api/settings/{key}", () => {
  it("lets an owner set an override, which the next read uses, and logs it", async () => {
    const put = await call(OWNER, "PUT", "/api/settings/budgets.monthlyUsd", { value: 250 });
    expect(put).toEqual({
      status: 200,
      body: {
        key: "budgets.monthlyUsd",
        value: 250,
        source: "database",
        priceWarnings: [],
        spendWarnings: [],
      },
    });
    expect(await entry("budgets.monthlyUsd")).toMatchObject({
      value: 250,
      source: "database",
      updatedBy: "Olga",
    });
    // The rest keep the file's values.
    expect(await entry("budgets.perRepoMonthlyUsd")).toMatchObject({ value: 40, source: "file" });
    expect(logged).toContainEqual({
      message: "dashboard setting changed",
      fields: { login: "Olga", key: "budgets.monthlyUsd", old: 100, new: 250, source: "database" },
    });
    // And recorded in `setting_events`, as a change made with a token.
    expect(await recorded()).toEqual([
      {
        key: "budgets.monthlyUsd",
        oldValue: null,
        newValue: 250,
        changedBy: "Olga",
        source: "token",
      },
    ]);
  });

  it("puts the file's value back when an owner removes the override, and logs it", async () => {
    await call(OWNER, "PUT", "/api/settings/budgets.monthlyUsd", { value: 250 });
    const removed = await call(OWNER, "DELETE", "/api/settings/budgets.monthlyUsd");
    expect(removed.body).toEqual({
      key: "budgets.monthlyUsd",
      value: 100,
      source: "file",
      priceWarnings: [],
      spendWarnings: [],
    });
    expect(await entry("budgets.monthlyUsd")).toMatchObject({ value: 100, source: "file" });
    expect(logged.at(-1)).toEqual({
      message: "dashboard setting changed",
      fields: { login: "Olga", key: "budgets.monthlyUsd", old: 250, new: 100, source: "file" },
    });
  });

  it("refuses an invalid value with zod's message, and stores nothing", async () => {
    const refused = await call(OWNER, "PUT", "/api/settings/budgets.monthlyUsd", { value: -5 });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toMatch(/monthlyUsd/);
    const fraction = await call(OWNER, "PUT", "/api/settings/budgets.perPullRequest.runsPerDay", {
      value: 1.5,
    });
    expect(fraction.status).toBe(400);
    expect(await db.select().from(settings)).toEqual([]);
    expect(await recorded()).toEqual([]);
    expect(logged).toEqual([]);
  });

  it("refuses a bad body, and a PUT without one is never a removal", async () => {
    await call(OWNER, "PUT", "/api/settings/budgets.monthlyUsd", { value: 250 });
    for (const body of [undefined, "{", "{}", "null"]) {
      const response = await handleDashboardRequest(
        deps,
        request("PUT", "/api/settings/budgets.monthlyUsd", {
          headers: { [TOKEN_HEADER]: OWNER },
          ...(body === undefined ? {} : { body }),
        }),
      );
      expect(response.status, String(body)).toBe(400);
    }
    expect(await entry("budgets.monthlyUsd")).toMatchObject({ value: 250, source: "database" });
  });

  it("refuses a key that isn't a runtime setting", async () => {
    for (const key of ["region", "budgets", "budgets.prices.deep"]) {
      const refused = await call(OWNER, "PUT", `/api/settings/${key}`, { value: 1 });
      expect(refused.status, key).toBe(404);
    }
  });

  it("refuses members and outsiders", async () => {
    for (const token of [MEMBER, OUTSIDER]) {
      const put = await call(token, "PUT", "/api/settings/budgets.monthlyUsd", { value: 1 });
      expect(put.status).toBe(403);
      expect((await call(token, "DELETE", "/api/settings/budgets.monthlyUsd")).status).toBe(403);
    }
    expect(await db.select().from(settings)).toEqual([]);
  });

  it("refuses an owner's token GitHub doesn't show can administer the org, but lets it read (NIC-1414)", async () => {
    await call(OWNER, "PUT", "/api/settings/budgets.monthlyUsd", { value: 250 });
    for (const token of [OWNER_READ_ORG, OWNER_FINE_GRAINED]) {
      const put = await call(token, "PUT", "/api/settings/budgets.monthlyUsd", { value: 1 });
      expect(put.status).toBe(403);
      expect(String(put.body.error)).toMatch(/admin:org or write:org/);
      const removed = await call(token, "DELETE", "/api/settings/budgets.monthlyUsd");
      expect(removed.status).toBe(403);
      expect(
        (await listed(token)).find((setting) => setting.key === "budgets.monthlyUsd"),
      ).toMatchObject({ value: 250 });
    }
    expect(await recorded()).toHaveLength(1);
  });

  it("lets an owner unset overrides a later release made invalid, one at a time (NIC-1414)", async () => {
    // Stored under an older schema: the current one refuses both.
    await db.insert(settings).values([
      { key: "budgets.monthlyUsd", value: -1, updatedBy: "Olga" },
      { key: "budgets.perRepoMonthlyUsd", value: "lots", updatedBy: "Olga" },
    ]);
    // The list says so, naming them, rather than failing bare.
    const broken = await call(MEMBER, "GET", "/api/settings");
    expect(broken.status).toBe(409);
    expect(String(broken.body.error)).toMatch(/budgets\.monthlyUsd/);
    expect(String(broken.body.error)).toMatch(/budgets\.perRepoMonthlyUsd/);
    // And as a list, for the dashboard's Reset buttons (NIC-1452).
    expect(broken.body.stored).toEqual(["budgets.monthlyUsd", "budgets.perRepoMonthlyUsd"]);
    // A change is still checked against them.
    const put = await call(OWNER, "PUT", "/api/settings/budgets.verifyPerRepoMonthlyUsd", {
      value: 30,
    });
    expect(put.status).toBe(400);
    const first = await call(OWNER, "DELETE", "/api/settings/budgets.monthlyUsd");
    expect(first).toEqual({
      status: 200,
      body: {
        key: "budgets.monthlyUsd",
        value: 100,
        source: "file",
        priceWarnings: [],
        spendWarnings: [],
      },
    });
    expect(logged.at(-1)).toEqual({
      message: "dashboard setting changed",
      fields: { login: "Olga", key: "budgets.monthlyUsd", old: -1, new: 100, source: "file" },
    });
    expect((await call(OWNER, "DELETE", "/api/settings/budgets.perRepoMonthlyUsd")).status).toBe(
      200,
    );
    expect(await entry("budgets.perRepoMonthlyUsd")).toMatchObject({ value: 40, source: "file" });
    expect(await db.select().from(settings)).toEqual([]);
    expect(await recorded()).toHaveLength(2);
  });

  it("leaves a key a later release dropped out of the 409's stored keys (NIC-1452)", async () => {
    await db.insert(settings).values([
      { key: "budgets.monthlyUsd", value: -1, updatedBy: "Olga" },
      { key: "budgets.retiredUsd", value: 5, updatedBy: "Olga" },
    ]);
    const broken = await call(MEMBER, "GET", "/api/settings");
    expect(broken.status).toBe(409);
    // It's ignored, so it isn't what's invalid: the page offers no Reset for it.
    expect(broken.body.stored).toEqual(["budgets.monthlyUsd"]);
  });
});

describe("with the dashboard's session", () => {
  async function signedIn(ownerOrgs: string[]) {
    const token = `session-${ownerOrgs.length}`;
    await deps.store.createSession(sha256Hex(token), {
      login: ownerOrgs.length > 0 ? "Olga" : "Mo",
      orgs: ["acme"],
      repos: ["acme/api"],
      writeRepos: [],
      ownerOrgs,
      expiresAt: new Date(NOW.getTime() + 3_600_000),
    });
    return (method: string, path: string, body?: unknown) =>
      handleDashboardRequest(
        deps,
        request(method, path, {
          cookies: { [SESSION_COOKIE]: token },
          headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
  }

  it("lets an owner change a setting, and the Usage page's caps follow it", async () => {
    const owner = await signedIn(["acme"]);
    const put = await owner("PUT", "/api/settings/budgets.perRepoMonthlyUsd", { value: 60 });
    expect(put.status).toBe(200);
    expect(await recorded()).toEqual([
      {
        key: "budgets.perRepoMonthlyUsd",
        oldValue: null,
        newValue: 60,
        changedBy: "Olga",
        source: "session",
      },
    ]);
    const usage = await owner("GET", "/api/usage");
    expect(JSON.parse(usage.body)).toMatchObject({
      spend: { caps: { monthlyUsd: 100, perRepoMonthlyUsd: 60 } },
    });
  });

  it("refuses a member's change", async () => {
    const member = await signedIn([]);
    const put = await member("PUT", "/api/settings/budgets.perRepoMonthlyUsd", { value: 60 });
    expect(put.status).toBe(403);
    expect((await member("GET", "/api/settings")).status).toBe(200);
  });
});

describe("settings that aren't budgets (NIC-1408)", () => {
  it("lists them with the file's values and the schema's defaults", async () => {
    expect(await entry("shadow")).toMatchObject({ value: true, source: "file", default: true });
    expect(await entry("maxExplanations")).toMatchObject({ value: 3, default: 5 });
    expect(await entry("reconcileLookbackHours")).toMatchObject({ value: 24, default: 24 });
    expect(await entry("feedback.minSamples")).toMatchObject({ value: 3, default: 3 });
    // Ticket coverage is off in the file.
    expect(await entry("tickets.detailsOnPublicRepos")).toMatchObject({
      value: null,
      default: false,
    });
  });

  it("sets a boolean, recorded like any change, and refuses a string for it", async () => {
    const put = await call(OWNER, "PUT", "/api/settings/shadow", { value: false });
    expect(put).toEqual({
      status: 200,
      body: {
        key: "shadow",
        value: false,
        source: "database",
        priceWarnings: [],
        spendWarnings: [],
      },
    });
    expect(await recorded()).toEqual([
      { key: "shadow", oldValue: null, newValue: false, changedBy: "Olga", source: "token" },
    ]);
    const refused = await call(OWNER, "PUT", "/api/settings/commandHint", { value: "false" });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toMatch(/commandHint/);
  });

  it("checks the lookback against the file's reconcile interval", async () => {
    // The file's interval is 120 minutes: an hour doesn't cover it.
    const refused = await call(OWNER, "PUT", "/api/settings/reconcileLookbackHours", { value: 1 });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toMatch(/reconcileIntervalMinutes/);
    const put = await call(OWNER, "PUT", "/api/settings/reconcileLookbackHours", { value: 2 });
    expect(put.status).toBe(200);
  });

  it("refuses a ticket setting while the file has ticket coverage off", async () => {
    const refused = await call(OWNER, "PUT", "/api/settings/tickets.maxPerPullRequest", {
      value: 5,
    });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toMatch(/tickets\.provider/);
    expect(await db.select().from(settings)).toEqual([]);
  });

  it("reads shadow mode as each request starts, for the findings it counts", async () => {
    const asked: boolean[] = [];
    const counting: DashboardDeps = {
      ...deps,
      storeFor: (options) => {
        asked.push(options.live);
        return drizzleDashboardStore(db, options);
      },
    };
    const read = () =>
      handleDashboardRequest(
        counting,
        request("GET", "/api/settings", { headers: { [TOKEN_HEADER]: MEMBER } }),
      );
    await read();
    await call(OWNER, "PUT", "/api/settings/shadow", { value: false });
    await read();
    expect(asked).toEqual([false, true]);
  });
});

describe("provider settings (NIC-1469)", () => {
  it("lists each provider's models, effort and thinking caps per tier, with the harness default", async () => {
    const all = await listed();
    expect(await entry("providers.claude-api.models.deep")).toMatchObject({
      value: "claude-opus-5-5",
      source: "file",
      default: "opus",
    });
    expect(await entry("providers.claude-api.models.standard")).toMatchObject({
      value: null,
      default: "sonnet",
    });
    expect(await entry("providers.claude-api.effort.deep")).toMatchObject({
      value: null,
      default: "xhigh",
    });
    expect(all.map((setting) => setting.key)).toContain("providers.bedrock.effort.fast");
    // A Bedrock provider's models are in its IAM policy and model pins: deploy only.
    expect(all.map((setting) => setting.key)).not.toContain("providers.bedrock.models.fast");
  });

  it("lets an owner change a provider's model, and puts the file's back on removal", async () => {
    const put = await call(OWNER, "PUT", "/api/settings/providers.claude-api.models.standard", {
      value: "claude-sonnet-5",
    });
    expect(put).toEqual({
      status: 200,
      body: {
        key: "providers.claude-api.models.standard",
        value: "claude-sonnet-5",
        source: "database",
        priceWarnings: [],
        spendWarnings: [],
      },
    });
    expect(await entry("providers.claude-api.models.standard")).toMatchObject({
      value: "claude-sonnet-5",
      source: "database",
      updatedBy: "Olga",
    });
    const removed = await call(
      OWNER,
      "DELETE",
      "/api/settings/providers.claude-api.models.standard",
    );
    expect(removed.body).toEqual({
      key: "providers.claude-api.models.standard",
      value: null,
      source: "file",
      priceWarnings: [],
      spendWarnings: [],
    });
    expect(await recorded()).toHaveLength(2);
  });

  it("refuses an unknown provider, an invalid effort, and a Bedrock provider's models", async () => {
    const unknown = await call(OWNER, "PUT", "/api/settings/providers.gone.effort.deep", {
      value: "high",
    });
    expect(unknown.status).toBe(400);
    expect(String(unknown.body.error)).toMatch(/no provider "gone".*claude-api, bedrock/);
    const effort = await call(OWNER, "PUT", "/api/settings/providers.claude-api.effort.deep", {
      value: "extreme",
    });
    expect(effort.status).toBe(400);
    expect(String(effort.body.error)).toMatch(/effort/);
    const bedrock = await call(OWNER, "PUT", "/api/settings/providers.bedrock.models.deep", {
      value: "opus",
    });
    expect(bedrock.status).toBe(400);
    expect(String(bedrock.body.error)).toMatch(/at deploy/);
    expect(await db.select().from(settings)).toEqual([]);
  });

  it("lets an owner remove an override for a provider the deploy file no longer has", async () => {
    await db
      .insert(settings)
      .values([{ key: "providers.gone.models.deep", value: "opus", updatedBy: "Olga" }]);
    // Ignored, so the list still works.
    expect((await call(MEMBER, "GET", "/api/settings")).status).toBe(200);
    const removed = await call(OWNER, "DELETE", "/api/settings/providers.gone.models.deep");
    expect(removed.status).toBe(200);
    expect(await db.select().from(settings)).toEqual([]);
  });
});

describe("overrides ignored because their provider left the deploy file (NIC-1474)", () => {
  const GONE = "providers.gone.models.deep";
  const REASON = "provider not in deploy file";
  const by = { updatedBy: "Olga", updatedAt: NOW };
  const ignored = async (token: string, from: DashboardDeps = deps) => {
    const response = await handleDashboardRequest(
      from,
      request("GET", "/api/settings", { headers: { [TOKEN_HEADER]: token } }),
    );
    expect(response.status).toBe(200);
    return (JSON.parse(response.body) as { ignored?: unknown }).ignored;
  };

  it("lists each to an owner, apart from the settings, until it's unset", async () => {
    const before = await listed(OWNER);
    await db.insert(settings).values([
      { key: GONE, value: "opus", ...by },
      { key: "providers.claude-api.models.fast", value: "haiku", ...by },
    ]);
    expect(await ignored(OWNER)).toEqual([
      { key: GONE, value: "opus", reason: REASON, updatedBy: "Olga", updatedAt: NOW.toISOString() },
    ]);
    // The settings' own entries stay as they were: the ignored one isn't among them.
    expect((await listed(OWNER)).map(({ key }) => key)).toEqual(before.map(({ key }) => key));

    expect((await call(OWNER, "DELETE", `/api/settings/${GONE}`)).status).toBe(200);
    expect(await ignored(OWNER)).toEqual([]);
    expect(await recorded()).toEqual([
      { key: GONE, oldValue: "opus", newValue: null, changedBy: "Olga", source: "token" },
    ]);
  });

  it("leaves them out for a member, who can't unset them", async () => {
    await db.insert(settings).values([{ key: GONE, value: "opus", ...by }]);
    expect(await ignored(MEMBER)).toBeUndefined();
  });

  it("isn't broken by a value or a key the current schema refuses", async () => {
    await db.insert(settings).values([
      // An id that names an `Object.prototype` member is still a provider the file doesn't have.
      { key: "providers.constructor.effort.fast", value: { was: ["an object"] }, ...by },
      { key: "providers.gone.effort.deep", value: "extreme", ...by },
      // No DELETE path can name these: not offered.
      { key: "providers.Old_One.models.deep", value: "opus", ...by },
      { key: "providers..models.deep\u001b[2J", value: 1, ...by },
    ]);
    expect(await ignored(OWNER)).toMatchObject([
      { key: "providers.constructor.effort.fast", value: { was: ["an object"] } },
      { key: "providers.gone.effort.deep", value: "extreme" },
    ]);
  });

  it("lists none when the dashboard wasn't given the deploy file's providers", async () => {
    await db.insert(settings).values([{ key: GONE, value: "opus", ...by }]);
    expect(await ignored(OWNER, { ...deps, runtimeFile: { shadow: true } })).toEqual([]);
  });

  it("lists only the tenant's own", async () => {
    const tenantId = "0b8f0c52-6a57-4f7e-9d0e-2b6a3f1c7d11";
    await db
      .insert(tenants)
      .values({
        id: tenantId,
        githubInstallationId: 7,
        login: "other",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .onConflictDoNothing();
    await db.insert(settings).values([{ tenantId, key: GONE, value: "opus", ...by }]);
    expect(await ignored(OWNER)).toEqual([]);
    const other = { ...deps, settings: postgresSettings(db, tenantId) };
    expect(await ignored(OWNER, other)).toMatchObject([{ key: GONE }]);
  });
});

describe("the other overrides that apply to nothing (NIC-2102)", () => {
  const DROPPED = "budgets.retiredUsd";
  const by = { updatedBy: "Olga", updatedAt: NOW };
  const OTHER = "0b8f0c52-6a57-4f7e-9d0e-2b6a3f1c7d11";
  const get = async (from: DashboardDeps = deps) => {
    const response = await handleDashboardRequest(
      from,
      request("GET", "/api/settings", { headers: { [TOKEN_HEADER]: OWNER } }),
    );
    expect(response.status).toBe(200);
    return JSON.parse(response.body) as { settings: Listed; ignored: Record<string, unknown>[] };
  };
  const reasons = async (from?: DashboardDeps) =>
    (await get(from)).ignored.map(({ key, reason }) => [key, reason]);

  it("lists a model override whose provider moved to Bedrock, until it's unset", async () => {
    const key = "providers.bedrock.models.deep";
    await db.insert(settings).values([
      { key, value: "opus", ...by },
      { key: "providers.bedrock.effort.deep", value: "max", ...by },
    ]);
    expect(await reasons()).toEqual([
      [key, "a Bedrock or Vertex provider's models are set in the deploy file"],
    ]);
    expect((await call(OWNER, "DELETE", `/api/settings/${key}`)).status).toBe(200);
    expect(await reasons()).toEqual([]);
  });

  it("lists an override of a setting a later release dropped, and lets an owner unset it", async () => {
    await db.insert(settings).values([{ key: DROPPED, value: 5, ...by }]);
    expect(await reasons()).toEqual([[DROPPED, "no longer a setting"]]);
    // Even when the dashboard wasn't given the deploy file's providers.
    expect(await reasons({ ...deps, runtimeFile: { shadow: true } })).toHaveLength(1);

    for (const token of [MEMBER, OUTSIDER, OWNER_READ_ORG, OWNER_FINE_GRAINED]) {
      expect((await call(token, "DELETE", `/api/settings/${DROPPED}`)).status).toBe(403);
    }
    expect((await call(OWNER, "PUT", `/api/settings/${DROPPED}`, { value: 6 })).status).toBe(404);
    expect(await recorded()).toEqual([]);

    // Two at once: under the lock, one removes it and the other finds nothing.
    const both = await Promise.all(
      [1, 2].map(() => call(OWNER, "DELETE", `/api/settings/${DROPPED}`)),
    );
    expect(both.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 404]);
    expect(both.find(({ status }) => status === 200)?.body).toEqual({
      key: DROPPED,
      value: null,
      source: "file",
      priceWarnings: [],
      spendWarnings: [],
    });
    expect(await reasons()).toEqual([]);
    expect(await recorded()).toEqual([
      { key: DROPPED, oldValue: 5, newValue: null, changedBy: "Olga", source: "token" },
    ]);
  });

  it("never lists or removes the onboarding wizard's own keys", async () => {
    const keys = ["onboarding.repos_confirmed", "onboarding.rulepacks", "onboarding.sample_review"];
    await db.insert(settings).values(keys.map((key) => ({ key, value: true, ...by })));
    expect(await reasons()).toEqual([]);
    for (const key of keys) {
      expect((await call(OWNER, "DELETE", `/api/settings/${key}`)).status, key).toBe(404);
    }
    expect(await db.select().from(settings)).toHaveLength(3);
    expect(await recorded()).toEqual([]);
  });

  it("never lists or removes another tenant's", async () => {
    await db
      .insert(tenants)
      .values({
        id: OTHER,
        githubInstallationId: 7,
        login: "other",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .onConflictDoNothing();
    await db.insert(settings).values([{ tenantId: OTHER, key: DROPPED, value: 5, ...by }]);
    expect(await reasons()).toEqual([]);
    expect((await call(OWNER, "DELETE", `/api/settings/${DROPPED}`)).status).toBe(404);
    expect(await db.select().from(settings)).toHaveLength(1);
    expect(await recorded()).toEqual([]);
  });

  it("lists tickets overrides once Linear is removed in Cloud mode, and not as in effect", async () => {
    const key = "tickets.maxPerPullRequest";
    await db.insert(settings).values([{ key, value: 5, ...by }]);
    const cloud = (teamKeys?: string[]): DashboardDeps => ({
      ...deps,
      activeTickets: async () => (teamKeys === undefined ? undefined : { teamKeys }),
    });
    const shown = async (from: DashboardDeps) =>
      (await get(from)).settings.find((setting) => setting.key === key);
    expect(await reasons(cloud(["ENG"]))).toEqual([]);
    expect(await shown(cloud(["ENG"]))).toMatchObject({ value: 5, source: "database" });

    expect(await reasons(cloud())).toEqual([[key, "Linear isn't connected"]]);
    expect(await shown(cloud())).toMatchObject({ value: null, source: "file" });
    const removed = await handleDashboardRequest(
      cloud(),
      request("DELETE", `/api/settings/${key}`, { headers: { [TOKEN_HEADER]: OWNER } }),
    );
    expect(removed.status).toBe(200);
    expect(await reasons(cloud())).toEqual([]);
  });
});

describe("access, command aliases and the batch stagger (NIC-1470)", () => {
  it("lists them with the deploy schema's defaults", async () => {
    expect(await entry("access.whenMissing")).toMatchObject({
      value: null,
      source: "file",
      default: "block",
    });
    expect(await entry("commandAliases")).toMatchObject({ value: [], default: [] });
    expect(await entry("batchStaggerSeconds")).toMatchObject({ value: 30, default: 30 });
  });

  it("lets an owner set each, and records the change", async () => {
    for (const [key, value] of [
      ["access.whenMissing", "notify"],
      ["commandAliases", ["lgtmoose", "reviewer"]],
      ["batchStaggerSeconds", 0],
    ] as const) {
      const put = await call(OWNER, "PUT", `/api/settings/${key}`, { value });
      expect(put, key).toEqual({
        status: 200,
        body: { key, value, source: "database", priceWarnings: [], spendWarnings: [] },
      });
    }
    expect(await entry("access.whenLimited")).toMatchObject({ value: "next-personal" });
    expect(await recorded()).toHaveLength(3);
  });

  it("refuses an invalid value, a member's change and the whole block, storing nothing", async () => {
    for (const [key, value] of [
      ["access.whenMissing", "allow"],
      ["access.bots", ["skip"]],
      ["commandAliases", "lgtmoose"],
      ["commandAliases", ["not a login"]],
      ["batchStaggerSeconds", 600],
    ] as const) {
      expect((await call(OWNER, "PUT", `/api/settings/${key}`, { value })).status, key).toBe(400);
    }
    expect(
      (await call(MEMBER, "PUT", "/api/settings/access.whenMissing", { value: "notify" })).status,
    ).toBe(403);
    expect(
      (await call(OWNER, "PUT", "/api/settings/access", { value: { whenMissing: "notify" } }))
        .status,
    ).toBe(404);
    expect(
      (await call(OWNER, "PUT", "/api/settings/roles.reviewer", { value: "claude-api" })).status,
    ).toBe(404);
    expect(await recorded()).toHaveLength(0);
  });

  it("refuses an access value that needs a shared provider when every provider is personal", async () => {
    const personalOnly: DashboardDeps = {
      ...deps,
      runtimeFile: {
        access: { whenMissing: "block", whenLimited: "next-personal", bots: "skip" },
        providers: {
          mine: { harness: "claude-code", auth: "oauth-token", credentials: "personal" },
        },
      },
    };
    const put = async (key: string, value: unknown) => {
      const response = await handleDashboardRequest(
        personalOnly,
        request("PUT", `/api/settings/${key}`, {
          headers: { [TOKEN_HEADER]: OWNER },
          body: JSON.stringify({ value }),
        }),
      );
      return { status: response.status, body: JSON.parse(response.body) as { error?: string } };
    };
    const refused = await put("access.whenMissing", "notify");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/no provider with credentials: "shared"/);
    expect((await put("access.whenLimited", "wait")).status).toBe(200);
    expect(await recorded()).toHaveLength(1);
  });
});

describe("spend warnings (NIC-2606)", () => {
  const PATH = "/api/settings/budgets.monthlyUsd";
  const ask = async (given: DashboardDeps, who: string, method = "GET", path = "/api/settings") => {
    const response = await handleDashboardRequest(
      given,
      request(method, path, {
        headers: { [TOKEN_HEADER]: who },
        ...(method === "PUT" ? { body: JSON.stringify({ value: 50 }) } : {}),
      }),
    );
    expect(response.status).toBe(200);
    return (
      JSON.parse(response.body) as {
        spendWarnings?: { key: string; message: string; created?: boolean }[];
      }
    ).spendWarnings;
  };

  it("tells an owner, and no one else, that no monthly cap is set", async () => {
    const uncapped = { ...deps, budgets: budgetsSchema.parse({}) };
    expect(await ask(uncapped, OWNER)).toMatchObject([{ key: "budgets.monthlyUsd" }]);
    expect(await ask(uncapped, MEMBER)).toBeUndefined();
    // A change that doesn't cause it still reports it, not as its own.
    const other = "/api/settings/budgets.perRepoMonthlyUsd";
    expect(await ask(uncapped, OWNER, "PUT", other)).toMatchObject([
      { key: "budgets.monthlyUsd", created: false },
    ]);
    // A runtime cap ends it, and removing that cap causes it again.
    const none = "None is set";
    expect((await ask(uncapped, OWNER))?.[0]?.message).toContain(none);
    expect((await ask(uncapped, OWNER, "PUT", PATH))?.[0]?.message).not.toContain(none);
    expect(await ask(uncapped, OWNER, "DELETE", PATH)).toMatchObject([
      { key: "budgets.monthlyUsd", message: expect.stringContaining(none), created: true },
    ]);
  });

  it("tells an owner that a cap set only at runtime creates no alarm (NIC-2609)", async () => {
    const uncapped = { ...deps, budgets: budgetsSchema.parse({}) };
    const message = expect.stringContaining("set only as a runtime setting") as string;
    const key = "budgets.monthlyUsd";
    expect(await ask(uncapped, OWNER, "PUT", PATH)).toEqual([{ key, message, created: true }]);
    expect(await ask(uncapped, OWNER)).toEqual([{ key, message }]);
    expect(await ask(uncapped, MEMBER)).toBeUndefined();
    // Changing the cap again isn't what causes it.
    expect(await ask(uncapped, OWNER, "PUT", PATH)).toEqual([{ key, message, created: false }]);
    // The deploy config has a cap too, so the alarms are there, whichever amount applies.
    const both = { ...deps, budgets: budgetsSchema.parse({ monthlyUsd: 200 }) };
    expect(await ask(both, OWNER, "PUT", PATH)).toEqual([]);
    expect(await ask(both, OWNER)).toEqual([]);
  });

  it("tells an organization nothing of it with several tenants", async () => {
    const hosted = { ...deps, budgets: budgetsSchema.parse({}), multiTenant: true };
    expect(await ask(hosted, OWNER)).toEqual([]);
    expect(await ask(hosted, OWNER, "PUT", PATH)).toEqual([]);
    expect(await ask(hosted, OWNER, "DELETE", PATH)).toEqual([]);
  });

  it("shows it in the Usage page's spend, to an owner only", async () => {
    const spendOf = async (ownerOrgs: string[]) => {
      const id = `session-spend-${ownerOrgs.length}`;
      await deps.store.createSession(sha256Hex(id), {
        login: "Mo",
        orgs: ["acme"],
        repos: ["acme/api"],
        writeRepos: [],
        ownerOrgs,
        expiresAt: new Date(NOW.getTime() + 3_600_000),
      });
      const usage = await handleDashboardRequest(
        { ...deps, budgets: budgetsSchema.parse({}) },
        request("GET", "/api/usage", { cookies: { [SESSION_COOKIE]: id } }),
      );
      return (JSON.parse(usage.body) as { spend: { spendWarnings?: unknown } }).spend.spendWarnings;
    };
    expect(await spendOf(["acme"])).toMatchObject([{ key: "budgets.monthlyUsd" }]);
    expect(await spendOf([])).toBeUndefined();
  });
});

describe("price warnings (NIC-1501)", () => {
  const warningsOf = (body: Record<string, unknown>) =>
    (
      body.priceWarnings as { providerId: string; tier: string; model: string; created?: boolean }[]
    ).map(
      ({ providerId, tier, model, created }) =>
        `${providerId} ${tier} ${model}${created === undefined ? "" : ` created=${created}`}`,
    );

  it("warns when a change prices a billed tier for another model, and marks what it caused", async () => {
    expect(warningsOf((await call(MEMBER, "GET", "/api/settings")).body)).toEqual([]);
    const put = await call(OWNER, "PUT", "/api/settings/providers.claude-api.models.standard", {
      value: "claude-fable-5-2",
    });
    expect(warningsOf(put.body)).toEqual(["claude-api standard claude-fable-5-2 created=true"]);
    expect((put.body.priceWarnings as { message: string }[])[0]?.message).toMatch(
      /claude-api's standard tier runs claude-fable-5-2, .*\$3 input, \$15 output.*budgets\.prices\.standard/,
    );
    expect(warningsOf((await call(MEMBER, "GET", "/api/settings")).body)).toEqual([
      "claude-api standard claude-fable-5-2",
    ]);
    // A later change that doesn't cause it still reports it, not as its own.
    const other = await call(OWNER, "PUT", "/api/settings/budgets.monthlyUsd", { value: 200 });
    expect(warningsOf(other.body)).toEqual(["claude-api standard claude-fable-5-2 created=false"]);
  });

  it("is quiet once the tier has a price, and warns again when the price is removed", async () => {
    await call(OWNER, "PUT", "/api/settings/providers.claude-api.models.standard", {
      value: "claude-fable-5-2",
    });
    const priced = await call(OWNER, "PUT", "/api/settings/budgets.prices.standard.input", {
      value: 5,
    });
    expect(warningsOf(priced.body)).toEqual([]);
    const removed = await call(OWNER, "DELETE", "/api/settings/budgets.prices.standard.input");
    expect(warningsOf(removed.body)).toEqual(["claude-api standard claude-fable-5-2 created=true"]);
  });

  it("shows them in the Usage page's spend", async () => {
    await call(OWNER, "PUT", "/api/settings/providers.claude-api.models.fast", {
      value: "claude-fable-5-2",
    });
    await deps.store.createSession(sha256Hex("session-usage"), {
      login: "Mo",
      orgs: ["acme"],
      repos: ["acme/api"],
      writeRepos: [],
      ownerOrgs: [],
      expiresAt: new Date(NOW.getTime() + 3_600_000),
    });
    const usage = await handleDashboardRequest(
      deps,
      request("GET", "/api/usage", { cookies: { [SESSION_COOKIE]: "session-usage" } }),
    );
    const spend = (JSON.parse(usage.body) as { spend: Record<string, unknown> }).spend;
    expect(warningsOf(spend)).toEqual(["claude-api fast claude-fable-5-2"]);
  });

  it("omits and refuses access overrides in Cloud mode (NIC-1551)", async () => {
    const cloudDeps: DashboardDeps = { ...deps, multiTenant: true };
    const getCloud = await handleDashboardRequest(
      cloudDeps,
      request("GET", "/api/settings", { headers: { [TOKEN_HEADER]: MEMBER } }),
    );
    expect(getCloud.status).toBe(200);
    const list = JSON.parse(getCloud.body) as { settings: { key: string }[] };
    expect(list.settings.some((entry) => entry.key.startsWith("access."))).toBe(false);

    const putAccess = await handleDashboardRequest(
      cloudDeps,
      request("PUT", "/api/settings/access.whenMissing", {
        headers: { [TOKEN_HEADER]: OWNER },
        body: JSON.stringify({ value: "notify" }),
      }),
    );
    expect(putAccess.status).toBe(400);
    expect(JSON.parse(putAccess.body)).toMatchObject({
      error: expect.stringContaining("Cloud mode"),
    });
    expect(await recorded()).toHaveLength(0);
  });

  it("doesn't show the deployment's monthly cap with several tenants (NIC-2446)", async () => {
    const PATH = "/api/settings/budgets.monthlyUsd";
    // The file's cap, which no answer below may have: $98,765.
    const budgets = budgetsSchema.parse({ monthlyUsd: 98_765, perRepoMonthlyUsd: 40 });
    const cloud = async (method: string, path: string, value?: number, who = OWNER) => {
      const response = await handleDashboardRequest(
        { ...deps, budgets, multiTenant: true },
        request(method, path, {
          headers: { [TOKEN_HEADER]: who },
          ...(value === undefined ? {} : { body: JSON.stringify({ value }) }),
        }),
      );
      expect(response.status).toBe(200);
      expect(response.body).not.toContain("98765");
      return JSON.parse(response.body) as { settings: Listed; value: unknown; source: string };
    };
    const shown = async (who: string) =>
      (await cloud("GET", "/api/settings", undefined, who)).settings.find(
        ({ key }) => key === "budgets.monthlyUsd",
      );
    for (const who of [MEMBER, OWNER]) {
      expect(await shown(who)).toMatchObject({ value: null, source: "file" });
    }
    // The organization's own cap is shown while it has one.
    expect(await cloud("PUT", PATH, 50)).toMatchObject({ value: 50, source: "database" });
    expect(await shown(MEMBER)).toMatchObject({ value: 50, source: "database" });
    expect(await cloud("DELETE", PATH)).toMatchObject({ value: null, source: "file" });
    // The operator's log keeps the amount.
    expect(logged.at(-1)?.fields).toMatchObject({ old: 50, new: 98_765, source: "file" });
  });

  it("leaves prices to the deploy file in Cloud mode, and lets a stored one go (NIC-2435)", async () => {
    const KEY = "budgets.prices.standard.input";
    // Stored before Cloud mode refused it, beside a model with no default price.
    await call(OWNER, "PUT", `/api/settings/${KEY}`, { value: 30 });
    await call(OWNER, "PUT", "/api/settings/providers.claude-api.models.standard", {
      value: "claude-fable-5-2",
    });
    const cloud = async (method: string, path: string, value?: number) => {
      const response = await handleDashboardRequest(
        { ...deps, multiTenant: true },
        request(method, path, {
          headers: { [TOKEN_HEADER]: OWNER },
          ...(value === undefined ? {} : { body: JSON.stringify({ value }) }),
        }),
      );
      return {
        status: response.status,
        body: JSON.parse(response.body) as {
          error?: string;
          settings: Listed;
          ignored: { key: string; reason: string }[];
          priceWarnings: { message: string }[];
        },
      };
    };
    const { body } = await cloud("GET", "/api/settings");
    expect(body.settings.filter(({ key }) => key.startsWith("budgets.prices."))).toEqual([]);
    expect(body.ignored).toMatchObject([{ key: KEY, reason: "the deploy file sets the prices" }]);
    expect(body.priceWarnings).toHaveLength(1);
    expect(body.priceWarnings[0]?.message).not.toContain("budgets.prices");

    const put = await cloud("PUT", `/api/settings/${KEY}`, 3);
    expect(put.status).toBe(400);
    expect(put.body.error).toContain("prices are set in the deploy config only");
    // It doesn't get in the way of another change.
    expect((await cloud("PUT", "/api/settings/budgets.monthlyUsd", 50)).status).toBe(200);
    expect((await cloud("DELETE", `/api/settings/${KEY}`)).status).toBe(200);
    expect((await cloud("GET", "/api/settings")).body.ignored).toEqual([]);
  });
});

describe("the push wait in Cloud mode (NIC-2493)", () => {
  it("is left to the deploy file, and a stored one is ignored until it's unset", async () => {
    const KEY = "reviewDebounceSeconds";
    const owner = { login: "octocat", source: "session" } as const;
    const cloud = async (method: string, path: string, value?: number) => {
      const response = await handleDashboardRequest(
        { ...deps, multiTenant: true },
        request(method, path, {
          headers: { [TOKEN_HEADER]: OWNER },
          ...(value === undefined ? {} : { body: JSON.stringify({ value }) }),
        }),
      );
      return {
        status: response.status,
        body: JSON.parse(response.body) as {
          error?: string;
          settings: Listed;
          ignored: { key: string; reason: string }[];
        },
      };
    };
    // Stored before Cloud mode refused it. The second is one the schema no longer takes.
    for (const stored of [5, 9999]) {
      await deps.settings?.change(KEY, stored, owner, () => undefined);
      const { status, body } = await cloud("GET", "/api/settings");
      expect(status).toBe(200);
      expect(body.settings.map(({ key }) => key)).not.toContain(KEY);
      expect(body.ignored).toMatchObject([
        { key: KEY, reason: "the deploy file sets the push wait" },
      ]);
      // It doesn't get in the way of another change.
      expect((await cloud("PUT", "/api/settings/maxExplanations", 4)).status).toBe(200);
    }
    const put = await cloud("PUT", `/api/settings/${KEY}`, 30);
    expect(put.status).toBe(400);
    expect(put.body.error).toContain("the push wait is set in the deploy config only");
    expect((await cloud("DELETE", `/api/settings/${KEY}`)).status).toBe(200);
    expect((await cloud("GET", "/api/settings")).body.ignored).toEqual([]);

    // Outside Cloud mode it's a setting as before.
    expect((await call(OWNER, "PUT", `/api/settings/${KEY}`, { value: 30 })).status).toBe(200);
  });
});

describe("an organization named with a token (NIC-2496)", () => {
  const ACME = { tenantId: "a1111111-1111-4111-8111-111111111111", login: "Acme" };
  const BETA = { tenantId: "b2222222-2222-4222-8222-222222222222", login: "beta" };
  const ACCOUNTS: Record<string, number> = { acme: 5001, beta: 5002, gamma: 5003 };
  const KEY = "/api/settings/maxExplanations";
  /** Olga owns acme and gamma, which isn't a tenant; Mo is a member of both; Kim of neither. */
  let lookups: string[];
  let limited: string[];
  const cloud: DashboardDeps = {
    ...deps,
    // The operator's own org: its owner must not get at the deployment's settings either.
    allowedOrgs: ["gamma"],
    multiTenant: true,
    github: {
      ...github,
      accountRole: async (token: string, org: string) => {
        lookups.push(org);
        const theirs = ["acme", "gamma"].includes(org.toLowerCase());
        const role = theirs ? (people[token]?.role ?? "none") : "none";
        return role === "none" ? { role } : { role, accountId: ACCOUNTS[org] ?? 0 };
      },
      tokenAccount: async (token: string) => ({ login: await github.login(token), accountId: 1 }),
    } as DashboardGitHub,
    multiTenantAuth: {
      listActiveTenants: async () =>
        [ACME, BETA].map((tenant, i) => ({
          ...tenant,
          githubInstallationId: 71 + i,
          githubAccountId: ACCOUNTS[tenant.login.toLowerCase()] ?? null,
          status: "active",
        })),
    },
    tenantDeps: (tenantId) => ({
      store: drizzleDashboardStore(db),
      settings: postgresSettings(db, tenantId),
    }),
    rateLimiter: {
      check: (tenantId) => {
        limited.push(tenantId);
        return { allowed: true, remaining: 1 };
      },
    },
  };
  const send = async (
    token: string,
    method: string,
    path: string,
    query: Record<string, string>,
    headers: Record<string, string> = {},
    given = cloud,
  ) => {
    const response = await handleDashboardRequest(
      given,
      request(method, path, {
        query,
        headers: { [TOKEN_HEADER]: token, ...headers },
        ...(method === "PUT" ? { body: JSON.stringify({ value: 7 }) } : {}),
      }),
    );
    return { status: response.status, body: JSON.parse(response.body) as Record<string, unknown> };
  };
  const stored = () => db.select({ tenantId: settings.tenantId, key: settings.key }).from(settings);

  beforeAll(async () => {
    await db.insert(tenants).values(
      [ACME, BETA].map(({ tenantId, login }) => ({
        id: tenantId,
        login,
        accountType: "Organization" as const,
        plan: "trial" as const,
        status: "active" as const,
      })),
    );
  });
  beforeEach(() => {
    lookups = [];
    limited = [];
  });

  it("reads and changes that organization's settings, whatever the login's case", async () => {
    for (const org of ["acme", "ACME"]) {
      expect((await send(OWNER, "PUT", KEY, { org })).status).toBe(200);
      expect(await stored()).toEqual([{ tenantId: ACME.tenantId, key: "maxExplanations" }]);
      const { status, body } = await send(MEMBER, "GET", "/api/settings", { org });
      expect(status).toBe(200);
      expect((body.settings as Listed).find(({ key }) => key === "maxExplanations")).toMatchObject({
        value: 7,
        source: "database",
      });
      expect((await send(OWNER, "DELETE", KEY, { org })).status).toBe(200);
      expect(await stored()).toEqual([]);
    }
  });

  it("answers each person as it does with the tenant header", async () => {
    const header = { [TENANT_HEADER]: ACME.tenantId };
    const expected: [string, string, number][] = [
      [OWNER, "GET", 200],
      [OWNER, "PUT", 200],
      [OWNER, "DELETE", 200],
      [MEMBER, "GET", 200],
      [MEMBER, "PUT", 403],
      [MEMBER, "DELETE", 403],
      [OUTSIDER, "GET", 403],
      [OUTSIDER, "PUT", 403],
      [OUTSIDER, "DELETE", 403],
      // An owner whose token can't administer orgs reads only.
      [OWNER_READ_ORG, "GET", 200],
      [OWNER_READ_ORG, "PUT", 403],
      [OWNER_FINE_GRAINED, "DELETE", 403],
    ];
    for (const [token, method, status] of expected) {
      const path = method === "GET" ? "/api/settings" : KEY;
      const named = await send(token, method, path, { org: "acme" });
      expect(named.status, `${people[token]?.login} ${method}`).toBe(status);
      expect(named).toEqual(await send(token, method, path, {}, header));
    }
    expect(await stored()).toEqual([]);
  });

  it("tells a stranger the same about a customer and anyone else", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const path = method === "GET" ? "/api/settings" : KEY;
      const customer = await send(OUTSIDER, method, path, { org: "beta" });
      expect(customer.status).toBe(403);
      expect(await send(OUTSIDER, method, path, { org: "nobody" })).toEqual(customer);
    }
    // GitHub is asked about both, and neither counts against a tenant's rate limit.
    expect(new Set(lookups)).toEqual(new Set(["beta", "nobody"]));
    expect(limited).toEqual([]);
  });

  it("gives a token GitHub refuses the same answer about a customer and anyone else", async () => {
    const refusing = {
      ...cloud,
      github: {
        ...cloud.github,
        accountRole: async () => {
          throw new DashboardGitHubError("reading an org membership", 403);
        },
      } as unknown as DashboardGitHub,
    };
    const ask = (org: string) => send(MEMBER, "GET", "/api/settings", { org }, {}, refusing);
    const customer = await ask("beta");
    expect(customer.status).toBe(403);
    expect(await ask("nobody")).toEqual(customer);
  });

  it("refuses one that isn't an active tenant, never using the deployment's settings", async () => {
    await postgresSettings(db).change(
      "maxExplanations",
      9,
      { login: "op", source: "session" },
      () => undefined,
    );
    const before = await stored();
    for (const method of ["GET", "PUT", "DELETE"]) {
      const path = method === "GET" ? "/api/settings" : KEY;
      // Beside a repository of the same owner too.
      for (const query of [{ org: "gamma" }, { org: "gamma", repo: "gamma/web" }]) {
        const refused = await send(OWNER, method, path, query);
        expect(refused.status).toBe(403);
        expect(refused.body.error).toContain("gamma isn't an active organization");
      }
    }
    expect(await stored()).toEqual(before);
  });

  it("refuses a header or repository of another organization", async () => {
    const beta = { [TENANT_HEADER]: BETA.tenantId };
    for (const [query, headers] of [
      [{ org: "acme" }, beta],
      [{ org: "acme", repo: "beta/web" }, {}],
      [{ org: "acme", repo: "nobody/web" }, {}],
      [{ org: "acme", repo: "beta/web" }, { [TENANT_HEADER]: ACME.tenantId }],
    ] as [Record<string, string>, Record<string, string>][]) {
      expect(await send(OWNER, "PUT", KEY, query, headers)).toEqual({
        status: 403,
        body: { error: "forbidden tenant" },
      });
    }
    expect(await stored()).toEqual([]);
    const agreeing = { [TENANT_HEADER]: ACME.tenantId };
    const both = await send(
      OWNER,
      "GET",
      "/api/settings",
      { org: "acme", repo: "Acme/web" },
      agreeing,
    );
    expect(both.status).toBe(200);
  });

  it("refuses a malformed login before it asks GitHub about it", async () => {
    for (const org of ["", " ", "acme ", "acme/web", "acme,beta", "-acme", "a".repeat(40)]) {
      const refused = await send(OWNER, "GET", "/api/settings", { org });
      expect(refused.status, org).toBe(400);
      expect(refused.body.error).toContain("GitHub login");
    }
    expect(lookups).toEqual([]);
  });

  it("says what to pass when no organization is named", async () => {
    const { status, body } = await send(OWNER, "GET", "/api/settings", {});
    expect(status).toBe(400);
    expect(body.error).toContain("--org <login>");
  });

  it("is refused on a single-tenant deployment, whose settings are shared", async () => {
    for (const org of ["acme", "nobody"]) {
      const refused = await send(OWNER, "PUT", KEY, { org }, {}, deps);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain("leave out --org");
    }
    expect(await stored()).toEqual([]);
    expect((await send(OWNER, "PUT", KEY, {}, {}, deps)).status).toBe(200);
  });

  it("changes nothing for a signed-in person", async () => {
    const hash = sha256Hex("cookie-org");
    await deps.store.createSession(hash, {
      login: "Mo",
      orgs: ["acme"],
      ownerOrgs: [],
      repos: [],
      writeRepos: [],
      expiresAt: new Date(NOW.getTime() + 3_600_000),
    });
    const grant = {
      s: hash.slice(0, 16),
      a: ACME.tenantId,
      t: [{ id: ACME.tenantId, l: ACME.login, r: "member" }],
    };
    const cookies = {
      [SESSION_COOKIE]: "cookie-org",
      [TENANT_COOKIE]: sign(await deps.signingKey(), grant),
    };
    // `org` is a token request's only: a session keeps to the tenant its cookie grants.
    for (const [given, own] of [
      [deps, { [SESSION_COOKIE]: "cookie-org" }],
      [cloud, cookies],
    ] as const) {
      const ask = (query: Record<string, string>) =>
        handleDashboardRequest(
          given,
          request("GET", "/api/settings", { query, cookies: { ...own } }),
        );
      const plain = await ask({});
      expect(plain.status).toBe(200);
      for (const org of ["beta", "nobody", ""]) expect(await ask({ org })).toEqual(plain);
    }
  });
});
