import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import {
  cachedDescriptions,
  lastUseOutcome,
  redactToken,
  tokenExpiry,
  type Contributor,
  type ContributorStore,
  type PersonUse,
} from "./dashboard-contributors.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import { SESSION_COOKIE, sha256Hex, type DashboardRequest } from "./dashboard-http.js";
import type { DashboardSession, DashboardStore } from "./dashboard-store.js";
import {
  secretsManagerPersonStore,
  type PersonCredentialStore,
} from "@lgtmoose/person-credentials";

const ORIGIN = "https://d123.cloudfront.net";
const NOW = new Date("2026-12-01T10:00:00Z");
const DAY = 24 * 3600 * 1000;
const TOKEN = `sk-ant-oat01-${"A".repeat(90)}_x-y`;

const ALICE = 101;
const BOB = 202;
const CAROL = 303;
const ERIN = 505;

/** Who opened a reviewed PR where: acme's repositories and other's. */
const PEOPLE: Record<string, Contributor[]> = {
  "acme/api": [
    { userId: BOB, login: "bob", lastReviewedAt: new Date(NOW.getTime() - DAY) },
    { userId: ALICE, login: "alice", lastReviewedAt: new Date(NOW.getTime() - 2 * DAY) },
    { userId: undefined, login: "old-timer", lastReviewedAt: new Date(NOW.getTime() - 90 * DAY) },
    {
      userId: 999,
      login: "dependabot[bot]",
      lastReviewedAt: new Date(NOW.getTime() - 3 * DAY),
    },
    { userId: ERIN, login: "erin", lastReviewedAt: new Date(NOW.getTime() - 4 * DAY) },
  ],
  "other/app": [{ userId: CAROL, login: "carol", lastReviewedAt: NOW }],
};

function fakeContributors(people: Record<string, Contributor[]> = PEOPLE): ContributorStore & {
  asked: string[][];
  usage: { userIds: number[]; repos: string[] | undefined }[];
} {
  const asked: string[][] = [];
  const usage: { userIds: number[]; repos: string[] | undefined }[] = [];
  return {
    asked,
    usage,
    async contributors(repos, limit) {
      asked.push([...repos]);
      return repos.flatMap((repo) => people[repo] ?? []).slice(0, limit);
    },
    // As the store does: with `repos`, only use in those repositories, and no cooldown.
    async personUse(userIds, _now, repos) {
      usage.push({ userIds: [...userIds], repos: repos === undefined ? undefined : [...repos] });
      const use = new Map<number, PersonUse>();
      for (const [userId, { repo, use: entry }] of USE) {
        if (!userIds.includes(userId)) continue;
        if (repos !== undefined && !repos.includes(repo)) continue;
        use.set(
          userId,
          repos === undefined
            ? entry
            : { ...entry, coolingDownUntil: undefined, coolingDownReason: undefined },
        );
      }
      return use;
    },
  };
}

/** Each person's newest use of their own token, and the repository it was in. */
const USE = new Map<number, { repo: string; use: PersonUse }>([
  [
    BOB,
    {
      repo: "acme/api",
      use: {
        lastUsedAt: new Date(NOW.getTime() - 3600_000),
        limitHit: true,
        fellBackTo: "bedrock",
        reason: "plan_limit",
        coolingDownUntil: new Date(NOW.getTime() + 3600_000),
        coolingDownReason: "plan_limit",
      },
    },
  ],
  [
    ALICE,
    {
      repo: "acme/api",
      use: {
        lastUsedAt: new Date(NOW.getTime() - 7200_000),
        limitHit: false,
        fellBackTo: undefined,
        reason: undefined,
        coolingDownUntil: undefined,
        coolingDownReason: undefined,
      },
    },
  ],
  // Erin opened a PR in acme, but her token was last used in another org's repository.
  [
    ERIN,
    {
      repo: "other/app",
      use: {
        lastUsedAt: new Date(NOW.getTime() - 600_000),
        limitHit: false,
        fellBackTo: "bedrock",
        reason: "auth",
        coolingDownUntil: new Date(NOW.getTime() + 600_000),
        coolingDownReason: "auth",
      },
    },
  ],
]);

