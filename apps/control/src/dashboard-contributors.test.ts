import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import {
  lastUseOutcome,
  REQUEST_BUDGET_MS,
  REQUEST_MARGIN_MS,
  redactToken,
  tokenExpiry,
  type Contributor,
  type ContributorStore,
  type ContributorsDeps,
  type PersonUse,
  runForViewer,
} from "./dashboard-contributors.js";
import { oneAccountStore } from "./testing/one-account-store.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import { SESSION_COOKIE, sha256Hex, type DashboardRequest } from "./dashboard-http.js";
import type {
  DashboardSession,
  DashboardStore,
  RunSummary,
  StoredRunSummary,
} from "./dashboard-store.js";
import {
  OldTokenMayBeLiveError,
  PersonStoreNoTimeError,
  PersonLegacyNotRemovedError,
  PersonTokenStateUnknownError,
  secretsManagerPersonStore,
  type PersonCredential,
  type PersonAccountStore,
  type PersonCredentialStore,
} from "@lgtmoose/person-credentials";
import { LEGACY_PERSONAL_PROVIDER_ID } from "@lgtmoose/config";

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
    // The use is the personal Claude provider's, and the Codex one's on the providers' tests.
    async personUse(userIds, _now, repos, providerId) {
      usage.push({ userIds: [...userIds], repos: repos === undefined ? undefined : [...repos] });
      const use = new Map<number, PersonUse>();
      if (providerId === "claude") return use;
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
        coolingDownSince: new Date(NOW.getTime() - 3600_000),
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
  tokens: Map<number, { login: string; token: string; storedAt: Date; lastStoredAt?: Date }>;
  calls: string[];
  fail: Error | undefined;
  describeFails: boolean;
} {
  const tokens: ReturnType<typeof fakeCredentials>["tokens"] = new Map();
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
    async store(userId: number, login: string, _credential: PersonCredential, token: string) {
      calls.push(`store:${userId}:${login}`);
      if (self.fail !== undefined) throw self.fail;
      const outcome = tokens.has(userId) ? ("updated" as const) : ("created" as const);
      // Secrets Manager dates the new version by the clock, not by the page's `now`.
      tokens.set(userId, { login, token, storedAt: new Date() });
      return { outcome };
    },
    async remove(userId: number, _providerId: string) {
      calls.push(`remove:${userId}`);
      if (self.fail !== undefined) throw self.fail;
      if (!tokens.delete(userId)) return { status: "missing" as const };
      return { status: "removed" as const, deletionDate: new Date(NOW.getTime() + 7 * DAY) };
    },
    async describe(userId: number, _providerId: string) {
      calls.push(`describe:${userId}`);
      if (self.describeFails) throw new Error("ThrottlingException");
      const entry = tokens.get(userId);
      // With the value too, as a careless store might: the page must never pass it on.
      return entry === undefined
        ? undefined
        : {
            storedAt: entry.storedAt,
            lastStoredAt: entry.lastStoredAt ?? entry.storedAt,
            login: entry.login,
            value: entry.token,
          };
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
    /** A store with several accounts per provider, in its place. */
    accounts?: PersonAccountStore;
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
              options.compose === true
                ? undefined
                : (options.accounts ?? oneAccountStore(options.credentials ?? credentials)),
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

type Row = Record<string, unknown> & {
  login: string;
  credentials?: (Record<string, unknown> & { providerId: string })[];
};

/** A row's status for its (only) personal provider: the personal Claude one by default. */
const cred = (row: Row | undefined) => row?.credentials?.[0];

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
      credentials: [
        {
          providerId: "claude-personal",
          token: "stored",
          runsOn: "own",
          storedAt: storedAt.toISOString(),
          expiresAt: new Date(storedAt.getTime() + 365 * DAY).toISOString(),
          // Stored 340 days ago: past the 330-day warning.
          expiry: "soon",
          lastUsedAt: new Date(NOW.getTime() - 3600_000).toISOString(),
          lastUse: { outcome: "limit", fellBackTo: "bedrock", reason: "plan_limit" },
          // No cooldown on an owner's view of someone else: it may come from another org's
          // review.
        },
      ],
    });
    // Bob's own view has his cooldown.
    const own = cred((await rows(deps, "member")).rows[0]);
    expect(own).toMatchObject({
      coolingDownUntil: new Date(NOW.getTime() + 3600_000).toISOString(),
      coolingDownReason: "plan_limit",
    });
  });

  it("lists many people without a ListSecretVersionIds call for a tagged credential (NIC-2619)", async () => {
    const storedAt = new Date(NOW.getTime() - 20 * DAY);
    const versionAt = new Date(NOW.getTime() - 10 * DAY);
    const ids = Array.from({ length: 200 }, (_, i) => 1000 + i);
    // One stored before the tag, and one whose value was replaced without it.
    const untagged = 1007;
    const stale = 1008;
    const sent: string[] = [];
    const idOf = (name: string) => Number(name.split("/")[2]);
    const accounts = secretsManagerPersonStore({
      async send(command) {
        const { SecretId = "" } = command.input as { SecretId?: string };
        const userId = idOf(SecretId);
        if (command.constructor.name === "ListSecretVersionIdsCommand") {
          sent.push(SecretId);
          return { Versions: [{ VersionId: "v2", CreatedDate: versionAt }] } as never;
        }
        // Each person has one account; the viewer too.
        if (/\/\d$/.test(SecretId)) {
          throw Object.assign(new Error("none"), { name: "ResourceNotFoundException" });
        }
        const version = userId === stale ? "v1" : "v2";
        return {
          VersionIdsToStages: { v2: ["AWSCURRENT"], v1: ["AWSPREVIOUS"] },
          Tags: [
            { Key: "lgtmoose:auth", Value: "oauth-token" },
            ...(userId === untagged
              ? []
              : [
                  {
                    Key: "lgtmoose:first-stored",
                    Value: `0123456789ab/${storedAt.toISOString()}/${version}`,
                  },
                ]),
          ],
        } as never;
      },
    });
    const { deps } = setup({
      accounts,
      people: {
        "acme/api": ids.map((userId) => ({ userId, login: `u${userId}`, lastReviewedAt: NOW })),
      },
    });
    const list = (await rows(deps, "owner")).rows;
    expect(list).toHaveLength(ids.length + 1);
    for (const row of list) {
      const known = row.userId !== untagged && row.userId !== stale;
      expect(cred(row)).toMatchObject({
        token: "stored",
        storedAt: (known ? storedAt : versionAt).toISOString(),
      });
    }
    // Those two, and the viewer's own, whose cooldown goes by when it was last stored.
    expect(sent.map(idOf).toSorted((a, b) => a - b)).toEqual([ALICE, untagged, stale]);
  });

  it("shows no wait from before the credential was stored again, though its first date stays (NIC-2576)", async () => {
    const bob = async (lastStoredAt: Date) => {
      const { deps, credentials } = setup();
      credentials.tokens.set(BOB, { ...credentials.tokens.get(BOB)!, lastStoredAt });
      return cred((await rows(deps, "member")).rows[0]);
    };
    const again = await bob(new Date(NOW.getTime() - 3599_000));
    expect(again).toMatchObject({
      storedAt: new Date(NOW.getTime() - 340 * DAY).toISOString(),
      lastUse: { outcome: "limit" },
    });
    expect(again).not.toHaveProperty("coolingDownUntil");
    expect(again).not.toHaveProperty("coolingDownReason");
    expect(await bob(new Date(NOW.getTime() - 3601_000))).toHaveProperty("coolingDownUntil");
  });

  it("shows an owner others' use only in the owner's repositories, and the viewer all of theirs", async () => {
    const { deps, contributors } = setup();
    const list = (await rows(deps, "owner")).rows;
    // Erin's token was last used in other/app, which alice doesn't own: none of it shows.
    const erin = list.find((row) => row.login === "erin");
    expect(cred(erin)).toBeDefined();
    expect(cred(erin)).not.toHaveProperty("lastUsedAt");
    expect(cred(erin)).not.toHaveProperty("lastUse");
    expect(cred(erin)).not.toHaveProperty("coolingDownUntil");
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

  it("keeps rows with a user ID apart from a session that predates user IDs", async () => {
    const { deps } = setup();
    const body = await rows(deps, "ownerLegacy");
    const alices = body.rows.filter((row) => row.login.toLowerCase() === "alice");
    // The session never adopts an ID from a login match (a login can change hands): its own row
    // says sign in again, and the row with alice's ID is shown as anyone else's.
    expect(alices).toHaveLength(2);
    expect(alices[0]).toMatchObject({ you: true, token: "unknown", runsOn: "unknown" });
    expect(alices[0]).not.toHaveProperty("userId");
    expect(cred(alices[0])).not.toHaveProperty("storedAt");
    expect(alices[0]).not.toHaveProperty("lastReviewedAt");
    expect(alices[1]).toMatchObject({ you: false, userId: ALICE });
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
    // The viewer's own row, then Erin's under "alice": hers, not folded into the viewer's.
    expect(body.rows).toHaveLength(2);
    const [own, hers] = body.rows;
    expect(own).toMatchObject({ you: true, token: "unknown", runsOn: "unknown" });
    expect(own).not.toHaveProperty("userId");
    expect(cred(own)).not.toHaveProperty("storedAt");
    expect(own).not.toHaveProperty("lastReviewedAt");
    expect(cred(own)).not.toHaveProperty("lastUsedAt");
    expect(cred(own)).not.toHaveProperty("coolingDownUntil");
    // As anyone else's row on an owner's view: her use only within acme's repositories (her
    // last use was in other/app, so none shows), and no cooldown.
    expect(hers).toMatchObject({ you: false, userId: ERIN, login: "alice", token: "stored" });
    expect(cred(hers)).toMatchObject({ token: "stored" });
    expect(cred(hers)).not.toHaveProperty("lastUsedAt");
    expect(cred(hers)).not.toHaveProperty("coolingDownUntil");
    expect(contributors.usage).toEqual([{ userIds: [ERIN], repos: ["acme/api"] }]);
    expect(credentials.calls).toContain(`describe:${ERIN}`);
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
    // The recovery window, for the Remove confirmation.
    expect(body.recoveryDays).toBe(7);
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
    expect(
      (await credentials.describe(ALICE, LEGACY_PERSONAL_PROVIDER_ID)) as unknown,
    ).toHaveProperty("value", TOKEN);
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
      storedAt: credentials.tokens.get(BOB)?.storedAt.toISOString(),
    });
    // Trimmed, under bob's ID from the session.
    expect(credentials.tokens.get(BOB)?.token).toBe(TOKEN);
    expect(credentials.calls).toContain(`store:${BOB}:bob`);
    expect(response.body).not.toContain(TOKEN);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(logs.at(-1)).toEqual({
      message: "dashboard claude token stored",
      fields: {
        login: "bob",
        userId: BOB,
        providerId: "claude-personal",
        auth: "oauth-token",
        outcome: "updated",
      },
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

  it("hands the store and remove the Lambda's deadline, less a margin", async () => {
    const credentials = fakeCredentials();
    const seen: unknown[] = [];
    const watching: PersonCredentialStore = {
      ...credentials,
      store: (userId, login, credential, token, options) => {
        seen.push(options);
        return credentials.store(userId, login, credential, token);
      },
      remove: (userId, providerId, options) => {
        seen.push(options);
        return credentials.remove(userId, providerId);
      },
    };
    const { deps } = setup({ credentials: watching });
    const deadline = Date.now() + 15_000;
    for (const path of ["", "/remove"]) {
      await handleDashboardRequest(
        deps,
        request("member", "POST", `/api/me/claude-token${path}`, {
          body: JSON.stringify({ token: TOKEN, confirm: true }),
          deadline,
        }),
      );
    }
    expect(seen).toEqual([
      { deadline: deadline - REQUEST_MARGIN_MS },
      { deadline: deadline - REQUEST_MARGIN_MS },
    ]);
  });

  it("asks to try again when there isn't time to change the token safely", async () => {
    const credentials = fakeCredentials();
    credentials.fail = new PersonStoreNoTimeError();
    const { deps } = setup();
    deps.contributors = {
      ...(deps.contributors as ContributorsDeps),
      credentials: oneAccountStore(credentials),
    };
    for (const [path, body] of [
      ["", { token: TOKEN, confirm: true }],
      ["/remove", {}],
    ] as const) {
      const reply = await handleDashboardRequest(
        deps,
        request("member", "POST", `/api/me/claude-token${path}`, { body: JSON.stringify(body) }),
      );
      expect(reply.status).toBe(503);
      expect(JSON.parse(reply.body)).toMatchObject({ error: "try-again" });
    }
  });

  it("tells the person to remove again when their old Claude token wasn't removed", async () => {
    const credentials = fakeCredentials();
    credentials.fail = new PersonLegacyNotRemovedError("lgtmoose/person/202", new Error("boom"));
    const { deps, logs } = setup({ credentials });
    const reply = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token/remove"),
    );
    expect(reply.status).toBe(502);
    const body = JSON.parse(reply.body) as { error: string; reason: string };
    expect(body.error).toBe("old-token-not-removed");
    expect(body.reason).toContain("Remove your token again");
    expect(logs.map((entry) => entry.message)).toContain(
      "dashboard claude token: old secret not removed",
    );
  });

  it("asks the person to check when what's stored can't be told, and logs it", async () => {
    const credentials = fakeCredentials();
    credentials.fail = new PersonTokenStateUnknownError("lgtmoose/person/202", new Error("boom"));
    const { deps, logs } = setup({ credentials });
    const reply = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    );
    expect(reply.status).toBe(503);
    const body = JSON.parse(reply.body) as { error: string; reason: string };
    expect(body.error).toBe("token-state-unknown");
    expect(body.reason).toContain("remove it if in doubt");
    expect(logs.map((entry) => entry.message)).toContain(
      "dashboard claude token: state unknown after a failed store",
    );
  });

  it("tells the person when their old token may be in use again, and logs it findably", async () => {
    const credentials = fakeCredentials();
    credentials.fail = new OldTokenMayBeLiveError("lgtmoose/person/202", new Error("boom"));
    const { deps, logs } = setup({ credentials });
    const reply = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    );
    expect(reply.status).toBe(500);
    const body = JSON.parse(reply.body) as { error: string; reason: string };
    expect(body.error).toBe("old-token-may-be-live");
    expect(body.reason).toContain("old token may be in use");
    expect(body.reason).toContain("Remove your token");
    expect(logs.map((entry) => entry.message)).toContain(
      "dashboard claude token: OLD TOKEN MAY BE LIVE",
    );
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it("says the token is stored when only re-tagging it failed, and logs a warning", async () => {
    const credentials = fakeCredentials();
    const untagged: PersonCredentialStore = {
      ...credentials,
      store: async (userId, login, credential, token) => ({
        ...(await credentials.store(userId, login, credential, token)),
        tagged: false as const,
      }),
    };
    const { deps, logs } = setup({ credentials: untagged });
    const reply = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    );
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ stored: true });
    expect(logs.map((entry) => entry.message)).toContain(
      "dashboard claude token stored, but its tags weren't updated",
    );
  });

  it("says when the same token, stored again, was first stored", async () => {
    const first = new Date("2026-03-01T10:00:00Z");
    const again: PersonCredentialStore = {
      store: async () => ({ outcome: "updated", firstStoredAt: first }),
      remove: async () => ({ status: "removed" }),
      describe: async () => ({ storedAt: first, login: "bob" }),
    };
    const { deps } = setup({ credentials: again });
    const reply = JSON.parse((await send(deps, "member", { token: TOKEN, confirm: true })).body);
    expect(reply).toMatchObject({ storedAt: first.toISOString(), firstStoredKept: true });
    // A new token: its own date, nothing kept.
    const { deps: fresh } = setup();
    const freshReply = JSON.parse(
      (await send(fresh, "member", { token: TOKEN, confirm: true })).body,
    );
    expect(freshReply).not.toHaveProperty("firstStoredKept");
  });

  it("says when a token was stored but its tags weren't updated", async () => {
    const untagged: PersonCredentialStore = {
      store: async () => ({ outcome: "updated", tagged: false }),
      remove: async () => ({ status: "removed" }),
      describe: async () => undefined,
    };
    const { deps, logs } = setup({ credentials: untagged });
    const response = await send(deps, "member", { token: TOKEN, confirm: true });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      stored: true,
      outcome: "updated",
      tagged: false,
    });
    expect(logs).toContainEqual({
      message: "dashboard claude token stored, but its tags weren't updated",
      fields: { userId: BOB },
    });
    // Only the first-stored date unread: said as that.
    const dateOnly: PersonCredentialStore = {
      ...untagged,
      store: async () => ({ outcome: "updated", dateTagged: false }),
    };
    const { deps: dated, logs: datedLogs } = setup({ credentials: dateOnly });
    const reply = JSON.parse((await send(dated, "member", { token: TOKEN, confirm: true })).body);
    expect(reply).toMatchObject({ stored: true, dateTagged: false });
    expect(reply).not.toHaveProperty("tagged");
    expect(datedLogs.map((entry) => entry.message)).toContain(
      "dashboard claude token stored, but its first-stored date wasn't read",
    );
    // Tagged as usual: nothing said.
    const { deps: usual } = setup();
    const ok = await send(usual, "member", { token: TOKEN, confirm: true });
    expect(JSON.parse(ok.body)).not.toHaveProperty("tagged");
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

  it("says a remove whose tombstone landed removed the token, though its delete failed", async () => {
    // The tombstone landed, the delete didn't; DescribeSecret still shows the token for a while.
    const unscheduled: PersonCredentialStore = {
      store: async () => ({ outcome: "updated" }),
      remove: async () => ({ status: "removed", scheduled: false }),
      describe: async () => ({ storedAt: new Date(), login: "bob" }),
    };
    const { deps, logs } = setup({ credentials: unscheduled });
    const response = await send(deps, "member", {}, "/remove");
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ status: "removed", scheduled: false });
    expect(logs.at(-1)).toMatchObject({
      message: "dashboard claude token removed",
      fields: { userId: BOB, status: "removed", scheduled: false },
    });
    // Counted as the remove it was: the page shows no token, not the lagging one.
    expect((await rows(deps, "member")).rows[0]).toMatchObject({ token: "none" });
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
        Name: `lgtmoose/person/909/${LEGACY_PERSONAL_PROVIDER_ID}`,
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

