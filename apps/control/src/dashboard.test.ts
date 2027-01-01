import { MAX_RETURN_LENGTH } from "@lgtmoose/config/browser";
import { budgetsSchema } from "@lgtmoose/config";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { describe, expect, it } from "vitest";
import { CALLBACK_PATH, handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { TOKEN_HEADER } from "./dashboard-findings.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import {
  SESSION_COOKIE,
  SIGN_IN_COOKIE,
  fromHttpApiEvent,
  parseCookies,
  pkceChallenge,
  sha256Hex,
  sign,
  verify,
  type DashboardRequest,
} from "./dashboard-http.js";
import type { DashboardSession, DashboardStore } from "./dashboard-store.js";

const ORIGIN = "https://d123.cloudfront.net";
const KEY = Buffer.from("k".repeat(64));
const NOW = new Date("2026-11-15T10:00:00Z");
/** What `openFindings` was last asked for: its limit and pull request. */
const findingsCalls: { limit: number; number: number | undefined }[] = [];
/** What `pullRequestStates` was last asked for, and for whom. */
const statesCalls: { pulls: { repo: string; number: number }[]; userId: number | undefined }[] = [];
const runsCalls: { limit: number; number: number | undefined }[] = [];

function memoryStore(): DashboardStore & { sessions: Map<string, DashboardSession> } {
  const sessions = new Map<string, DashboardSession>();
  return {
    sessions,
    async createSession(hash, session) {
      sessions.set(hash, session);
    },
    async session(hash, now) {
      const session = sessions.get(hash);
      return session !== undefined && session.expiresAt > now ? session : undefined;
    },
    async deleteSession(hash) {
      sessions.delete(hash);
    },
    async deleteExpired(now) {
      let n = 0;
      for (const [hash, session] of sessions) {
        if (session.expiresAt <= now) {
          sessions.delete(hash);
          n += 1;
        }
      }
      return n;
    },
    async repoSummaries(repos) {
      return repos.map((repo) => ({ repo, openFindings: 1, blocking: 0, lastRunAt: undefined }));
    },
    async openFindings(repos, limit, number) {
      findingsCalls.push({ limit, number });
      return repos.map((repo) => ({
        id: `f-${repo}`,
        repo,
        number: 1,
        severity: "blocking" as const,
        ruleCategory: "authz",
        title: "t",
        body: "b",
        path: "a.ts",
        line: 1,
        source: "self" as const,
        sourceLogin: undefined,
        status: "open" as const,
        fixClaimedAt: undefined,
        fixClaimedBy: undefined,
        createdAt: NOW.toISOString(),
        recheckable: true,
      }));
    },
    async answerTarget() {
      return undefined;
    },
    async claimFix() {
      return false;
    },
    async declineFinding() {
      return false;
    },
    async latestDecision(repo, number) {
      if (repo !== "acme/web") return "none";
      // PR 2's newest run recorded a decision this version can't read.
      if (number === 2) return "unknown";
      return number === 1
        ? {
            runId: "5eba8380-0000-4000-8000-000000000000",
            headSha: "b".repeat(40),
            decision: "request_changes" as const,
            blocking: 1,
            shouldFix: 2,
            nits: 0,
            shadow: true,
          }
        : "none";
    },
    async recentRuns(repos, limit, number) {
      runsCalls.push({ limit, number });
      return repos.map((repo) => ({
        id: `r-${repo}`,
        repo,
        number: 1,
        headSha: "a".repeat(40),
        kind: "first",
        status: "succeeded",
        turnedAway: undefined,
        costUsd: 0.5,
        filesDone: 1,
        filesTotal: 1,
        providers: ["claude"],
        // Bob's (user 7) own credential reviewed it on his personal provider (NIC-1335).
        personalProviders: ["claude-personal"],
        legacyAuthorRow: false,
        authorIds: [7],
        startedAt: undefined,
        finishedAt: undefined,
        createdAt: NOW.toISOString(),
        decision: "comment" as const,
        blocking: 0,
        shouldFix: 1,
        nits: 2,
        shadow: true,
      }));
    },
    async pullRequestStates(pulls, userId) {
      statesCalls.push({ pulls: pulls.map(({ repo, number }) => ({ repo, number })), userId });
      return pulls.map(({ repo, number }) => ({ repo, number, closed: true as const }));
    },
    async providerUse(repos) {
      return repos.length === 0
        ? []
        : [
            {
              providerId: "claude",
              batches: repos.length,
              inputTokens: 10,
              outputTokens: 5,
              costUsd: 0.25,
              limitHits: 1,
              fallbacks: 1,
            },
          ];
    },
    async cooldowns() {
      return [{ providerId: "claude", until: NOW.toISOString(), reason: "plan_limit" }];
    },
    async spendThisMonth(repos) {
      return {
        monthUsd: 42.5,
        repos: repos.includes("acme/web") ? [{ repo: "acme/web", usd: 12.25 }] : [],
      };
    },
  };
}

/** Each organization's account ID on GitHub, as the tenants below have it stored. */
const ACCOUNTS: Record<string, number> = { acme: 5001, beta: 5002, gamma: 5003 };

function fakeGitHub(overrides: Partial<DashboardGitHub> = {}): DashboardGitHub & {
  exchanges: Parameters<DashboardGitHub["exchangeCode"]>[0][];
} {
  const exchanges: Parameters<DashboardGitHub["exchangeCode"]>[0][] = [];
  const github: ReturnType<typeof fakeGitHub> = {
    exchanges,
    async exchangeCode(input) {
      exchanges.push(input);
      return { token: "gho_user", expiresInSeconds: 28_800 };
    },
    async login() {
      return "Alice";
    },
    async identity() {
      return { login: "Alice", id: 4242 };
    },
    async orgRole(_token, org) {
      return org === "acme" ? "member" : "none";
    },
    async visibleRepos() {
      return { repos: ["acme/api", "acme/web"], writeRepos: ["acme/api"] };
    },
    async repoAccess() {
      return "none" as const;
    },
    async membership() {
      return "none" as const;
    },
    async accountRole(token: string, org: string) {
      const role = await github.orgRole(token, org);
      const accountId = ACCOUNTS[org];
      return role === "none" || accountId === undefined ? { role } : { role, accountId };
    },
    async tokenAccount(token: string) {
      return { login: await github.login(token), accountId: 4242 };
    },
    ...overrides,
  };
  return github;
}

function setup(overrides: Partial<DashboardDeps> = {}, report?: unknown) {
  const store = memoryStore();
  const github = fakeGitHub();
  const learnings = memoryLearningStore();
  const logs: string[] = [];
  const deps: DashboardDeps = {
    store,
    learnings,
    feedbackReport: async () => report,
    github,
    oauthClient: async () => ({ clientId: "Iv1.client", clientSecret: "secret" }),
    signingKey: async () => KEY,
    origin: async () => ORIGIN,
    allowedOrgs: ["acme", "other"],
    now: () => NOW,
    log: (message) => logs.push(message),
    ...overrides,
  };
  return { deps, store, github, learnings, logs };
}