/** A person credential store in memory, recording every call; it can be told to fail. */
function fakeCredentials(): PersonCredentialStore & {
  tokens: Map<number, { login: string; token: string; storedAt: Date }>;
  calls: string[];
  fail: Error | undefined;
  describeFails: boolean;
} {
  const tokens = new Map<number, { login: string; token: string; storedAt: Date }>();
  tokens.set(BOB, {
    login: "bob",
    token: "bob-token",
    storedAt: new Date(NOW.getTime() - 340 * DAY),
  });
  const calls: string[] = [];
  const self = {
    tokens,
    calls,
    fail: undefined as Error | undefined,
    describeFails: false,
    async store(userId: number, login: string, token: string) {
      calls.push(`store:${userId}:${login}`);
      if (self.fail !== undefined) throw self.fail;
      const outcome = tokens.has(userId) ? ("updated" as const) : ("created" as const);
      tokens.set(userId, { login, token, storedAt: NOW });
      return { outcome };
    },
    async remove(userId: number) {
      calls.push(`remove:${userId}`);
      if (self.fail !== undefined) throw self.fail;
      if (!tokens.delete(userId)) return { status: "missing" as const };
      return { status: "removed" as const, deletionDate: new Date(NOW.getTime() + 7 * DAY) };
    },
    async describe(userId: number) {
      calls.push(`describe:${userId}`);
      if (self.describeFails) throw new Error("ThrottlingException");
      const entry = tokens.get(userId);
      // With the value too, as a careless store might: the page must never pass it on.
      return entry === undefined
        ? undefined
        : { storedAt: entry.storedAt, login: entry.login, value: entry.token };
    },
  };
  return self;
}

const SESSIONS: Record<string, DashboardSession> = {
  owner: {
    login: "alice",
    userId: ALICE,
    orgs: ["acme", "other"],
    repos: ["acme/api", "other/app"],
    writeRepos: [],
    ownerOrgs: ["acme"],
    expiresAt: new Date(NOW.getTime() + 3600_000),
  },
  member: {
    login: "bob",
    userId: BOB,
    orgs: ["acme"],
    repos: ["acme/api"],
    writeRepos: ["acme/api"],
    ownerOrgs: [],
    expiresAt: new Date(NOW.getTime() + 3600_000),
  },
  // From before user IDs were kept.
  legacy: {
    login: "dave",
    orgs: ["acme"],
    repos: ["acme/api"],
    writeRepos: [],
    ownerOrgs: [],
    expiresAt: new Date(NOW.getTime() + 3600_000),
  },
  // An Enterprise Managed User: the login has an underscore.
  emu: {
    login: "jdoe_acme",
    userId: 909,
    orgs: ["acme"],
    repos: ["acme/api"],
    writeRepos: [],
    ownerOrgs: [],
    expiresAt: new Date(NOW.getTime() + 3600_000),
  },
  // A login no GitHub account has, to see the store's refusal reach the page.
  oddLogin: {
    login: "not.a.login",
    userId: 910,
    orgs: ["acme"],
    repos: ["acme/api"],
    writeRepos: [],
    ownerOrgs: [],
    expiresAt: new Date(NOW.getTime() + 3600_000),
  },
  // The owner, signed in before user IDs were kept.
  ownerLegacy: {
    login: "Alice",
    orgs: ["acme"],
    repos: ["acme/api"],
    writeRepos: [],
    ownerOrgs: ["acme"],
    expiresAt: new Date(NOW.getTime() + 3600_000),
  },
};

function setup(
  options: {
    enabled?: boolean;
    contributors?: false;
    people?: Record<string, Contributor[]>;
    /** Docker compose: no credential store, so the token is managed with the CLI. */
    compose?: boolean;
    credentials?: PersonCredentialStore;
    describeBudgetMs?: number;
  } = {},
) {
  const sessions = new Map(
    Object.entries(SESSIONS).map(([token, session]) => [sha256Hex(token), session]),
  );
  const store = {
    async session(hash: string) {
      return sessions.get(hash);
    },
  } as unknown as DashboardStore;
  const contributors = fakeContributors(options.people);
  const credentials = fakeCredentials();
  const logs: { message: string; fields: Record<string, unknown> | undefined }[] = [];
  const deps: DashboardDeps = {
    store,
    learnings: memoryLearningStore(),
    feedbackReport: async () => undefined,
    github: {} as DashboardGitHub,
    oauthClient: async () => undefined,
    signingKey: async () => Buffer.from("k".repeat(64)),
    origin: async () => ORIGIN,
    allowedOrgs: ["acme", "other"],
    ...(options.contributors === false
      ? {}
      : {
          contributors: {
            store: contributors,
            credentials:
              options.compose === true ? undefined : (options.credentials ?? credentials),
            enabled: options.enabled ?? true,
            ...(options.describeBudgetMs === undefined
              ? {}
              : { describeBudgetMs: options.describeBudgetMs }),
          },
        }),
    now: () => NOW,
    log: (message, fields) => logs.push({ message, fields }),
  };
  return { deps, contributors, credentials, logs };
}