describe("a slow store (NIC-1231)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers inside the Lambda's timeout, leaving out when it was stored if time is short", async () => {
    const credentials = fakeCredentials();
    // The store takes 15 s (a restore, then retries); the lookup after it never answers.
    const slow: PersonCredentialStore = {
      ...credentials,
      async store(userId, login, credential, token) {
        await new Promise((resolve) => setTimeout(resolve, 15_000));
        return credentials.store(userId, login, credential, token);
      },
      describe: () => new Promise(() => undefined),
    };
    const { deps } = setup({ credentials: slow });
    const started = Date.now();
    let answeredAt = 0;
    const response = handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    ).then((reply) => {
      answeredAt = Date.now();
      return reply;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const reply = await response;
    expect(reply.status).toBe(200);
    // Stored; when isn't known yet, and the page's re-render shows it.
    expect(JSON.parse(reply.body)).toEqual({ stored: true, outcome: "updated" });
    // Inside the request's budget, before the Lambda's 20 s.
    expect(answeredAt - started).toBeLessThanOrEqual(REQUEST_BUDGET_MS - REQUEST_MARGIN_MS);
  });

  it("skips the lookup altogether when almost no time is left", async () => {
    const credentials = fakeCredentials();
    let looked = 0;
    const slow: PersonCredentialStore = {
      ...credentials,
      async store(userId, login, credential, token) {
        await new Promise((resolve) => setTimeout(resolve, REQUEST_BUDGET_MS - REQUEST_MARGIN_MS));
        return credentials.store(userId, login, credential, token);
      },
      async describe(userId, providerId) {
        looked += 1;
        return credentials.describe(userId, providerId);
      },
    };
    const { deps } = setup({ credentials: slow });
    const response = handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await response).status).toBe(200);
    expect(looked).toBe(0);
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
    expect(cred(body.rows[0])).not.toHaveProperty("storedAt");
    expect(cred(body.rows[0])).toHaveProperty("lastUsedAt");
    expect(credentials.calls).toEqual([]);
  });

  it("can't see a bot's token status here either", async () => {
    const { deps } = setup({ compose: true });
    const bot = (await rows(deps, "owner")).rows.find((row) => row.login === "dependabot[bot]");
    expect(bot).toMatchObject({ bot: true, token: "unavailable" });
  });
});