function request(
  method: string,
  path: string,
  options: Partial<Omit<DashboardRequest, "method" | "path">> = {},
): DashboardRequest {
  return { method, path, query: {}, headers: {}, cookies: {}, ...options };
}

/** The cookie a response sets, by name: its value and attributes. */
function cookie(
  cookies: string[],
  name: string,
): { value: string; attributes: string } | undefined {
  const found = cookies.find((entry) => entry.startsWith(`${name}=`));
  if (found === undefined) return undefined;
  const [pair = "", ...rest] = found.split("; ");
  return { value: pair.slice(name.length + 1), attributes: rest.join("; ") };
}

async function signIn(deps: DashboardDeps, next?: string) {
  const started = await handleDashboardRequest(
    deps,
    request("GET", "/api/auth/login", next === undefined ? {} : { query: { next } }),
  );
  const location = new URL(started.headers.location ?? "");
  const signInCookie = cookie(started.cookies, SIGN_IN_COOKIE)?.value ?? "";
  const back = await handleDashboardRequest(
    deps,
    request("GET", CALLBACK_PATH, {
      query: { code: "code-1", state: location.searchParams.get("state") ?? "" },
      cookies: { [SIGN_IN_COOKIE]: signInCookie },
    }),
  );
  return { started, location, back, session: cookie(back.cookies, SESSION_COOKIE)?.value };
}