function request(
  who: keyof typeof SESSIONS,
  method: string,
  path: string,
  options: Partial<DashboardRequest> = {},
): DashboardRequest {
  return {
    method,
    path,
    query: {},
    headers: method === "GET" ? {} : { origin: ORIGIN, "sec-fetch-site": "same-origin" },
    cookies: { [SESSION_COOKIE]: who },
    ...options,
  };
}

type Row = Record<string, unknown> & { login: string };

async function rows(deps: DashboardDeps, who: keyof typeof SESSIONS) {
  const response = await handleDashboardRequest(deps, request(who, "GET", "/api/contributors"));
  expect(response.status).toBe(200);
  return JSON.parse(response.body) as Record<string, unknown> & { rows: Row[] };
}

describe("the Contributors page (NIC-1231)", () => {
  it("shows an org owner every contributor in that org's repositories, and themselves first", async () => {
    const { deps, contributors } = setup();
    const body = await rows(deps, "owner");
    expect(body.scope).toBe("owner");
    // Only acme's repositories: alice can see other/app but doesn't own other.
    expect(contributors.asked).toEqual([["acme/api"]]);
    expect(body.rows.map((row) => row.login)).toEqual([
      "alice",
      "bob",
      "old-timer",
      "dependabot[bot]",
      "erin",
    ]);
    expect(body.rows[0]).toMatchObject({
      you: true,
      userId: ALICE,
      token: "none",
      runsOn: "shared",
    });
  });

  it("says whose credential each runs on, when it was stored and expires, and its last use", async () => {
    const { deps } = setup();
    const bob = (await rows(deps, "owner")).rows.find((row) => row.login === "bob");
    const storedAt = new Date(NOW.getTime() - 340 * DAY);
    expect(bob).toEqual({
      login: "bob",
      userId: BOB,
      you: false,
      bot: false,
      lastReviewedAt: new Date(NOW.getTime() - DAY).toISOString(),
      token: "stored",
      runsOn: "own",
      storedAt: storedAt.toISOString(),
      expiresAt: new Date(storedAt.getTime() + 365 * DAY).toISOString(),
      // Stored 340 days ago: past the 330-day warning.
      expiry: "soon",
      lastUsedAt: new Date(NOW.getTime() - 3600_000).toISOString(),
      lastUse: { outcome: "limit", fellBackTo: "bedrock", reason: "plan_limit" },
      // No cooldown on an owner's view of someone else: it may come from another org's review.
    });
    // Bob's own view has his cooldown.
    const own = (await rows(deps, "member")).rows[0];
    expect(own).toMatchObject({
      coolingDownUntil: new Date(NOW.getTime() + 3600_000).toISOString(),
      coolingDownReason: "plan_limit",
    });
  });

  it("shows an owner others' use only in the owner's repositories, and the viewer all of theirs", async () => {
    const { deps, contributors } = setup();
    const list = (await rows(deps, "owner")).rows;
    // Erin's token was last used in other/app, which alice doesn't own: none of it shows.
    const erin = list.find((row) => row.login === "erin");
    expect(erin).toBeDefined();
    expect(erin).not.toHaveProperty("lastUsedAt");
    expect(erin).not.toHaveProperty("lastUse");
    expect(erin).not.toHaveProperty("coolingDownUntil");
    // Others are asked about in acme's repositories; alice herself everywhere.
    expect(contributors.usage).toEqual(
      expect.arrayContaining([
        { userIds: [BOB, 999, ERIN], repos: ["acme/api"] },
        { userIds: [ALICE], repos: undefined },
      ]),
    );
  });

  it("lists the viewer once when their session has a user ID but their PRs predate them", async () => {
    // Alice's only reviewed PRs were recorded before author IDs were kept.
    const { deps } = setup({
      people: {
        "acme/api": [
          { userId: BOB, login: "bob", lastReviewedAt: new Date(NOW.getTime() - DAY) },
          { userId: undefined, login: "Alice", lastReviewedAt: new Date(NOW.getTime() - 5 * DAY) },
        ],
      },
    });
    const list = (await rows(deps, "owner")).rows;
    expect(list.map((row) => row.login)).toEqual(["alice", "bob"]);
    expect(list[0]).toMatchObject({
      you: true,
      userId: ALICE,
      lastReviewedAt: new Date(NOW.getTime() - 5 * DAY).toISOString(),
    });
  });

  it("lists the viewer once when their session predates user IDs but their PRs have one", async () => {
    const { deps } = setup();
    const body = await rows(deps, "ownerLegacy");
    const alices = body.rows.filter((row) => row.login.toLowerCase() === "alice");
    expect(alices).toHaveLength(1);
    // One row, but the session never adopts an ID from a login match: sign in again.
    expect(alices[0]).toMatchObject({ you: true, token: "unknown", runsOn: "unknown" });
    expect(alices[0]).not.toHaveProperty("userId");
    expect(alices[0]).not.toHaveProperty("storedAt");
    // Still no form until they sign in again.
    expect(body.canChange).toBe(false);
  });

  it("shows an old session nothing of whoever took its login since, beyond the owner's repositories", async () => {
    // Alice renamed herself; someone else (Erin's ID) took "alice" and stored a token, used it
    // last in another org, and is cooling down. Alice signed in before IDs were kept.
    const { deps, credentials, contributors } = setup({
      people: { "acme/api": [{ userId: ERIN, login: "alice", lastReviewedAt: NOW }] },
    });
    credentials.tokens.set(ERIN, { login: "alice", token: TOKEN, storedAt: NOW });
    const body = await rows(deps, "ownerLegacy");
    expect(body.rows).toHaveLength(1);
    const own = body.rows[0];
    expect(own).toMatchObject({ you: true, token: "unknown", runsOn: "unknown" });
    expect(own).not.toHaveProperty("userId");
    expect(own).not.toHaveProperty("storedAt");
    // Erin's last use was in other/app: not in acme's repositories, so none of it shows.
    expect(own).not.toHaveProperty("lastUsedAt");
    expect(own).not.toHaveProperty("coolingDownUntil");
    // Her token was never looked up, and her use only within acme's repositories.
    expect(credentials.calls).not.toContain(`describe:${ERIN}`);
    expect(contributors.usage).toEqual([{ userIds: [ERIN], repos: ["acme/api"] }]);
  });

  it("keeps someone else who once had the viewer's login apart", async () => {
    const { deps } = setup({
      people: {
        "acme/api": [{ userId: 777, login: "alice", lastReviewedAt: NOW }],
      },
    });
    const list = (await rows(deps, "owner")).rows;
    expect(list.map((row) => [row.login, row.userId])).toEqual([
      ["alice", ALICE],
      ["alice", 777],
    ]);
  });

  it("marks a person without a recorded user ID unknown, and a bot as on the shared provider", async () => {
    const { deps, credentials } = setup();
    const list = (await rows(deps, "owner")).rows;
    expect(list.find((row) => row.login === "old-timer")).toMatchObject({
      token: "unknown",
      // Their next PR may run on their own token: unknown, not shared.
      runsOn: "unknown",
    });
    expect(list.find((row) => row.login === "dependabot[bot]")).toMatchObject({
      bot: true,
      token: "none",
      runsOn: "shared",
    });
    // Neither is asked about: no ID, or a bot, which never has a token.
    expect(credentials.calls).not.toContain("describe:999");
  });

  it("shows a member only their own row", async () => {
    const { deps, contributors } = setup();
    const body = await rows(deps, "member");
    expect(body.scope).toBe("self");
    expect(contributors.asked).toEqual([]);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ login: "bob", you: true, token: "stored", runsOn: "own" });
    expect(body.canChange).toBe(true);
  });

  it("says it couldn't check, not 'shared', when the store doesn't answer", async () => {
    const { deps, credentials } = setup();
    credentials.describeFails = true;
    const own = (await rows(deps, "member")).rows[0];
    // Bob does have a token: a failed check mustn't say his reviews run on the shared provider.
    expect(own).toMatchObject({ login: "bob", token: "unknown", runsOn: "unknown" });
  });

  it("gives an old session's own row no user ID, and an unknown token", async () => {
    const { deps } = setup();
    const own = (await rows(deps, "legacy")).rows[0];
    expect(own).toMatchObject({ login: "dave", you: true, token: "unknown" });
    expect(own).not.toHaveProperty("userId");
  });

  it("says a stored token isn't used while the deployment has personal credentials off", async () => {
    const { deps } = setup({ enabled: false });
    const body = await rows(deps, "member");
    expect(body.enabled).toBe(false);
    expect(body.rows[0]).toMatchObject({ token: "stored", runsOn: "shared" });
    // With the feature off, someone without a recorded ID runs on the shared provider too.
    const list = (await rows(deps, "owner")).rows;
    expect(list.find((row) => row.login === "old-timer")).toMatchObject({ runsOn: "shared" });
  });

  it("never puts a token's value in the page's data", async () => {
    const { deps, credentials } = setup();
    credentials.tokens.set(ALICE, { login: "alice", token: TOKEN, storedAt: NOW });
    const response = await handleDashboardRequest(
      deps,
      request("owner", "GET", "/api/contributors"),
    );
    // The fake's `describe` returns the value too; only what the page needs is passed on.
    expect((await credentials.describe(ALICE)) as unknown).toHaveProperty("value", TOKEN);
    expect(response.body).not.toContain(TOKEN);
    expect(response.body).not.toContain("bob-token");
    expect(response.body).toContain("Warning:");
  });

  it("lists no one, and offers no form, when the deployment has no person credential store", async () => {
    const { deps } = setup({ contributors: false });
    const body = await rows(deps, "owner");
    expect(body).toMatchObject({ available: false, canChange: false, rows: [] });
  });
});