describe("an expired token (NIC-1231)", () => {
  it("says reviews run on the shared provider, not on the expired token", async () => {
    const { deps, credentials } = setup();
    credentials.tokens.set(BOB, {
      login: "bob",
      token: "bob-token",
      storedAt: new Date(NOW.getTime() - 400 * DAY),
    });
    const own = (await rows(deps, "member")).rows[0];
    expect(own).toMatchObject({ token: "stored", runsOn: "expired" });
    expect(cred(own)).toMatchObject({ token: "stored", expiry: "expired", runsOn: "expired" });
  });

  it("doesn't say a token just replaced has expired while its old date still shows", async () => {
    // Secrets Manager hasn't caught up with the replace: it still dates the old version.
    const old = new Date(NOW.getTime() - 400 * DAY);
    const lagging: PersonCredentialStore = {
      store: async () => ({ outcome: "updated" }),
      remove: async () => ({ status: "removed" }),
      describe: async () => ({ storedAt: old, login: "bob" }),
    };
    const { deps } = setup({ credentials: lagging });
    const response = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/claude-token", {
        body: JSON.stringify({ token: TOKEN, confirm: true }),
      }),
    );
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).not.toHaveProperty("storedAt");
    const own = (await rows(deps, "member")).rows[0];
    expect(own).toMatchObject({ token: "stored", runsOn: "own" });
    expect(own).not.toHaveProperty("storedAt");
    expect(own?.expiry).not.toBe("expired");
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

