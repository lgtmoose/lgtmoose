import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryLearningStore } from "@lgtmoose/learnings";
import {
  PersonAddUnconfirmedError,
  PersonStoreNoTimeError,
  secretsDirPersonStore,
  type PersonAccountStore,
} from "@lgtmoose/person-credentials";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AccountCooldown,
  type Contributor,
  type PersonUse,
  type PersonalProviderView,
} from "./dashboard-contributors.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import { SESSION_COOKIE, sha256Hex } from "./dashboard-http.js";
import type { DashboardSession, DashboardStore } from "./dashboard-store.js";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";

/** A person's several accounts for one provider, on the Contributors page (NIC-2618). */

const ORIGIN = "https://d123.cloudfront.net";
const BOB = 202;
const OWNER = 101;
const HOUR = 3600_000;
const token = (n: number | string) => `sk-ant-oat01-${String(n).repeat(40)}`;
const CLAUDE: PersonalProviderView = {
  providerId: "claude",
  harness: "claude-code",
  authMethods: ["oauth-token", "api-key"],
};

const session = (login: string, userId: number, ownerOrgs: string[]): DashboardSession => ({
  login,
  userId,
  orgs: ["acme"],
  repos: ["acme/api"],
  writeRepos: [],
  ownerOrgs,
  expiresAt: new Date(Date.now() + HOUR),
});
const SESSIONS = { bob: session("bob", BOB, []), owner: session("alice", OWNER, ["acme"]) };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lgtmoose-accounts-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(options: { store?: (real: PersonAccountStore) => PersonAccountStore } = {}) {
  const real = secretsDirPersonStore(dir, { uid: process.getuid?.() ?? 0 });
  const logs: unknown[] = [];
  const use = new Map<number, PersonUse>();
  const sessions = new Map(
    Object.entries(SESSIONS).map(([cookie, one]) => [sha256Hex(cookie), one]),
  );
  const people: Contributor[] = [{ userId: BOB, login: "bob", lastReviewedAt: new Date() }];
  const providers = [CLAUDE];
  const deps: DashboardDeps = {
    store: {
      session: async (hash: string) => sessions.get(hash),
    } as unknown as DashboardStore,
    learnings: memoryLearningStore(),
    feedbackReport: async () => undefined,
    github: {} as DashboardGitHub,
    oauthClient: async () => undefined,
    signingKey: async () => Buffer.from("k".repeat(64)),
    origin: async () => ORIGIN,
    allowedOrgs: ["acme"],
    contributors: {
      store: {
        contributors: async () => people,
        personUse: async (userIds, _now, repos) =>
          // As the store does: no cooldown on an owner's view of someone else.
          repos === undefined
            ? new Map([...use].filter(([userId]) => userIds.includes(userId)))
            : new Map(),
        personProviders: async () => ["claude", "old"],
      },
      credentials: options.store?.(real) ?? real,
      enabled: true,
      providers,
    },
    now: () => new Date(),
    log: (message, fields) => logs.push([message, fields]),
  };
  const send = async (path: string, body: object = {}, who: keyof typeof SESSIONS = "bob") => {
    const response = await handleDashboardRequest(deps, {
      method: "POST",
      path: `/api/me/credentials/claude${path}`,
      query: {},
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      cookies: { [SESSION_COOKIE]: who },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: JSON.parse(response.body) as Record<string, unknown> };
  };
  const page = async (who: keyof typeof SESSIONS = "bob") => {
    const response = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/contributors",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: who },
    });
    expect(response.status).toBe(200);
    return { text: response.body, ...(JSON.parse(response.body) as Page) };
  };
  const add = (n: number | string, name?: string) =>
    send("/accounts", {
      token: token(n),
      auth: "oauth-token",
      confirm: true,
      ...(name === undefined ? {} : { name }),
    });
  /** Bob's accounts as his page lists them. */
  const listed = async () =>
    (await page()).own[0]?.accounts.map(({ account, label }) => `${account}:${label}`);
  const rests = (cooldowns: Record<number, AccountCooldown>) => {
    const { 1: first, ...further } = cooldowns;
    use.set(BOB, {
      lastUsedAt: undefined,
      limitHit: false,
      fellBackTo: undefined,
      reason: undefined,
      coolingDownUntil: first?.until,
      coolingDownReason: first?.reason,
      coolingDownSince: first?.since,
      furtherCooldowns: new Map(
        Object.entries(further).map(([account, one]) => [Number(account), one]),
      ),
    });
  };
  return { deps, real, logs, providers, send, page, add, listed, rests };
}