describe("the token form (NIC-1231)", () => {
  const send = (deps: DashboardDeps, who: keyof typeof SESSIONS, body: unknown, path = "") =>
    handleDashboardRequest(
      deps,
      request(who, "POST", `/api/me/claude-token${path}`, {
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );

  it("replaces the person's own token under their session's user ID, and never echoes it", async () => {
    const { deps, credentials, logs } = setup();
    const response = await send(deps, "member", { token: `  ${TOKEN}\n`, confirm: true });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      stored: true,
      outcome: "updated",
      storedAt: NOW.toISOString(),
    });
    // Trimmed, under bob's ID from the session.
    expect(credentials.tokens.get(BOB)?.token).toBe(TOKEN);
    expect(credentials.calls).toContain(`store:${BOB}:bob`);
    expect(response.body).not.toContain(TOKEN);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(logs.at(-1)).toEqual({
      message: "dashboard claude token stored",
      fields: { login: "bob", userId: BOB, outcome: "updated" },
    });
  });

  it("ignores any user ID or login the request names: there is no way to name another person", async () => {
    const { deps, credentials } = setup();
    const response = await send(deps, "member", {
      token: TOKEN,
      confirm: true,
      userId: ALICE,
    });
    expect(response.status).toBe(400);
    expect(credentials.calls.filter((call) => call.startsWith("store"))).toEqual([]);
    const path = await handleDashboardRequest(
      deps,
      request("member", "POST", `/api/me/claude-token/${ALICE}`, {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    );
    expect(path.status).toBe(404);
    expect(credentials.tokens.get(ALICE)).toBeUndefined();
  });

  it("needs the vendor-terms confirmation", async () => {
    const { deps, credentials } = setup();
    for (const body of [{ token: TOKEN }, { token: TOKEN, confirm: false }]) {
      const response = await send(deps, "member", body);
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ error: "confirm-terms" });
    }
    expect(credentials.calls).toEqual([]);
  });

  it("refuses what isn't a Claude token, without quoting it", async () => {
    const { deps, credentials } = setup();
    for (const token of ["sk-ant-api03-notanoauthtoken", "ghp_abcdefghijklmnop"]) {
      const response = await send(deps, "member", { token, confirm: true });
      expect(response.status).toBe(400);
      expect(response.body).not.toContain(token);
    }
    // Not JSON: a parse error would quote the body; the reply doesn't.
    const broken = await send(deps, "member", `{"token": "${TOKEN}", confirm`);
    expect(broken.status).toBe(400);
    expect(broken.body).not.toContain(TOKEN);
    expect(credentials.calls).toEqual([]);
  });

  it("explains a refused token in the page's words, not the terminal's", async () => {
    const { deps, credentials } = setup();
    const reasons: Record<string, string> = {
      "": "Paste the token that claude setup-token printed.",
      "   ": "Paste the token that claude setup-token printed.",
      "sk-ant-oat01-abc def": "Paste just the token, on one line, with no spaces.",
      "sk-ant-api03-notanoauthtoken":
        "That's an Anthropic API key. Paste the token from claude setup-token instead: it starts with sk-ant-oat.",
      ghp_abcdefghijklmnop:
        "That isn't a token from claude setup-token: it starts with sk-ant-oat.",
      // Cut short, or with a "…" from a copy that was: the same rule as the store's check.
      "sk-ant-oat01-abc":
        "This looks like a token from claude setup-token, but it's cut short or has characters a token can't have. Copy it again.",
      "sk-ant-oat01-abcdefghijklmnop…":
        "This looks like a token from claude setup-token, but it's cut short or has characters a token can't have. Copy it again.",
    };
    for (const [token, reason] of Object.entries(reasons)) {
      const response = await send(deps, "member", { token, confirm: true });
      expect(response.status).toBe(400);
      const body = JSON.parse(response.body) as { error: string; reason: string };
      expect(body).toEqual({ error: "not-a-claude-token", reason });
      // Never the CLI's prompt words.
      expect(body.reason).not.toContain("Ctrl+C");
    }
    expect(credentials.calls).toEqual([]);
  });

  it("keeps a failing store's message, and the token, out of the reply and the log", async () => {
    const { deps, credentials, logs } = setup();
    credentials.fail = new Error(`could not store ${TOKEN}`);
    const response = await send(deps, "member", { token: TOKEN, confirm: true });
    expect(response.status).toBe(502);
    expect(response.body).not.toContain(TOKEN);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(JSON.stringify(logs)).not.toContain("could not store");
  });

  it("removes the person's own token", async () => {
    const { deps, credentials } = setup();
    const response = await send(deps, "member", {}, "/remove");
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      status: "removed",
      recoverableDays: 7,
      recoverableUntil: new Date(NOW.getTime() + 7 * DAY).toISOString(),
    });
    expect(credentials.calls).toEqual([`remove:${BOB}`]);
    expect(credentials.tokens.has(BOB)).toBe(false);
  });

  it("asks a session from before user IDs were kept to sign in again", async () => {
    const { deps, credentials } = setup();
    expect((await rows(deps, "legacy")).canChange).toBe(false);
    const response = await send(deps, "legacy", { token: TOKEN, confirm: true });
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({ error: "sign-in-again" });
    expect((await send(deps, "legacy", {}, "/remove")).status).toBe(409);
    expect(credentials.calls.filter((call) => !call.startsWith("describe"))).toEqual([]);
  });

  it("follows the dashboard's write rules: its own origin, and a session", async () => {
    const { deps, credentials } = setup();
    const body = JSON.stringify({ token: TOKEN, confirm: true });
    const crossSite = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body,
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      }),
    );
    expect(crossSite.status).toBe(403);
    const signedOut = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", { body, cookies: {} }),
    );
    expect(signedOut.status).toBe(401);
    // Only a POST changes it.
    const get = await handleDashboardRequest(
      deps,
      request("member", "GET", "/api/me/claude-token"),
    );
    expect(get.status).toBe(404);
    expect(credentials.calls).toEqual([]);
  });

  it("stores an Enterprise Managed User's token through the real Secrets Manager store", async () => {
    const sent: { command: string; input: unknown }[] = [];
    const store = secretsManagerPersonStore({
      async send(command) {
        sent.push({ command: command.constructor.name, input: command.input });
        return {};
      },
    });
    const { deps } = setup({ credentials: store });
    const response = await send(deps, "emu", { token: TOKEN, confirm: true });
    expect(response.status).toBe(200);
    expect(sent[0]).toMatchObject({
      command: "CreateSecretCommand",
      input: {
        Name: "lgtmoose/person/909",
        Tags: expect.arrayContaining([{ Key: "lgtmoose:login", Value: "jdoe_acme" }]),
      },
    });
    // A login the store can't take is a 400 that says so, not a 502 "try again".
    const odd = await send(deps, "oddLogin", { token: TOKEN, confirm: true });
    expect(odd.status).toBe(400);
    expect(JSON.parse(odd.body)).toMatchObject({
      error: "refused",
      reason: expect.stringContaining("login LGTMoose can't store a token under"),
    });
    expect(odd.body).not.toContain(TOKEN);
  });
});