describe("the listing against the request's deadline (NIC-1231)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips token lookups when slow database reads left too little time, and says so", async () => {
    const { deps, contributors, credentials } = setup();
    // The database takes 2 s; the request must answer within 2.5 s, less its 1 s margin.
    const slowStore: ContributorStore = {
      ...contributors,
      async contributors(repos, limit) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return contributors.contributors(repos, limit);
      },
    };
    deps.contributors = { ...(deps.contributors as ContributorsDeps), store: slowStore };
    const reply = handleDashboardRequest(
      deps,
      request("owner", "GET", "/api/contributors", { deadline: Date.now() + 2500 }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const body = JSON.parse((await reply).body) as { rows: Row[] };
    // No lookup was made: every person with an ID says "Couldn't check".
    expect(credentials.calls.filter((call) => call.startsWith("describe"))).toEqual([]);
    expect(body.rows.find((row) => row.login === "bob")).toMatchObject({
      token: "unknown",
      runsOn: "unknown",
    });
  });
});

describe("describing many tokens (NIC-1231)", () => {
  it("shows rows it couldn't describe in time as 'Couldn't check', and the page still loads", async () => {
    const credentials = fakeCredentials();
    // Bob's describe hangs (a throttled Secrets Manager); the others answer at once.
    const slow: PersonCredentialStore = {
      ...credentials,
      describe: (userId, providerId) =>
        userId === BOB ? new Promise(() => undefined) : credentials.describe(userId, providerId),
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

describe("personal providers on the Contributors page (NIC-1230)", () => {
  const PROVIDERS = [
    { providerId: "claude", harness: "claude-code", authMethods: ["oauth-token", "api-key"] },
    { providerId: "codex", harness: "codex", authMethods: ["chatgpt-login", "api-key"] },
  ] as const;
  const KEY = "sk-proj-SECRET-abcdefghijklmnop";

  /** A store keyed per person per provider, recording each call with its provider. */
  function perProvider() {
    const stored = new Map<string, { auth: string; storedAt: Date }>();
    stored.set(`${BOB}/codex`, { auth: "api-key", storedAt: new Date(NOW.getTime() - 400 * DAY) });
    const calls: string[] = [];
    const store: PersonCredentialStore = {
      async store(userId, login, credential, value) {
        calls.push(`store:${userId}:${login}:${credential.providerId}:${credential.auth}`);
        expect(value).not.toMatch(/\s/);
        stored.set(`${userId}/${credential.providerId}`, {
          auth: credential.auth,
          storedAt: NOW,
        });
        return { outcome: "created" };
      },
      async remove(userId, providerId) {
        calls.push(`remove:${userId}:${providerId}`);
        return stored.delete(`${userId}/${providerId}`)
          ? { status: "removed" }
          : { status: "missing" };
      },
      async describe(userId, providerId) {
        calls.push(`describe:${userId}:${providerId}`);
        const entry = stored.get(`${userId}/${providerId}`);
        return entry === undefined
          ? undefined
          : { storedAt: entry.storedAt, login: "bob", auth: entry.auth as never };
      },
    };
    return { store, calls };
  }

  function withProviders() {
    const { store, calls } = perProvider();
    const { deps, contributors, logs } = setup({ credentials: store });
    deps.contributors = { ...deps.contributors!, providers: PROVIDERS };
    return { deps, contributors, calls, logs };
  }

  it("shows a status per provider, with an expiry only for a Claude token, and asks each provider's use", async () => {
    const { deps, contributors } = withProviders();
    const body = await rows(deps, "member");
    const own = body.rows[0];
    expect(own).toMatchObject({ token: "stored", runsOn: "own" });
    expect(own?.credentials).toEqual([
      { providerId: "claude", token: "none", runsOn: "shared" },
      {
        providerId: "codex",
        token: "stored",
        runsOn: "own",
        auth: "api-key",
        // Who pays for it (NIC-1499): an OpenAI API key is billed to its account.
        payer: { key: "vendor", label: "billed by the vendor" },
        // An API key doesn't expire: no expiry, however old.
        storedAt: new Date(NOW.getTime() - 400 * DAY).toISOString(),
        // Its own use and cooldown.
        lastUsedAt: new Date(NOW.getTime() - 3600_000).toISOString(),
        lastUse: { outcome: "limit", fellBackTo: "bedrock", reason: "plan_limit" },
        coolingDownUntil: new Date(NOW.getTime() + 3600_000).toISOString(),
        coolingDownReason: "plan_limit",
      },
    ]);
    expect(contributors.usage).toEqual(
      expect.arrayContaining([{ userIds: [BOB], repos: undefined }]),
    );
  });

  it("says a plan credential counts against the person's plan (NIC-1499)", async () => {
    const { store } = perProvider();
    const describe = store.describe.bind(store);
    store.describe = async (userId: number, providerId: string) =>
      providerId === "claude"
        ? { storedAt: NOW, login: "bob", auth: "oauth-token" as const }
        : describe(userId, providerId);
    const { deps } = setup({ credentials: store });
    deps.contributors = { ...deps.contributors!, providers: PROVIDERS };
    const own = (await rows(deps, "member")).rows[0];
    expect(
      own?.credentials?.map((credential) => [credential.providerId, credential.payer]),
    ).toEqual([
      ["claude", { key: "plan", label: "person's plan" }],
      ["codex", { key: "vendor", label: "billed by the vendor" }],
    ]);
  });

  it("offers a form per auth method the dashboard takes, and the CLI for a ChatGPT sign-in", async () => {
    const { deps } = withProviders();
    const body = (await rows(deps, "member")) as unknown as {
      providers: { providerId: string; forms: { auth: string; warning: string }[]; cli: unknown }[];
    };
    const [claude, codex] = body.providers;
    expect(claude?.forms.map((form) => form.auth)).toEqual(["oauth-token", "api-key"]);
    expect(claude?.forms[0]?.warning).toContain("your own Claude plan");
    expect(claude?.forms[1]?.warning).toContain("your own Anthropic API key");
    expect(codex?.forms.map((form) => form.auth)).toEqual(["api-key"]);
    expect(codex?.cli).toEqual([
      { auth: "chatgpt-login", command: "pnpm lgtmoose auth codex --mine --id codex" },
    ]);
  });

  it("stores and removes only the session's own credential, for the provider in the path", async () => {
    const { deps, calls, logs } = withProviders();
    const codex = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/credentials/codex", {
        body: JSON.stringify({ token: KEY, confirm: true, auth: "api-key" }),
      }),
    );
    expect(codex.status).toBe(200);
    expect(codex.body).not.toContain(KEY);
    expect(JSON.stringify(logs)).not.toContain(KEY);
    expect(calls).toContain(`store:${BOB}:bob:codex:api-key`);
    const removed = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/credentials/codex/remove", { body: "{}" }),
    );
    expect(removed.status).toBe(200);
    expect(calls).toContain(`remove:${BOB}:codex`);
  });

  it("lists the viewer's credentials for providers the config no longer has, and removes them", async () => {
    const { store, calls } = perProvider();
    await store.store(
      BOB,
      "bob",
      { providerId: "old-grok", harness: "grok-build", auth: "api-key" },
      "xai-SECRET-abcdefghijklmnop",
    );
    const { deps, contributors } = setup({ credentials: store });
    // Bob's credentials were used on these; "gone" no longer holds one.
    const asked: number[] = [];
    deps.contributors = {
      ...deps.contributors!,
      providers: PROVIDERS,
      store: {
        ...contributors,
        personProviders: async (userId) => {
          asked.push(userId);
          return ["codex", "gone", "old-grok"];
        },
      },
    };
    const body = await rows(deps, "member");
    // Only the viewer's own, and only the ones the config doesn't name.
    expect(asked).toEqual([BOB]);
    expect(body.orphaned).toEqual([
      {
        providerId: "old-grok",
        account: 1,
        auth: "api-key",
        storedAt: NOW.toISOString(),
        removeCommand: "pnpm lgtmoose auth remove --mine --id old-grok",
      },
    ]);
    const post = (path: string) =>
      handleDashboardRequest(deps, request("member", "POST", path, { body: "{}" }));
    // Nothing stored under it, or not a provider id at all: unknown.
    expect((await post("/api/me/credentials/gone/remove")).status).toBe(404);
    expect((await post("/api/me/credentials/9bad/remove")).status).toBe(404);
    // Never stored for a provider the config doesn't have.
    const stored = await handleDashboardRequest(
      deps,
      request("member", "POST", "/api/me/credentials/old-grok", {
        body: JSON.stringify({ token: "xai-x", confirm: true, auth: "api-key" }),
      }),
    );
    expect(stored.status).toBe(404);
    const removed = await post("/api/me/credentials/old-grok/remove");
    expect(removed.status).toBe(200);
    expect(calls).toContain(`remove:${BOB}:old-grok`);
    expect((await rows(deps, "member")).orphaned).toEqual([]);
  });

  it("still loads the page when the orphaned credentials can't be listed", async () => {
    const { store } = perProvider();
    const { deps, contributors, logs } = setup({ credentials: store });
    deps.contributors = {
      ...deps.contributors!,
      providers: PROVIDERS,
      store: {
        ...contributors,
        personProviders: async () => {
          throw Object.assign(new Error("gone"), { name: "ConnectionError" });
        },
      },
    };
    expect((await rows(deps, "member")).orphaned).toEqual([]);
    expect(logs).toContainEqual({
      message: "dashboard orphaned credentials not listed",
      fields: { userId: BOB, error: "ConnectionError" },
    });
  });

  it("refuses a ChatGPT sign-in, a method the provider doesn't take, an unknown provider and a wrong key", async () => {
    const { deps, calls } = withProviders();
    const post = (path: string, body: Record<string, unknown>) =>
      handleDashboardRequest(
        deps,
        request("member", "POST", path, { body: JSON.stringify({ confirm: true, ...body }) }),
      );
    const signIn = await post("/api/me/credentials/codex", { token: "{}", auth: "chatgpt-login" });
    expect(signIn.status).toBe(400);
    expect(JSON.parse(signIn.body)).toMatchObject({ error: "use-the-cli" });
    const notAllowed = await post("/api/me/credentials/codex", {
      token: KEY,
      auth: "access-token",
    });
    expect(JSON.parse(notAllowed.body)).toEqual({ error: "bad-auth" });
    const unknown = await post("/api/me/credentials/grok", { token: KEY, auth: "api-key" });
    expect(unknown.status).toBe(404);
    const wrong = await post("/api/me/credentials/codex", {
      token: "sk-ant-api03-SECRET-abcdef",
      auth: "api-key",
    });
    expect(wrong.status).toBe(400);
    expect(JSON.parse(wrong.body)).toMatchObject({ error: "not-a-credential" });
    expect(wrong.body).not.toContain("SECRET");
    expect(calls.filter((call) => call.startsWith("store"))).toEqual([]);
  });
});

describe("a run's personal providers by viewer (NIC-1335)", () => {
  const run: StoredRunSummary = {
    id: "r1",
    repo: "acme/app",
    number: 12,
    headSha: "a".repeat(40),
    kind: "first",
    status: "succeeded",
    turnedAway: undefined,
    costUsd: 0.5,
    filesDone: 1,
    filesTotal: 1,
    providers: ["bedrock"],
    personalProviders: ["claude-personal"],
    legacyAuthorRow: false,
    authorIds: [7],
    startedAt: undefined,
    finishedAt: undefined,
    createdAt: "2026-11-15T10:00:00.000Z",
    decision: undefined,
    blocking: undefined,
    shouldFix: undefined,
    nits: undefined,
    shadow: undefined,
  };
  const viewer = (userId: number | undefined, ownerOrgs: string[]) => ({
    userId,
    repos: ["acme/app", "other/x"],
    ownerOrgs,
  });
  // What's sent: never whose credential it was, and a legacy row as the author's credential.
  const sent = ({ authorIds: _ids, legacyAuthorRow, ...rest }: StoredRunSummary): RunSummary => ({
    ...rest,
    authorCredential: legacyAuthorRow,
  });
  const shown = sent(run);
  const hidden = { ...shown, personalProviders: [], authorCredential: true };

  it("names them to an owner of the repository's org, and never sends whose they were", () => {
    const reply = runForViewer(run, viewer(1, ["acme"]));
    expect(reply).toEqual(shown);
    expect(reply).not.toHaveProperty("authorIds");
    expect(reply).not.toHaveProperty("legacyAuthorRow");
  });

  it("names them to the author, by user ID", () => {
    expect(runForViewer(run, viewer(7, []))).toEqual(shown);
  });

  it("hides them from one author of a run that several people's credentials ran", () => {
    // Bob (7) would otherwise learn which providers user 9 stored.
    const shared = { ...run, authorIds: [7, 9] };
    expect(runForViewer(shared, viewer(7, []))).toEqual(hidden);
    expect(runForViewer(shared, viewer(9, []))).toEqual(hidden);
    // An owner still sees them.
    expect(runForViewer(shared, viewer(1, ["acme"]))).toEqual(shown);
  });

  it("names them to an owner only for a repository they could see at sign-in", () => {
    expect(runForViewer(run, { userId: 1, repos: ["acme/other"], ownerOrgs: ["acme"] })).toEqual(
      hidden,
    );
  });

  it("keeps a legacy row's author's credential beside the personal providers it names", () => {
    // One batch on a token recorded before personal providers, one on `claude-personal`.
    const both = { ...run, legacyAuthorRow: true };
    // Whom it's hidden from: the author's credential, no id.
    expect(runForViewer(both, viewer(1, []))).toEqual({
      ...sent(both),
      personalProviders: [],
      authorCredential: true,
    });
    expect(JSON.stringify(runForViewer(both, undefined))).not.toContain("claude-personal");
    // An owner: the id, and still the author's credential for the legacy row.
    expect(runForViewer(both, viewer(1, ["acme"]))).toEqual({
      ...sent(both),
      personalProviders: ["claude-personal"],
      authorCredential: true,
    });
  });

  it("only says the author's credential ran it to anyone else", () => {
    // A member, an owner of another org, a session without a user ID, and a token.
    expect(runForViewer(run, viewer(1, []))).toEqual(hidden);
    expect(runForViewer(run, viewer(1, ["other"]))).toEqual(hidden);
    expect(runForViewer(run, viewer(undefined, []))).toEqual(hidden);
    expect(runForViewer(run, undefined)).toEqual(hidden);
  });

  it("sends a run without personal providers as it is, a legacy row as the author's credential", () => {
    const legacy = { ...run, personalProviders: [], legacyAuthorRow: true };
    expect(runForViewer(legacy, undefined)).toEqual({ ...sent(legacy), authorCredential: true });
    const none = { ...run, personalProviders: [], authorIds: [] };
    expect(runForViewer(none, undefined)).toEqual({ ...sent(none), authorCredential: false });
  });

  it("refuses changeOwnToken with 403 cloud-disallowed when Cloud mode is active (NIC-1551)", async () => {
    const { changeOwnToken } = await import("./dashboard-contributors.js");
    const response = await changeOwnToken(
      {
        contributors: {
          store: {
            contributors: async () => [],
            personUse: async () => new Map(),
          },
          credentials: undefined,
          enabled: false,
          cloud: true,
        },
        log: () => undefined,
        now: () => new Date(),
      },
      {
        login: "alice",
        userId: 42,
        orgs: ["acme"],
        repos: ["acme/api"],
        writeRepos: ["acme/api"],
        ownerOrgs: ["acme"],
        expiresAt: new Date(Date.now() + 60_000),
      },
      "store",
      JSON.stringify({ token: "sk-ant-oat01-secret", confirm: true }),
    );
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toMatchObject({ error: "cloud-disallowed" });
  });
});