describe("dashboard sign-in", () => {
  it("sends the browser to GitHub with state and a PKCE challenge, keeping the verifier in a signed cookie", async () => {
    const { deps } = setup();
    const { started, location } = await signIn(deps);
    expect(started.status).toBe(302);
    expect(location.origin).toBe("https://github.com");
    expect(location.pathname).toBe("/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe("Iv1.client");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${CALLBACK_PATH}`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const set = cookie(started.cookies, SIGN_IN_COOKIE);
    expect(set?.attributes).toBe("Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax");
    const stored = verify(KEY, set?.value) as { state: string; verifier: string };
    expect(stored.state).toBe(location.searchParams.get("state"));
    expect(location.searchParams.get("code_challenge")).toBe(pkceChallenge(stored.verifier));
  });

  it("exchanges the code with the verifier and starts a session for a member", async () => {
    const { deps, store, github } = setup();
    const { back, session } = await signIn(deps);
    expect(back.status).toBe(302);
    expect(back.headers.location).toBe("/");
    expect(github.exchanges[0]).toMatchObject({
      clientSecret: "secret",
      code: "code-1",
      redirectUri: `${ORIGIN}${CALLBACK_PATH}`,
    });
    expect(github.exchanges[0]?.verifier.length).toBeGreaterThanOrEqual(43);
    expect(cookie(back.cookies, SIGN_IN_COOKIE)?.attributes).toContain("Max-Age=0");
    const set = cookie(back.cookies, SESSION_COOKIE);
    expect(set?.attributes).toBe("Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Lax");
    // Only the token's hash is kept, with what GitHub said at sign-in; no GitHub token.
    expect([...store.sessions.keys()]).toEqual([sha256Hex(session ?? "")]);
    const stored = store.sessions.get(sha256Hex(session ?? ""));
    expect(stored).toMatchObject({
      login: "Alice",
      // The numeric ID (NIC-1231), which the person's own Claude token is stored under.
      userId: 4242,
      orgs: ["acme"],
      repos: ["acme/api", "acme/web"],
    });
    expect(JSON.stringify(stored)).not.toContain("gho_user");
  });

  it("returns to the page asked for, with its filters, and carries it only in the signed cookie", async () => {
    const { deps } = setup();
    const next = "/findings?repo=acme%2Fapi.js&q=a+b%2Bc";
    const { started, location, back } = await signIn(deps, next);
    expect(back.headers.location).toBe(next);
    expect(verify(KEY, cookie(started.cookies, SIGN_IN_COOKIE)?.value)).toMatchObject({ next });
    expect(location.href).not.toContain("findings");
    expect(started.cookies).toHaveLength(1);
  });

  it("returns home for any other address, and never keeps it", async () => {
    for (const next of ["//evil.example", "https://evil.example/findings", "/api/auth/logout"]) {
      const { deps } = setup();
      const { started, back } = await signIn(deps, next);
      expect(back.headers.location, next).toBe("/");
      expect(verify(KEY, cookie(started.cookies, SIGN_IN_COOKIE)?.value)).not.toHaveProperty(
        "next",
      );
    }
  });

  it("takes no address from the callback, and checks the cookie's own again", async () => {
    const { deps } = setup();
    const back = async (next: string) =>
      handleDashboardRequest(
        deps,
        request("GET", CALLBACK_PATH, {
          query: { code: "c", state: "s".repeat(43), next: "/runs" },
          cookies: {
            [SIGN_IN_COOKIE]: sign(KEY, {
              state: "s".repeat(43),
              verifier: "v".repeat(64),
              expiresAt: NOW.getTime() + 60_000,
              next,
            }),
          },
        }),
      );
    expect((await back("/usage")).headers.location).toBe("/usage");
    expect((await back("//evil.example")).headers.location).toBe("/");
  });

  it("refuses a sign-in cookie whose address was changed", async () => {
    const { deps } = setup();
    const { started, location } = await signIn(deps, "/findings");
    const [payload = "", ...signature] = (
      cookie(started.cookies, SIGN_IN_COOKIE)?.value ?? ""
    ).split(".");
    const kept = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as object;
    const changed = Buffer.from(JSON.stringify({ ...kept, next: "/runs" })).toString("base64url");
    const back = await handleDashboardRequest(
      deps,
      request("GET", CALLBACK_PATH, {
        query: { code: "c", state: location.searchParams.get("state") ?? "" },
        cookies: { [SIGN_IN_COOKIE]: [changed, ...signature].join(".") },
      }),
    );
    expect(back.headers.location).toBe("/signed-out?error=expired");
  });

  it("fits the longest address in a cookie browsers keep", async () => {
    const { deps } = setup();
    const next = `/findings?q=${"a".repeat(MAX_RETURN_LENGTH - "/findings?q=".length)}`;
    const { started, back } = await signIn(deps, next);
    expect(back.headers.location).toBe(next);
    expect(started.cookies[0]?.length).toBeLessThan(4096);
  });

  it("refuses someone who isn't a member of an allowed org", async () => {
    const { deps, store } = setup({ github: fakeGitHub({ orgRole: async () => "none" }) });
    const { back, session } = await signIn(deps);
    expect(back.headers.location).toBe("/signed-out?error=not-member");
    expect(session).toBeUndefined();
    expect(store.sessions.size).toBe(0);
  });

  it("counts a user account in allowedOrgs as its own owner's", async () => {
    const { deps, store } = setup({
      allowedOrgs: ["alice"],
      github: fakeGitHub({
        orgRole: async () => "none",
        visibleRepos: async () => ({ repos: ["alice/x"], writeRepos: [] }),
      }),
    });
    const { session } = await signIn(deps);
    expect(store.sessions.get(sha256Hex(session ?? ""))?.orgs).toEqual(["alice"]);
  });

  it("refuses a callback whose state doesn't match, or without the sign-in cookie", async () => {
    const { deps, github } = setup();
    const started = await handleDashboardRequest(deps, request("GET", "/api/auth/login"));
    const signInCookie = cookie(started.cookies, SIGN_IN_COOKIE)?.value ?? "";
    const wrong = await handleDashboardRequest(
      deps,
      request("GET", CALLBACK_PATH, {
        query: { code: "c", state: "x".repeat(43) },
        cookies: { [SIGN_IN_COOKIE]: signInCookie },
      }),
    );
    expect(wrong.headers.location).toBe("/signed-out?error=expired");
    const state = new URL(started.headers.location ?? "").searchParams.get("state") ?? "";
    const noCookie = await handleDashboardRequest(
      deps,
      request("GET", CALLBACK_PATH, { query: { code: "c", state } }),
    );
    expect(noCookie.headers.location).toBe("/signed-out?error=expired");
    expect(github.exchanges).toEqual([]);
  });

  it("refuses a forged or expired sign-in cookie", async () => {
    const { deps, github } = setup();
    const forged = sign(Buffer.from("x".repeat(64)), {
      state: "s".repeat(43),
      verifier: "v".repeat(64),
      expiresAt: NOW.getTime() + 60_000,
    });
    const expired = sign(KEY, {
      state: "s".repeat(43),
      verifier: "v".repeat(64),
      expiresAt: NOW.getTime() - 1,
    });
    for (const value of [forged, expired]) {
      const response = await handleDashboardRequest(
        deps,
        request("GET", CALLBACK_PATH, {
          query: { code: "c", state: "s".repeat(43) },
          cookies: { [SIGN_IN_COOKIE]: value },
        }),
      );
      expect(response.headers.location).toBe("/signed-out?error=expired");
    }
    expect(github.exchanges).toEqual([]);
  });

  it("says when GitHub's sign-in was declined, or the OAuth client isn't stored", async () => {
    const { deps } = setup();
    const declined = await handleDashboardRequest(
      deps,
      request("GET", CALLBACK_PATH, { query: { error: "access_denied" } }),
    );
    expect(declined.headers.location).toBe("/signed-out?error=denied");
    const unset = setup({ oauthClient: async () => undefined });
    const login = await handleDashboardRequest(unset.deps, request("GET", "/api/auth/login"));
    expect(login.headers.location).toBe("/signed-out?error=not-configured");
  });

  it("logs and reports a GitHub failure without its details", async () => {
    const { deps, logs } = setup({
      github: fakeGitHub({
        identity: async () => {
          throw new Error("boom");
        },
      }),
    });
    const { back } = await signIn(deps);
    expect(back.headers.location).toBe("/signed-out?error=github");
    expect(logs).toContain("dashboard sign-in failed");
  });

  it("ends a session no later than GitHub's token would", async () => {
    const { deps } = setup({
      github: fakeGitHub({
        exchangeCode: async () => ({ token: "t", expiresInSeconds: 600 }),
      }),
    });
    const { back } = await signIn(deps);
    expect(cookie(back.cookies, SESSION_COOKIE)?.attributes).toContain("Max-Age=600");
  });
});

describe("dashboard API", () => {
  async function signedIn() {
    const context = setup();
    const { session } = await signIn(context.deps);
    return { ...context, cookies: { [SESSION_COOKIE]: session ?? "" } };
  }

  it("answers 401 without a session, and clears a cookie it doesn't know", async () => {
    const { deps } = setup();
    const none = await handleDashboardRequest(deps, request("GET", "/api/me"));
    expect(none.status).toBe(401);
    expect(none.cookies).toEqual([]);
    const unknown = await handleDashboardRequest(
      deps,
      request("GET", "/api/me", { cookies: { [SESSION_COOKIE]: "made-up" } }),
    );
    expect(unknown.status).toBe(401);
    expect(cookie(unknown.cookies, SESSION_COOKIE)?.attributes).toContain("Max-Age=0");
  });

  it("answers who is signed in, never cached", async () => {
    const { deps, cookies } = await signedIn();
    const me = await handleDashboardRequest(deps, request("GET", "/api/me", { cookies }));
    expect(me.status).toBe(200);
    expect(me.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(me.body)).toMatchObject({ login: "Alice", orgs: ["acme"], repos: 2 });
  });

  it("says who pays for each provider's use, from the deploy file's providers (NIC-1499)", async () => {
    const use = { batches: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.25, limitHits: 0 };
    const store = memoryStore();
    store.providerUse = async () =>
      ["bedrock", "claude-max", "anthropic", "mine", "removed"].map((providerId) => ({
        ...use,
        providerId,
        fallbacks: 0,
      }));
    const runtimeFile = {
      providers: {
        bedrock: { harness: "claude-code", auth: "bedrock", credentials: "shared" },
        "claude-max": { harness: "claude-code", auth: "oauth-token", credentials: "shared" },
        anthropic: { harness: "agent-sdk", auth: "api-key", credentials: "shared" },
        mine: { harness: "claude-code", auth: "oauth-token", credentials: "personal" },
      },
    };
    const payers = async (deps: DashboardDeps) => {
      const { session } = await signIn(deps);
      const response = await handleDashboardRequest(
        deps,
        request("GET", "/api/usage", { cookies: { [SESSION_COOKIE]: session ?? "" } }),
      );
      const body = JSON.parse(response.body) as {
        providers: { providerId: string; payer?: { key: string; label: string } }[];
      };
      return body.providers.map((row) => [row.providerId, row.payer?.key]);
    };
    expect(await payers(setup({ store, runtimeFile }).deps)).toEqual([
      ["bedrock", "aws"],
      ["claude-max", "plan"],
      ["anthropic", "vendor"],
      // A personal provider's payer is each person's credential's; a removed one's is unknown.
      ["mine", undefined],
      ["removed", undefined],
    ]);
    // With no deploy file to read, every payer is unknown.
    expect(await payers(setup({ store }).deps)).toEqual(
      ["bedrock", "claude-max", "anthropic", "mine", "removed"].map((id) => [id, undefined]),
    );
  });

  it("shows an organization its own monthly cap, not the deployment's, with several tenants (NIC-2435)", async () => {
    const store = memoryStore();
    const none = { reviewUnits: 0, resetsAt: "2026-12-01T00:00:00.000Z", reached: false };
    store.tenantUsageBudget = async (_now, bounds) => ({
      plan: "enterprise",
      day: "2026-11-12",
      month: "2026-11",
      daily: { costUsd: 0, ...none },
      monthly: {
        costUsd: 42.5,
        ...none,
        ...(bounds?.ownMonthlyUsd === undefined ? {} : { capUsd: bounds.ownMonthlyUsd }),
      },
    });
    const { deps } = setup({ store, budgets: budgetsSchema.parse({ monthlyUsd: 500 }) });
    deps.multiTenant = true;
    const { session } = await signIn(deps);
    const caps = async () => {
      const cookies = { [SESSION_COOKIE]: session ?? "" };
      const usage = await handleDashboardRequest(deps, request("GET", "/api/usage", { cookies }));
      return (JSON.parse(usage.body) as { spend: { caps: unknown } }).spend.caps;
    };
    expect(await caps()).toEqual({});
    const stored = {
      key: "budgets.monthlyUsd",
      value: 50,
      updatedBy: "olga",
      updatedAt: new Date(),
    };
    deps.settings = { list: async () => [stored], change: async () => ({ before: undefined }) };
    expect(await caps()).toEqual({ monthlyUsd: 50 });
  });

  it("shows spend against the caps, and the deployment's only to an org owner", async () => {
    const usage = async (deps: DashboardDeps) => {
      const { session } = await signIn(deps);
      const response = await handleDashboardRequest(
        deps,
        request("GET", "/api/usage", { cookies: { [SESSION_COOKIE]: session ?? "" } }),
      );
      return (JSON.parse(response.body) as { spend: Record<string, unknown> }).spend;
    };
    const budgets = budgetsSchema.parse({
      monthlyUsd: 500,
      perRepoMonthlyUsd: 50,
      perPullRequest: { runsPerDay: 4 },
    });
    expect(await usage(setup({ budgets }).deps)).toEqual({
      month: "2026-11",
      priceWarnings: [],
      caps: { monthlyUsd: 500, perRepoMonthlyUsd: 50, prRunsPerDay: 4 },
      repos: [{ repo: "acme/web", usd: 12.25 }],
    });
    const owner = setup({
      budgets,
      github: fakeGitHub({ orgRole: async (_token, org) => (org === "acme" ? "admin" : "none") }),
    });
    expect(await usage(owner.deps)).toMatchObject({ deploymentUsd: 42.5 });
    expect(await usage(setup().deps)).toMatchObject({ caps: {} });

    const budgetStore = memoryStore();
    budgetStore.tenantUsageBudget = async () => ({
      plan: "pro",
      day: "2026-11-12",
      month: "2026-11",
      daily: {
        costUsd: 4.5,
        capUsd: 25,
        reviewUnits: 3.2,
        resetsAt: "2026-11-13T00:00:00.000Z",
        reached: false,
      },
      monthly: {
        costUsd: 42.5,
        capUsd: 150,
        reviewUnits: 28,
        resetsAt: "2026-12-01T00:00:00.000Z",
        reached: false,
      },
    });
    const cloudSetup = setup({ store: budgetStore, budgets });
    cloudSetup.deps.multiTenant = true;
    expect(await usage(cloudSetup.deps)).toMatchObject({
      tenantBudget: {
        plan: "pro",
        daily: { costUsd: 4.5, capUsd: 25, reviewUnits: 3.2, reached: false },
        monthly: { costUsd: 42.5, capUsd: 150, reviewUnits: 28, reached: false },
      },
    });
    // The lower cap per repository is the one a review is held to (NIC-2420).
    const budget = await budgetStore.tenantUsageBudget(new Date());
    for (const [perRepoCapUsd, perRepoMonthlyUsd] of [
      [20, 20],
      [80, 50],
    ] as const) {
      const capped = memoryStore();
      const monthly = { ...budget.monthly, perRepoCapUsd };
      capped.tenantUsageBudget = async () => ({ ...budget, monthly });
      const { deps } = setup({ store: capped, budgets });
      deps.multiTenant = true;
      expect(await usage(deps)).toMatchObject({ caps: { perRepoMonthlyUsd } });
    }
    const { session: cloudSession } = await signIn(cloudSetup.deps);
    const budgetResp = await handleDashboardRequest(
      cloudSetup.deps,
      request("GET", "/api/usage/budget", { cookies: { [SESSION_COOKIE]: cloudSession ?? "" } }),
    );
    expect(budgetResp.status).toBe(200);
    expect(JSON.parse(budgetResp.body)).toMatchObject({
      plan: "pro",
      day: "2026-11-12",
      month: "2026-11",
    });

    const selfHostedStore = memoryStore();
    selfHostedStore.tenantUsageBudget = async () => ({
      plan: "self_hosted",
      day: "2026-11-12",
      month: "2026-11",
      daily: {
        costUsd: 0,
        reviewUnits: 0,
        resetsAt: "2026-11-13T00:00:00.000Z",
        reached: false,
      },
      monthly: {
        costUsd: 12.25,
        reviewUnits: 5,
        resetsAt: "2026-12-01T00:00:00.000Z",
        reached: false,
      },
    });
    const selfHostedUsage = await usage(setup({ store: selfHostedStore, budgets }).deps);
    expect(selfHostedUsage).not.toHaveProperty("tenantBudget");

    // Active contributors exposure on /api/contributors/active, /api/usage/budget, and multi-tenant /api/usage.
    budgetStore.activeContributorCount = async () => ({ billingPeriod: "2026-11", count: 2 });
    const activeContributorsDeps = {
      enabled: true,
      store: {
        contributors: async () => [],
        personUse: async () => new Map(),
        activeMonthlySeats: async () => ({
          billingPeriod: "2026-11",
          count: 2,
          contributors: [
            {
              login: "alice",
              userId: 1,
              lastRepo: "acme/web",
              sourceKind: "pr_opened",
              firstSeenAt: "2026-11-01T00:00:00.000Z",
              lastSeenAt: "2026-11-12T00:00:00.000Z",
            },
            {
              login: "bob",
              userId: 2,
              lastRepo: "acme/api",
              sourceKind: "pr_push",
              firstSeenAt: "2026-11-03T00:00:00.000Z",
              lastSeenAt: "2026-11-12T00:00:00.000Z",
            },
          ],
        }),
      },
    } as unknown as NonNullable<DashboardDeps["contributors"]>;
    cloudSetup.deps.contributors = activeContributorsDeps;

    expect(await usage(cloudSetup.deps)).toMatchObject({
      tenantBudget: {
        activeContributors: { billingPeriod: "2026-11", count: 2 },
      },
    });
    const budgetWithSeats = await handleDashboardRequest(
      cloudSetup.deps,
      request("GET", "/api/usage/budget", { cookies: { [SESSION_COOKIE]: cloudSession ?? "" } }),
    );
    expect(JSON.parse(budgetWithSeats.body)).toMatchObject({
      activeContributors: { billingPeriod: "2026-11", count: 2 },
    });

    // Member sees total count + only their own login; owner sees all seats.
    const memberSeats = await handleDashboardRequest(
      cloudSetup.deps,
      request("GET", "/api/contributors/active", {
        cookies: { [SESSION_COOKIE]: cloudSession ?? "" },
      }),
    );
    expect(memberSeats.status).toBe(200);
    expect(JSON.parse(memberSeats.body)).toMatchObject({
      billingPeriod: "2026-11",
      count: 2,
      contributors: [{ login: "alice" }],
    });

    const ownerSeatsSetup = setup({
      store: budgetStore,
      budgets,
      github: fakeGitHub({ orgRole: async (_token, org) => (org === "acme" ? "admin" : "none") }),
    });
    ownerSeatsSetup.deps.contributors = activeContributorsDeps;
    const { session: ownerSession } = await signIn(ownerSeatsSetup.deps);
    const ownerSeats = await handleDashboardRequest(
      ownerSeatsSetup.deps,
      request("GET", "/api/contributors/active", {
        cookies: { [SESSION_COOKIE]: ownerSession ?? "" },
      }),
    );
    expect(ownerSeats.status).toBe(200);
    expect(JSON.parse(ownerSeats.body).contributors).toHaveLength(2);
  });

  it("lists findings and runs only in the repositories the person can see", async () => {
    const { deps, cookies } = await signedIn();
    const all = JSON.parse(
      (await handleDashboardRequest(deps, request("GET", "/api/findings", { cookies }))).body,
    ) as { findings: { repo: string; canAnswer: boolean }[] };
    expect(all.findings.map((f) => f.repo)).toEqual(["acme/api", "acme/web"]);
    // The page's hint for Fixed and Decline (NIC-1142): write access at sign-in.
    expect(all.findings.map((f) => f.canAnswer)).toEqual([true, false]);
    // One PR's list is capped as the CLI's is (200), the repository-wide one at 500.
    expect(findingsCalls.at(-1)).toEqual({ limit: 500, number: undefined });
    const pr = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", { cookies, query: { repo: "acme/api", pr: "7" } }),
    );
    expect(pr.status).toBe(200);
    expect(findingsCalls.at(-1)).toEqual({ limit: 200, number: 7 });
    expect((JSON.parse(pr.body) as { findings: { recheckable: boolean }[] }).findings).toEqual([
      expect.objectContaining({ recheckable: true, canAnswer: true }),
    ]);
    // A number past Postgres's integer is a bad request, not a failed query.
    for (const number of ["2147483648", "0", "x"]) {
      const response = await handleDashboardRequest(
        deps,
        request("GET", "/api/findings", { cookies, query: { repo: "acme/api", pr: number } }),
      );
      expect(response.status).toBe(400);
    }
    const largest = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", { cookies, query: { repo: "acme/api", pr: "2147483647" } }),
    );
    expect(largest.status).toBe(200);
    const one = JSON.parse(
      (
        await handleDashboardRequest(
          deps,
          request("GET", "/api/runs", { cookies, query: { repo: "Acme/API" } }),
        )
      ).body,
    ) as { runs: { repo: string }[] };
    expect(one.runs.map((r) => r.repo)).toEqual(["acme/api"]);
    for (const repo of ["acme/secret", "other/x", "../etc", "acme/api,acme/x"]) {
      const response = await handleDashboardRequest(
        deps,
        request("GET", "/api/findings", { cookies, query: { repo } }),
      );
      expect(response.status).toBe(404);
    }
  });

  it("gives one PR's latest decision with its findings, and its runs (NIC-1145)", async () => {
    const { deps, cookies } = await signedIn();
    const get = async (path: string, query: Record<string, string>) =>
      handleDashboardRequest(deps, request("GET", path, { cookies, query }));
    // One PR's findings come with its latest decision, null when it has none.
    const decided = JSON.parse((await get("/api/findings", { repo: "acme/web", pr: "1" })).body);
    expect(decided).toMatchObject({ decision: { decision: "request_changes", blocking: 1 } });
    const none = JSON.parse((await get("/api/findings", { repo: "acme/api", pr: "1" })).body);
    expect(none).toMatchObject({ decision: null });
    // Recorded but not readable by this version: left out, so nothing is claimed.
    const unknown = JSON.parse((await get("/api/findings", { repo: "acme/web", pr: "2" })).body);
    expect(unknown).not.toHaveProperty("decision");
    // The repository-wide list has none.
    expect(JSON.parse((await get("/api/findings", {})).body)).not.toHaveProperty("decision");
    // Runs filter by PR, each with what it decided; a bad number is a bad request.
    const runs = JSON.parse((await get("/api/runs", { repo: "acme/web", pr: "1" })).body) as {
      runs: { decision: string; shadow: boolean }[];
    };
    expect(runsCalls.at(-1)).toEqual({ limit: 50, number: 1 });
    expect(runs.runs).toEqual([expect.objectContaining({ decision: "comment", shadow: true })]);
    expect((await get("/api/runs", { repo: "acme/web", pr: "2147483648" })).status).toBe(400);
    expect((await get("/api/runs", { repo: "acme/secret", pr: "1" })).status).toBe(404);
  });

  it("sends what's known of the pull requests in a list, or of the one asked for (NIC-2717)", async () => {
    const { deps, cookies } = await signedIn();
    const get = async (path: string, query: Record<string, string> = {}) => {
      const response = await handleDashboardRequest(deps, request("GET", path, { cookies, query }));
      expect(response.status).toBe(200);
      return JSON.parse(response.body) as Record<string, unknown>;
    };
    for (const path of ["/api/findings", "/api/runs"]) {
      const all = await get(path);
      const rows = (all.findings ?? all.runs) as { repo: string; number: number }[];
      const pulls = rows.map(({ repo, number }) => ({ repo, number }));
      expect(pulls.length).toBeGreaterThan(1);
      expect(statesCalls.at(-1)).toEqual({ pulls, userId: 4242 });
      expect(all.pullRequests).toEqual(pulls.map((pull) => ({ ...pull, closed: true })));
      // The one asked for, also when the list has none of its rows.
      const one = { repo: "acme/web", number: 44 };
      expect((await get(path, { repo: "Acme/Web", pr: "44" })).pullRequests).toEqual([
        { ...one, closed: true },
      ]);
      expect(statesCalls.at(-1)?.pulls).toEqual([one]);
    }
    // Unreadable: the lists still come, and nothing is said to be closed.
    deps.store.pullRequestStates = async () => {
      throw new Error("permission denied");
    };
    for (const path of ["/api/findings", "/api/runs"]) {
      const reply = await get(path);
      expect(reply.findings ?? reply.runs).not.toEqual([]);
      expect(reply).not.toHaveProperty("pullRequests");
    }
  });

  it("shows a run's personal providers only to org owners and its author (NIC-1335)", async () => {
    const runsAs = async (github: DashboardGitHub) => {
      const { deps } = setup({ github });
      const { session } = await signIn(deps);
      const response = await handleDashboardRequest(
        deps,
        request("GET", "/api/runs", { cookies: { [SESSION_COOKIE]: session ?? "" } }),
      );
      return { body: response.body, runs: (JSON.parse(response.body) as { runs: unknown[] }).runs };
    };
    // A member who isn't the author: only that the author's credential ran it.
    const member = await runsAs(fakeGitHub());
    expect(member.runs[0]).toMatchObject({
      providers: ["claude"],
      personalProviders: [],
      authorCredential: true,
    });
    expect(member.runs[0]).not.toHaveProperty("authorIds");
    expect(member.body).not.toContain("claude-personal");
    // An owner of the repository's org sees which, as on the Contributors page.
    const owner = await runsAs(
      fakeGitHub({ orgRole: async (_token, org) => (org === "acme" ? "admin" : "none") }),
    );
    expect(owner.runs[0]).toMatchObject({
      personalProviders: ["claude-personal"],
      authorCredential: false,
    });
    expect(owner.runs[0]).not.toHaveProperty("authorIds");
    // So does the author, by user ID.
    const author = await runsAs(
      fakeGitHub({ login: async () => "Bob", identity: async () => ({ login: "Bob", id: 7 }) }),
    );
    expect(author.runs[0]).toMatchObject({
      personalProviders: ["claude-personal"],
      authorCredential: false,
    });
    // Not by login: someone signed in as Bob with another user ID (a renamed account whose old
    // login was taken) isn't the author.
    const sameLogin = await runsAs(
      fakeGitHub({ login: async () => "Bob", identity: async () => ({ login: "Bob", id: 8 }) }),
    );
    expect(sameLogin.runs[0]).toMatchObject({ personalProviders: [], authorCredential: true });
    expect(sameLogin.body).not.toContain("claude-personal");
  });

  it("refuses a state-changing request from another origin", async () => {
    const { deps, store, cookies } = await signedIn();
    for (const headers of [
      {},
      { origin: "https://evil.example" },
      { origin: ORIGIN, "sec-fetch-site": "cross-site" },
    ]) {
      const response = await handleDashboardRequest(
        deps,
        request("POST", "/api/auth/logout", { cookies, headers }),
      );
      expect(response.status).toBe(403);
    }
    expect(store.sessions.size).toBe(1);
  });

  it("signs out: the session is deleted and the cookie cleared", async () => {
    const { deps, store, cookies } = await signedIn();
    const response = await handleDashboardRequest(
      deps,
      request("POST", "/api/auth/logout", {
        cookies,
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      }),
    );
    expect(response.status).toBe(204);
    expect(cookie(response.cookies, SESSION_COOKIE)?.attributes).toContain("Max-Age=0");
    expect(store.sessions.size).toBe(0);
    const after = await handleDashboardRequest(deps, request("GET", "/api/me", { cookies }));
    expect(after.status).toBe(401);
  });

  it("answers 404 for anything else", async () => {
    const { deps, cookies } = await signedIn();
    const response = await handleDashboardRequest(deps, request("GET", "/api/nope", { cookies }));
    expect(response.status).toBe(404);
  });

  it("forwards authenticated extension routes and enforces ownerOnly and CSRF gates (NIC-1568)", async () => {
    const { deps, cookies } = await signedIn();
    const { dashboardHandler } = await import("./dashboard.js");
    const handledCalls: string[] = [];
    const handler = dashboardHandler(deps, {
      extensions: [
        {
          routes: [
            { method: "GET", path: "/api/ext/summary", ownerOnly: false },
            { method: "POST", path: "/api/ext/admin", ownerOnly: true },
          ],
          handle: async ({ session, request: req }) => {
            handledCalls.push(`${req.method} ${req.path} ${session.login}`);
            if (req.path === "/api/ext/summary") {
              return {
                status: 200,
                headers: {},
                cookies: [],
                body: JSON.stringify({ viewer: session.login }),
              };
            }
            if (req.path === "/api/ext/admin") {
              return {
                status: 200,
                headers: {},
                cookies: [],
                body: JSON.stringify({ updatedBy: session.login }),
              };
            }
            return undefined;
          },
        },
      ],
    });

    // Unauthenticated caller is stopped before any extension runs.
    const unauth = await handler(request("GET", "/api/ext/summary"));
    expect(unauth.status).toBe(401);

    // Cross-origin POST is stopped by CSRF before any extension runs.
    const csrf = await handler(request("POST", "/api/ext/admin", { cookies }));
    expect(csrf.status).toBe(403);

    // Member can access ownerOnly: false route, and is refused ownerOnly: true before extension handle runs.
    const memberRead = await handler(request("GET", "/api/ext/summary", { cookies }));
    expect(memberRead.status).toBe(200);
    expect(JSON.parse(memberRead.body)).toEqual({ viewer: "Alice" });

    const memberWrite = await handler(
      request("POST", "/api/ext/admin", {
        cookies,
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      }),
    );
    expect(memberWrite.status).toBe(403);
    expect(handledCalls).toEqual(["GET /api/ext/summary Alice"]);

    // Org owner can access ownerOnly: true route.
    const ownerSetup = setup({
      github: fakeGitHub({ orgRole: async (_token, org) => (org === "acme" ? "admin" : "none") }),
    });
    const { session: ownerSession } = await signIn(ownerSetup.deps);
    const ownerHandler = dashboardHandler(ownerSetup.deps, {
      extensions: [
        {
          routes: [{ method: "POST", path: "/api/ext/admin", ownerOnly: true }],
          handle: async ({ session }) => ({
            status: 200,
            headers: {},
            cookies: [],
            body: JSON.stringify({ updatedBy: session.login }),
          }),
        },
      ],
    });
    const ownerWrite = await ownerHandler(
      request("POST", "/api/ext/admin", {
        cookies: { [SESSION_COOKIE]: ownerSession ?? "" },
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      }),
    );
    expect(ownerWrite.status).toBe(200);
    expect(JSON.parse(ownerWrite.body)).toEqual({ updatedBy: "Alice" });

    // Unmatched extension routes still return 404.
    const missing = await handler(request("GET", "/api/ext/unknown", { cookies }));
    expect(missing.status).toBe(404);
  });

  it("supports multi-tenant GitHub OAuth sign-in, role gating, POST /api/tenant switching, 403 isolation, and 429 rate limits (NIC-1556)", async () => {
    const { TENANT_COOKIE, TENANT_HEADER } = await import("./dashboard-http.js");
    const { createMemoryTenantRateLimiter } = await import("./dashboard-rate-limit.js");
    const { dashboardHandler } = await import("./dashboard.js");

    const TENANT_A = "11111111-1111-4111-8111-111111111111";
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const TENANT_C = "33333333-3333-4333-8333-333333333333";

    const scopedStoresCalled: string[] = [];
    let inactiveTenants = new Set<string>();
    const activeTenants = [
      {
        tenantId: TENANT_A,
        githubInstallationId: 101,
        githubAccountId: 5001,
        login: "acme",
        status: "active",
      },
      {
        tenantId: TENANT_B,
        githubInstallationId: 102,
        githubAccountId: 5002,
        login: "beta",
        status: "trial",
      },
      {
        tenantId: TENANT_C,
        githubInstallationId: 103,
        githubAccountId: 5003,
        login: "gamma",
        status: "active",
      },
    ];

    const base = setup({
      allowedOrgs: [],
      multiTenant: true,
      github: fakeGitHub({
        orgRole: async (_token, org) => {
          if (org.toLowerCase() === "acme") return "admin";
          if (org.toLowerCase() === "beta") return "member";
          return "none";
        },
        membership: async (_token, org) => (org.toLowerCase() === "acme" ? "member" : "none"),
        repoAccess: async (_token, repo) => (repo === "acme/web" ? "write" : "none"),
        userInstallations: async () => [
          {
            installationId: 101,
            login: "acme",
            repos: ["acme/web"],
            writeRepos: ["acme/web"],
          },
          {
            installationId: 102,
            login: "beta",
            repos: ["beta/docs"],
            writeRepos: [],
          },
          {
            installationId: 103,
            login: "gamma",
            repos: ["gamma/secret"],
            writeRepos: [],
          },
        ],
      }),
    });

    const multiDeps: DashboardDeps = {
      ...base.deps,
      rateLimiter: createMemoryTenantRateLimiter({ maxRequests: 6, windowMs: 60_000 }),
      multiTenantAuth: {
        listActiveTenants: async () => activeTenants,
        isTenantActive: async (tenantId) => !inactiveTenants.has(tenantId),
      },
      tenantDeps: (tenantId) => {
        scopedStoresCalled.push(tenantId);
        return {
          store: {
            ...base.deps.store,
            repoSummaries: async (repos) =>
              repos.map((repo) => ({
                repo: `${repo}@${tenantId.slice(0, 8)}`,
                openFindings: 1,
                blocking: 0,
                lastRunAt: undefined,
              })),
          },
        };
      },
    };

    const handler = dashboardHandler(multiDeps, {
      extensions: [
        {
          routes: [{ method: "GET", path: "/api/ext/context", ownerOnly: false }],
          handle: async ({ tenantId, activeRole, request: req }) =>
            req.path === "/api/ext/context"
              ? {
                  status: 200,
                  headers: {},
                  cookies: [],
                  body: JSON.stringify({ tenantId, activeRole }),
                }
              : undefined,
        },
      ],
    });

    // OAuth login & callback produces both session cookie and signed tenant grant cookie.
    const started = await handler(request("GET", "/api/auth/login"));
    const location = started.headers.location ?? "";
    const state = new URL(location).searchParams.get("state") ?? "";
    const signInCookie = parseCookies(started.cookies)[SIGN_IN_COOKIE] ?? "";
    const cb = await handler({
      method: "GET",
      path: CALLBACK_PATH,
      query: { code: "oauth-code", state },
      headers: {},
      cookies: { [SIGN_IN_COOKIE]: signInCookie },
    });
    expect(cb.status).toBe(302);
    const cbCookies = parseCookies(cb.cookies);
    expect(cbCookies[SESSION_COOKIE]).toBeTruthy();
    expect(cbCookies[TENANT_COOKIE]).toBeTruthy();
    const cookies = {
      [SESSION_COOKIE]: cbCookies[SESSION_COOKIE] ?? "",
      [TENANT_COOKIE]: cbCookies[TENANT_COOKIE] ?? "",
    };

    // GET /api/me returns only authorized active tenants (acme=owner, beta=member; never gamma) scoped to TENANT_A.
    const meA = await handler(request("GET", "/api/me", { cookies }));
    expect(meA.status).toBe(200);
    expect(JSON.parse(meA.body)).toMatchObject({
      login: "Alice",
      orgs: ["acme"],
      ownerOrgs: ["acme"],
      multiTenant: true,
      activeTenantId: TENANT_A,
      activeRole: "owner",
      tenants: [
        { tenantId: TENANT_A, login: "acme", role: "owner" },
        { tenantId: TENANT_B, login: "beta", role: "member" },
      ],
    });

    // Cross-origin POST /api/tenant is rejected by CSRF.
    const csrfSwitch = await handler(
      request("POST", "/api/tenant", {
        cookies,
        body: JSON.stringify({ tenantId: TENANT_B }),
      }),
    );
    expect(csrfSwitch.status).toBe(403);

    // Switching to unauthorized tenant C returns 403 (both via POST /api/tenant and via header).
    const forbiddenSwitch = await handler(
      request("POST", "/api/tenant", {
        cookies,
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ tenantId: TENANT_C }),
      }),
    );
    expect(forbiddenSwitch.status).toBe(403);

    const forbiddenHeader = await handler(
      request("GET", "/api/repos", {
        cookies,
        headers: { [TENANT_HEADER]: TENANT_C },
      }),
    );
    expect(forbiddenHeader.status).toBe(403);

    // Tampered tenant cookie returns 401 and clears cookies.
    const tampered = await handler(
      request("GET", "/api/me", {
        cookies: { ...cookies, [TENANT_COOKIE]: `${cookies[TENANT_COOKIE] ?? ""}x` },
      }),
    );
    expect(tampered.status).toBe(401);

    // Missing TENANT_COOKIE under active multiTenantAuth fails closed with 401 (no fallback to DEFAULT_TENANT_ID).
    const strippedTenantCookie = await handler(
      request("GET", "/api/me", {
        cookies: { [SESSION_COOKIE]: cookies[SESSION_COOKIE] },
      }),
    );
    expect(strippedTenantCookie.status).toBe(401);

    // Authorized switch to Tenant B (member) refreshes TENANT_COOKIE and scopes /api/me, /api/repos, /api/settings, and extension context.
    const switched = await handler(
      request("POST", "/api/tenant", {
        cookies,
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ tenantId: TENANT_B }),
      }),
    );
    expect(switched.status).toBe(200);
    const updatedTenantCookie = parseCookies(switched.cookies)[TENANT_COOKIE] ?? "";
    const cookiesB = { ...cookies, [TENANT_COOKIE]: updatedTenantCookie };

    const meB = await handler(request("GET", "/api/me", { cookies: cookiesB }));
    expect(meB.status).toBe(200);
    expect(JSON.parse(meB.body)).toMatchObject({
      orgs: ["beta"],
      ownerOrgs: [],
      activeTenantId: TENANT_B,
      activeRole: "member",
    });

    const reposB = await handler(request("GET", "/api/repos", { cookies: cookiesB }));
    expect(JSON.parse(reposB.body)).toEqual({
      repos: [{ repo: "beta/docs@22222222", openFindings: 1, blocking: 0, lastRunAt: undefined }],
    });

    const extB = await handler(request("GET", "/api/ext/context", { cookies: cookiesB }));
    expect(extB.status).toBe(200);
    expect(JSON.parse(extB.body)).toEqual({ tenantId: TENANT_B, activeRole: "member" });
    expect(scopedStoresCalled).toContain(TENANT_A);
    expect(scopedStoresCalled).toContain(TENANT_B);

    // /api/settings honors active tenant's role via scopedBase.allowedOrgs: owner can write, member gets 403.
    const settingsDeps: DashboardDeps = {
      ...multiDeps,
      settings: {
        list: async () => [],
        change: async () => ({ before: undefined }),
      },
      rateLimiter: createMemoryTenantRateLimiter({ maxRequests: 20, windowMs: 60_000 }),
    };
    const settingsHandler = dashboardHandler(settingsDeps);
    const ownerSettingsGet = await settingsHandler(request("GET", "/api/settings", { cookies }));
    expect(ownerSettingsGet.status).toBe(200);
    const ownerSettingsPut = await settingsHandler(
      request("PUT", "/api/settings/shadow", {
        cookies,
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ value: false }),
      }),
    );
    expect(ownerSettingsPut.status).toBe(200);
    const memberSettingsPut = await settingsHandler(
      request("PUT", "/api/settings/shadow", {
        cookies: cookiesB,
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ value: false }),
      }),
    );
    expect(memberSettingsPut.status).toBe(403);

    // Multi-tenant TOKEN_HEADER resolves tenant by ?repo= owner or x-lgtmoose-tenant and enforces mismatch 403.
    const cliFindingsA = await settingsHandler(
      request("GET", "/api/findings", {
        query: { repo: "acme/web", pr: "1" },
        headers: { [TOKEN_HEADER]: "ghp_cliToken12345678901234567890" },
      }),
    );
    expect(cliFindingsA.status).toBe(200);

    const cliMismatch = await settingsHandler(
      request("GET", "/api/findings", {
        query: { repo: "acme/web", pr: "1" },
        headers: {
          [TOKEN_HEADER]: "ghp_cliToken12345678901234567890",
          [TENANT_HEADER]: TENANT_B,
        },
      }),
    );
    expect(cliMismatch.status).toBe(403);

    const cliMissingHeader = await settingsHandler(
      request("GET", "/api/settings", {
        headers: { [TOKEN_HEADER]: "ghp_cliToken12345678901234567890" },
      }),
    );
    expect(cliMissingHeader.status).toBe(400);

    // Unauthenticated bogus TOKEN_HEADER must fail with 401 BEFORE touching listActiveTenants or rateLimiter.
    let activeTenantLookups = 0;
    const tightLimiter = createMemoryTenantRateLimiter({ maxRequests: 1, windowMs: 60_000 });
    const bogusTokenHandler = dashboardHandler({
      ...settingsDeps,
      rateLimiter: tightLimiter,
      multiTenantAuth: {
        listActiveTenants: async () => {
          activeTenantLookups += 1;
          return activeTenants;
        },
      },
      github: fakeGitHub({
        login: async () => {
          const { DashboardGitHubError } = await import("./dashboard-github.js");
          throw new DashboardGitHubError("reading the signed-in user", 401);
        },
      }),
    });
    for (let i = 0; i < 3; i += 1) {
      const bogus = await bogusTokenHandler(
        request("GET", "/api/findings", {
          query: { repo: "acme/web", pr: "1" },
          headers: {
            [TOKEN_HEADER]: "ghp_invalid000000000000000",
            [TENANT_HEADER]: TENANT_A,
          },
        }),
      );
      expect(bogus.status).toBe(401);
    }
    expect(activeTenantLookups).toBe(0);
    expect(tightLimiter.check(TENANT_A, NOW.getTime())).toEqual({ allowed: true, remaining: 0 });

    // Per-tenant rate limit trips 429 + Retry-After on Tenant A while Tenant B continues unimpeded.
    for (let i = 0; i < 6; i += 1) {
      await handler(request("GET", "/api/me", { cookies }));
    }
    const limitedA = await handler(request("GET", "/api/me", { cookies }));
    expect(limitedA.status).toBe(429);
    expect(Number(limitedA.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    const stillOkB = await handler(request("GET", "/api/repos", { cookies: cookiesB }));
    expect(stillOkB.status).toBe(200);

    // Suspended/deactivated tenant mid-session is refused with 403.
    inactiveTenants = new Set([TENANT_B]);
    const suspendedB = await handler(request("GET", "/api/repos", { cookies: cookiesB }));
    expect(suspendedB.status).toBe(403);

    // Strict githubInstallationId matching ignores a stale tenant row whose installation ID doesn't match GitHub.
    const mismatchSetup = setup({
      allowedOrgs: [],
      multiTenant: true,
      github: fakeGitHub({
        orgRole: async () => "admin",
        userInstallations: async () => [
          { installationId: 9999, login: "acme", repos: ["acme/web"], writeRepos: ["acme/web"] },
        ],
      }),
    });
    const mismatchHandler = dashboardHandler({
      ...mismatchSetup.deps,
      multiTenantAuth: {
        listActiveTenants: async () => [
          {
            tenantId: TENANT_A,
            githubInstallationId: 101,
            githubAccountId: 5001,
            login: "acme",
            status: "active",
          },
        ],
      },
    });
    const mStart = await mismatchHandler(request("GET", "/api/auth/login"));
    const mState = new URL(mStart.headers.location ?? "").searchParams.get("state") ?? "";
    const mCookie = parseCookies(mStart.cookies)[SIGN_IN_COOKIE] ?? "";
    const mCb = await mismatchHandler({
      method: "GET",
      path: CALLBACK_PATH,
      query: { code: "oauth-code", state: mState },
      headers: {},
      cookies: { [SIGN_IN_COOKIE]: mCookie },
    });
    expect(mCb.status).toBe(302);
    expect(mCb.headers.location).toBe("/signed-out?error=not-member");
  });
});

describe("dashboard HTTP plumbing", () => {
  it("reads an HTTP API event: method, path, lower-cased headers and cookies", () => {
    const parsed = fromHttpApiEvent({
      rawPath: "/api/me",
      requestContext: { http: { method: "get" } },
      headers: { Origin: ORIGIN },
      cookies: [`${SESSION_COOKIE}=abc`, "other=1"],
      queryStringParameters: { repo: "acme/api" },
    });
    expect(parsed).toEqual({
      method: "GET",
      path: "/api/me",
      headers: { origin: ORIGIN },
      cookies: { [SESSION_COOKIE]: "abc", other: "1" },
      query: { repo: "acme/api" },
    });
  });

  it("keeps the first cookie of a name", () => {
    expect(parseCookies(["a=1; b=2", "a=3"])).toEqual({ a: "1", b: "2" });
  });

  it("rejects a signed value that was changed", () => {
    const signed = sign(KEY, { a: 1 });
    expect(verify(KEY, signed)).toEqual({ a: 1 });
    expect(verify(KEY, `${signed.slice(0, -2)}xx`)).toBeUndefined();
    expect(verify(KEY, "garbage")).toBeUndefined();
  });
});