describe("under docker compose (NIC-1231)", () => {
  const send = (deps: DashboardDeps, path: string, body: unknown) =>
    handleDashboardRequest(
      deps,
      request("member", "POST", `/api/me/claude-token${path}`, { body: JSON.stringify(body) }),
    );

  it("refuses to store or remove a token, pointing to the CLI on the host", async () => {
    const { deps, credentials } = setup({ compose: true });
    for (const [path, body] of [
      ["", { token: TOKEN, confirm: true }],
      ["/remove", {}],
    ] as const) {
      const response = await send(deps, path, body);
      expect(response.status).toBe(409);
      expect(JSON.parse(response.body)).toEqual({
        error: "use-the-cli",
        reason: expect.stringContaining(
          "auth claude --mine --secrets-dir deploy/compose/secrets/person",
        ),
      });
      expect(response.body).not.toContain(TOKEN);
    }
    expect(credentials.calls).toEqual([]);
  });

  it("shows token status as not available here, and last use from the database", async () => {
    const { deps, credentials } = setup({ compose: true });
    const body = await rows(deps, "member");
    expect(body).toMatchObject({
      manage: "cli",
      canChange: false,
      cliCommand: "pnpm lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person",
    });
    expect(body.rows[0]).toMatchObject({ login: "bob", token: "unavailable", runsOn: "unknown" });
    expect(body.rows[0]).not.toHaveProperty("storedAt");
    expect(body.rows[0]).toHaveProperty("lastUsedAt");
    expect(credentials.calls).toEqual([]);
  });
});