interface Page {
  rows: { login: string; credentials: Record<string, unknown>[] }[];
  own: {
    accounts: ({ account: number; label: string } & Record<string, unknown>)[];
    canAdd: boolean;
    removed: number;
    freeAt?: string;
  }[];
  orphaned: Record<string, unknown>[];
}

describe("your own accounts", () => {
  it("adds, lists, orders, renames, replaces and removes them, each alone", async () => {
    const t = setup();
    expect((await t.page()).own).toEqual([
      { providerId: "claude", accounts: [], canAdd: true, removed: 0 },
    ]);
    expect(await t.add(1)).toMatchObject({ status: 200, body: { stored: true } });
    expect(await t.add(2, "Personal")).toMatchObject({ status: 200 });
    expect(await t.add(3, " ")).toMatchObject({ status: 200 });
    expect(await t.listed()).toEqual(["1:Account 1", "2:Personal", "3:Account 3"]);
    expect(await t.send("/accounts/order", { order: [2, 3, 1] })).toEqual({
      status: 200,
      body: { ordered: true },
    });
    expect((await t.send("/accounts/1/name", { name: "Work" })).status).toBe(200);
    const key = { token: "sk-ant-api03-abcdefgh", auth: "api-key", confirm: true };
    expect(await t.send("/accounts/3", key)).toMatchObject({
      status: 200,
      body: { outcome: "updated" },
    });
    expect(await t.listed()).toEqual(["2:Personal", "3:Account 3", "1:Work"]);
    expect((await t.page()).own[0]?.accounts[1]).toMatchObject({ auth: "api-key" });
    expect(await t.send("/accounts/2/remove")).toMatchObject({ body: { status: "removed" } });
    expect(await t.listed()).toEqual(["3:Account 3", "1:Work"]);
    // The routes from before accounts are the first account's.
    expect((await t.send("/remove")).status).toBe(200);
    expect(await t.listed()).toEqual(["3:Account 3"]);
  });

  it("logs numbers, never a name or a credential", async () => {
    const t = setup();
    await t.add(1, "Zanzibar");
    await t.add(2, "Timbuktu");
    await t.send("/accounts/2/name", { name: "Ouagadougou" });
    await t.send("/accounts/1/name", { name: "Ouagadougou" });
    await t.send("/accounts/order", { order: [2, 1] });
    await t.send("/accounts/2/remove");
    const logged = JSON.stringify(t.logs);
    expect(logged).not.toMatch(/Zanzibar|Timbuktu|Ouagadougou|sk-ant/);
    expect(logged).toContain('"account":2');
  });

  it("loses no account to a double click or a second tab", async () => {
    const t = setup();
    await t.add(1);
    const both = await Promise.all([t.add("a", "A"), t.add("b", "B")]);
    expect(both.map(({ status }) => status)).toEqual([200, 200]);
    // Either may come first.
    const all = (await t.listed()) ?? [];
    expect(all.map((one) => one.slice(2)).toSorted()).toEqual(["A", "Account 1", "B"]);
    expect(all.map((one) => one.slice(0, 1)).toSorted()).toEqual(["1", "2", "3"]);
    // A tab whose list is out of date: refused, with nothing changed.
    await t.send("/accounts/3/remove");
    for (const [path, body] of [
      ["/accounts/order", { order: [3, 2, 1] }],
      ["/accounts/3", { token: token("c"), auth: "oauth-token", confirm: true }],
      ["/accounts/3/name", { name: "C" }],
    ] as const) {
      const reply = await t.send(path, body);
      expect([path, reply.status]).toEqual([path, 409]);
      expect(reply.body.reason).toEqual(
        expect.stringMatching(/changed since this page loaded|isn't stored any more/),
      );
    }
    expect(await t.listed()).toEqual(all.filter((one) => !one.startsWith("3:")));
  });

  it("refuses a sixth, a name taken or not allowed, and a bad order", async () => {
    const t = setup();
    for (const n of [1, 2, 3, 4, 5]) await t.add(n, `n${n}`);
    expect((await t.page()).own[0]?.canAdd).toBe(false);
    expect(await t.add(6)).toMatchObject({ status: 409, body: { error: "account-full" } });
    expect(await t.send("/accounts/1/name", { name: "N2" })).toMatchObject({
      status: 400,
      body: { error: "account-name-taken" },
    });
    const pasted = await t.send("/accounts/1/name", { name: token(7) });
    expect(pasted).toMatchObject({ status: 400, body: { error: "account-name" } });
    expect(JSON.stringify(pasted.body)).not.toContain("sk-ant-oat01");
    for (const body of [{}, { order: [] }, { order: [1, 9] }, { order: "1" }]) {
      expect((await t.send("/accounts/order", body)).status).toBe(400);
    }
    for (const path of ["/accounts/6", "/accounts/0/remove", "/accounts/1/order"]) {
      expect((await t.send(path)).status).toBe(404);
    }
    expect(await t.listed()).toEqual(["1:n1", "2:n2", "3:n3", "4:n4", "5:n5"]);
  });

  it("says when there's room again, while removed accounts hold their numbers", async () => {
    const freeAt = new Date("2027-01-03T10:00:00Z");
    const t = setup({
      store: (real) => ({
        ...real,
        overview: async (userId, providerId) => ({
          ...(await real.overview(userId, providerId)),
          removed: [
            { account: 4, freeAt },
            { account: 5, freeAt: undefined },
          ],
        }),
      }),
    });
    for (const n of [1, 2, 3]) await t.add(n);
    expect((await t.page()).own[0]).toMatchObject({
      canAdd: false,
      removed: 2,
      freeAt: freeAt.toISOString(),
    });
  });

  it("says what it couldn't confirm, or had no time for, or only did in part", async () => {
    let failure: Error = new PersonAddUnconfirmedError(new Error("timeout"));
    const t = setup({
      store: (real) => ({
        ...real,
        add: async () => {
          throw failure;
        },
        rename: async () => {
          throw failure;
        },
        reorder: async (userId, providerId) => ({
          accounts: await real.list(userId, providerId),
          failed: new Error("throttled"),
        }),
      }),
    });
    expect(await t.add(1)).toMatchObject({ status: 503, body: { error: "account-unconfirmed" } });
    failure = new PersonStoreNoTimeError();
    expect(await t.add(1)).toMatchObject({ status: 503, body: { error: "try-again" } });
    expect((await t.send("/accounts/1/name", { name: "x" })).status).toBe(503);
    expect(await t.send("/accounts/order", { order: [1] })).toEqual({
      status: 200,
      body: { ordered: false },
    });
  });

  it("shows the person's own as they are now, whatever it read a moment ago", async () => {
    const t = setup();
    await t.page();
    // Through another instance than this, or the CLI.
    await t.real.add(BOB, "bob", { ...CLAUDE, auth: "oauth-token" }, token(1));
    expect(await t.listed()).toEqual(["1:Account 1"]);
  });

  it("answers an add with the date of the account it added", async () => {
    const old = new Date("2026-01-02T03:04:05.000Z");
    const t = setup({
      store: (real) => ({
        ...real,
        overview: async (userId, providerId) => {
          const { accounts, removed } = await real.overview(userId, providerId);
          const dated = accounts.map((one) =>
            one.account === 1 ? { ...one, storedAt: old, versionStoredAt: new Date() } : one,
          );
          return { accounts: dated, removed };
        },
      }),
    });
    await t.add(1);
    const { body } = await t.add(2);
    expect(Date.parse(body.storedAt as string)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("lists every account of a provider the config no longer has, to remove one by one", async () => {
    const t = setup();
    await t.add(1, "Work");
    await t.add(2);
    t.providers.splice(0, 1, { ...CLAUDE, providerId: "other" });
    const { orphaned, own } = await t.page();
    expect(own).toEqual([{ providerId: "other", accounts: [], canAdd: true, removed: 0 }]);
    expect(orphaned).toMatchObject([
      { providerId: "claude", account: 1, label: "Work" },
      {
        providerId: "claude",
        account: 2,
        label: "Account 2",
        removeCommand: "pnpm lgtmoose auth remove --mine --id claude --account 'Account 2'",
      },
    ]);
    expect((await t.send("/accounts/2/remove")).status).toBe(200);
    expect((await t.send("/accounts/2/remove")).status).toBe(404);
    expect((await t.page()).orphaned).toMatchObject([{ account: 1 }]);
    expect((await t.add(3)).status).toBe(404);
  });
});

describe("which account is resting", () => {
  const soon = new Date(Date.now() + HOUR);
  const later = new Date(Date.now() + 5 * HOUR);

  it("says of each whether it rests, until when, or that it can't tell", async () => {
    const t = setup({
      store: (real) => ({
        ...real,
        overview: async (userId, providerId) => {
          const { accounts, removed } = await real.overview(userId, providerId);
          // When the third was stored isn't known.
          const vague = accounts.map((one) =>
            one.account === 3
              ? { ...one, storedAt: undefined, lastStoredAt: undefined, versionStoredAt: undefined }
              : one,
          );
          return { accounts: vague, removed };
        },
      }),
    });
    for (const n of [1, 2, 3, 4]) await t.add(n);
    const since = new Date(Date.now() + 60_000);
    t.rests({
      1: { until: soon, reason: "plan_limit", since },
      // Stored again since.
      2: { until: later, reason: "plan_limit", since: new Date(Date.now() - HOUR) },
      3: { until: later, reason: "rate_limit", since },
    });
    const { own, rows } = await t.page();
    expect(own[0]?.accounts).toMatchObject([
      { account: 1, state: "resting", restingUntil: soon.toISOString() },
      { account: 2, state: "ready" },
      { account: 3, state: "unsure", restingUntil: later.toISOString() },
      { account: 4, state: "ready" },
    ]);
    expect(own[0]?.accounts[1]).not.toHaveProperty("restingUntil");
    // One can be used, so the person isn't held up.
    expect(rows[0]?.credentials[0]).toMatchObject({ accounts: 4, runsOn: "own" });
    expect(rows[0]?.credentials[0]).not.toHaveProperty("coolingDownUntil");
  });

  it("has the row speak for an account that hasn't expired, even a resting one", async () => {
    const t = setup({
      store: (real) => ({
        ...real,
        overview: async (userId, providerId) => {
          const { accounts, removed } = await real.overview(userId, providerId);
          const storedAt = new Date(Date.now() - 400 * 24 * HOUR);
          const aged = accounts.map((one) =>
            one.account === 1 ? { ...one, storedAt, versionStoredAt: new Date() } : one,
          );
          return { accounts: aged, removed };
        },
      }),
    });
    for (const n of [1, 2]) await t.add(n);
    expect((await t.page()).rows[0]?.credentials[0]).toMatchObject({ runsOn: "own", expiry: "ok" });
    const since = new Date(Date.now() + 60_000);
    t.rests({ 2: { until: soon, reason: "plan_limit", since } });
    expect((await t.page()).rows[0]?.credentials[0]).toMatchObject({
      runsOn: "own",
      coolingDownUntil: soon.toISOString(),
    });
    await t.send("/accounts/2/remove");
    expect((await t.page()).rows[0]?.credentials[0]).toMatchObject({ runsOn: "expired" });
  });

  it("has the row cool down only while every account does, until the first is back", async () => {
    const t = setup();
    for (const n of [1, 2]) await t.add(n);
    const since = new Date(Date.now() + 60_000);
    t.rests({
      1: { until: later, reason: "plan_limit", since },
      2: { until: soon, reason: "rate_limit", since },
    });
    expect((await t.page()).rows[0]?.credentials[0]).toMatchObject({
      accounts: 2,
      coolingDownUntil: soon.toISOString(),
      coolingDownReason: "rate_limit",
    });
  });

  it("tells an owner how many accounts someone has, never their names or which one rests", async () => {
    const t = setup();
    await t.add(1, "Zanzibar");
    await t.add(2, "Timbuktu");
    t.rests({ 1: { until: soon, reason: "plan_limit", since: new Date(Date.now() + 60_000) } });
    const { rows, own, text } = await t.page("owner");
    const bob = rows.find(({ login }) => login === "bob");
    expect(bob?.credentials[0]).toMatchObject({ token: "stored", accounts: 2 });
    expect(bob?.credentials[0]).not.toHaveProperty("coolingDownUntil");
    expect(text).not.toMatch(/Zanzibar|Timbuktu/);
    // Their own, of which they have none.
    expect(own[0]?.accounts).toEqual([]);
    // Nor can they change them: every route is the session's own person's.
    expect((await t.send("/accounts/1/name", { name: "x" }, "owner")).status).toBe(409);
    expect(await t.listed()).toEqual(["1:Zanzibar", "2:Timbuktu"]);
  });
});