describe("the compose file (NIC-1231)", () => {
  it("never gives the dashboard people's tokens", async () => {
    const file = fileURLToPath(new URL("../../../deploy/compose/compose.yaml", import.meta.url));
    const compose = parse(await readFile(file, "utf8")) as {
      services: Record<string, { volumes?: string[]; environment?: Record<string, string> }>;
    };
    const dashboard = compose.services.dashboard;
    expect(dashboard).toBeDefined();
    const mounts = dashboard?.volumes ?? [];
    expect(mounts.map((mount) => mount.split(":")[0])).toEqual([
      "./secrets/dashboard",
      "./lgtmoose.config.json",
    ]);
    expect(Object.keys(dashboard?.environment ?? {})).not.toContain("LGTMOOSE_PERSON_SECRETS_DIR");
    // The runner still reads them from secrets/person/.
    expect(compose.services.runner?.environment?.LGTMOOSE_PERSON_SECRETS_DIR).toBe(
      "/run/lgtmoose/secrets/person",
    );
  });
});

describe("describing many tokens (NIC-1231)", () => {
  it("shows rows it couldn't describe in time as 'Couldn't check', and the page still loads", async () => {
    const credentials = fakeCredentials();
    // Bob's describe hangs (a throttled Secrets Manager); the others answer at once.
    const slow: PersonCredentialStore = {
      ...credentials,
      describe: (userId) =>
        userId === BOB ? new Promise(() => undefined) : credentials.describe(userId),
    };
    const { deps, logs } = setup({ credentials: slow, describeBudgetMs: 50 });
    const started = Date.now();
    const list = (await rows(deps, "owner")).rows;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(list.find((row) => row.login === "bob")).toMatchObject({
      token: "unknown",
      runsOn: "unknown",
    });
    expect(list.find((row) => row.login === "alice")).toMatchObject({ token: "none" });
    expect(logs.map((entry) => entry.message)).toContain(
      "dashboard person credentials not described in time",
    );
  });

  it("starts no lookups after the deadline, never more than 8 at once, and drops late failures", async () => {
    // 30 contributors whose lookups each take 30 ms and then fail; the budget is 50 ms.
    const many: Contributor[] = Array.from({ length: 30 }, (_, i) => ({
      userId: 1000 + i,
      login: `dev${i}`,
      lastReviewedAt: NOW,
    }));
    let started = 0;
    const starts: number[] = [];
    let inFlight = 0;
    let most = 0;
    const credentials = fakeCredentials();
    const slow: PersonCredentialStore = {
      ...credentials,
      async describe() {
        started += 1;
        starts.push(Date.now());
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        inFlight -= 1;
        throw new Error("ThrottlingException");
      },
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { deps } = setup({
        credentials: slow,
        describeBudgetMs: 50,
        people: { "acme/api": many },
      });
      const list = (await rows(deps, "owner")).rows;
      expect(list).toHaveLength(31);
      const startedByThen = started;
      // Let every lookup still running finish, and fail.
      await new Promise((resolve) => setTimeout(resolve, 150));
      // None started after the deadline, which is set before the first one starts: so all within
      // the 50 ms budget of the first. And not all of them: the rest were never looked up.
      expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(50);
      expect(startedByThen).toBeLessThan(many.length);
      expect(started).toBe(startedByThen);
      expect(most).toBeLessThanOrEqual(8);
      expect(unhandled).toEqual([]);
      expect(list.filter((row) => row.runsOn === "unknown").length).toBeGreaterThanOrEqual(15);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("doesn't keep a description that was read across a store", async () => {
    let calls = 0;
    let release: (value: undefined) => void = () => undefined;
    let stored = false;
    const inner: PersonCredentialStore = {
      async store() {
        stored = true;
        return { outcome: "created" as const };
      },
      remove: async () => ({ status: "removed" as const }),
      describe(userId) {
        calls += 1;
        // The first lookup is slow, and reads the state before the store: no token.
        if (calls === 1) return new Promise((resolve) => (release = resolve));
        return Promise.resolve(stored ? { storedAt: NOW, login: `user${userId}` } : undefined);
      },
    };
    const cached = cachedDescriptions(inner, { ttlMs: 90_000, now: () => 0 });
    const old = cached.describe(1);
    await cached.store(1, "user1", TOKEN);
    release(undefined);
    expect(await old).toBeUndefined();
    // The old answer wasn't kept: the next lookup asks again, and sees the token.
    expect(await cached.describe(1)).toEqual({ storedAt: NOW, login: "user1" });
    expect(calls).toBe(2);
  });

  it("keeps descriptions a while per user ID, never anything but what the page reads", async () => {
    let clock = 0;
    let calls = 0;
    let failNext = false;
    const inner: PersonCredentialStore = {
      store: async () => ({ outcome: "updated" as const }),
      remove: async () => ({ status: "removed" as const }),
      async describe(userId) {
        calls += 1;
        if (failNext) {
          failNext = false;
          throw new Error("ThrottlingException");
        }
        // With a value too, as a careless store might: the cache mustn't keep it.
        return { storedAt: NOW, login: `user${userId}`, value: TOKEN } as {
          storedAt: Date;
          login: string;
        };
      },
    };
    const cached = cachedDescriptions(inner, { ttlMs: 1000, now: () => clock });
    const first = await cached.describe(1);
    expect(first).toEqual({ storedAt: NOW, login: "user1" });
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    clock = 999;
    await cached.describe(1);
    expect(calls).toBe(1);
    // Another person is their own entry.
    await cached.describe(2);
    expect(calls).toBe(2);
    // Past the time it's kept: asked again.
    clock = 1000;
    await cached.describe(1);
    expect(calls).toBe(3);
    // Storing or removing forgets that person, so the change shows at once.
    await cached.store(1, "user1", TOKEN);
    await cached.describe(1);
    expect(calls).toBe(4);
    await cached.remove(1);
    await cached.describe(1);
    expect(calls).toBe(5);
    // A failure isn't kept.
    clock = 5000;
    failNext = true;
    await expect(cached.describe(3)).rejects.toThrow("ThrottlingException");
    await cached.describe(3);
    expect(calls).toBe(7);
  });
});

describe("token expiry and last use", () => {
  it("warns from day 330 and expires at a year", () => {
    const at = (days: number) => tokenExpiry(new Date(NOW.getTime() - days * DAY), NOW).expiry;
    expect([at(0), at(329), at(330), at(364), at(365)]).toEqual([
      "ok",
      "ok",
      "soon",
      "soon",
      "expired",
    ]);
  });

  it("tells a refusal from a limit and a plain fallback", () => {
    const use = (overrides: Partial<PersonUse>): PersonUse => ({
      lastUsedAt: NOW,
      limitHit: false,
      fellBackTo: undefined,
      reason: undefined,
      coolingDownUntil: undefined,
      coolingDownReason: undefined,
      ...overrides,
    });
    expect(lastUseOutcome(use({}))).toBe("ok");
    expect(lastUseOutcome(use({ reason: "auth", fellBackTo: "bedrock" }))).toBe("refused");
    expect(lastUseOutcome(use({ limitHit: true, fellBackTo: "bedrock" }))).toBe("limit");
    expect(lastUseOutcome(use({ fellBackTo: "bedrock" }))).toBe("fell-back");
  });

  it("redacts anything shaped like a Claude token", () => {
    expect(redactToken(`bad ${TOKEN} here`)).toBe("bad [redacted] here");
    expect(redactToken("plain", "secret")).toBe("plain");
  });
});
