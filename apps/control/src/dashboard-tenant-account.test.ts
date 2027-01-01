import { beforeEach, describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import {
  TOKEN_HEADER,
  answerFinding,
  clearTokenCache,
  type AnswerDeps,
} from "./dashboard-findings.js";
import { githubDashboard } from "./dashboard-github.js";
import {
  SIGN_IN_COOKIE,
  TENANT_COOKIE,
  TENANT_HEADER,
  parseCookies,
  verify,
  type DashboardRequest,
} from "./dashboard-http.js";

/** A tenant is matched by GitHub's account ID, not by its login (NIC-2499). */

const TOKEN = "ghp_caller_token_aaaaaaaaaaaa";
const KEY = Buffer.from("k".repeat(64));
const FIRST = "a1111111-1111-4111-8111-111111111111";
const SECOND = "b2222222-2222-4222-8222-222222222222";
const FINDING = "c3333333-3333-4333-8333-333333333333";
const SHA = "a".repeat(40);

interface Tenant {
  tenantId: string;
  githubInstallationId: number;
  githubAccountId: number | null;
  login: string;
  status: string;
}
const tenant = (over: Partial<Tenant> = {}): Tenant => ({
  tenantId: FIRST,
  githubInstallationId: 71,
  githubAccountId: 5001,
  login: "acme",
  status: "active",
  ...over,
});

/** GitHub now: the caller, and the organizations they're an active member of, by login. */
let person: { login: string; id: unknown };
let orgs: Record<string, { id: unknown; role?: string; state?: string }>;
let installations: { id: number; account: { login: string } }[];
let tenants: Tenant[];
let calls: string[];
/** Which tenant's stores a request reached, and `list` for each read of the tenants. */
let reached: string[];
let logged: { message: string; fields?: Record<string, unknown> }[];
let now: number;
/** The status GitHub refuses a membership with when the token lacks `read:org`. */
let unreadable: 403 | 404 | undefined;
/** Runs after GitHub answers about a membership. */
let afterMembership: () => void;

const reply = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "x-oauth-scopes": "repo, admin:org" } });

const github = githubDashboard({
  fetch: async (input) => {
    const { pathname } = new URL(String(input));
    calls.push(pathname);
    if (pathname === "/login/oauth/access_token") return reply({ access_token: "gho_caller" });
    if (pathname === "/user") return reply(person);
    if (pathname === "/user/installations") return reply({ installations });
    if (pathname.startsWith("/user/installations/")) {
      return reply({ total_count: 0, repositories: [] });
    }
    if (unreadable !== undefined && pathname.startsWith("/user/memberships/")) {
      afterMembership();
      return new Response(JSON.stringify({ message: "You need at least read:org scope" }), {
        status: unreadable,
        headers: { "x-oauth-scopes": "repo" },
      });
    }
    const org = orgs[/^\/user\/memberships\/orgs\/(.+)$/.exec(pathname)?.[1] ?? ""];
    if (org !== undefined) {
      const { id, role = "admin", state = "active" } = org;
      const answer = reply({ state, role, organization: { login: "any", id } });
      afterMembership();
      return answer;
    }
    if (/^\/repos\/[^/]+\/web$/.test(pathname)) {
      return reply({ private: true, permissions: { pull: true, push: true } });
    }
    if (pathname.endsWith("/web/pulls/1")) {
      return reply({ head: { sha: SHA }, base: { sha: SHA }, state: "open", merged: false });
    }
    if (pathname.includes("/web/compare/")) return reply({ merge_base_commit: { sha: SHA } });
    if (pathname.endsWith("/contents/.lgtmoose.yaml")) {
      const content = Buffer.from("verify_plan:\n  enabled: true\n").toString("base64");
      return reply({ content, encoding: "base64" });
    }
    return new Response("{}", { status: 404 });
  },
});

const storesOf = (name: string) => {
  const reach = <T>(value: T) => {
    reached.push(name);
    return value;
  };
  return {
    store: {
      openFindings: async () => reach([]),
      latestDecision: async () => undefined,
      recentRuns: async () => reach([]),
      pullRequestStates: async () => reach([]),
      answerTarget: async (id: string) =>
        id === FINDING && name === FIRST
          ? {
              id,
              repo: "acme/web",
              number: 1,
              status: "open",
              severity: "should_fix",
              ruleCategory: "correctness",
              source: "self",
              prAuthor: "someone",
              recheckable: true,
            }
          : undefined,
      declineFinding: async () => reach(true),
      claimFix: async () => reach(true),
      createSession: async () => undefined,
      deleteExpired: async () => undefined,
    },
    settings: {
      list: async () => reach([]),
      change: async () => reach({ before: undefined }),
    },
    verifyPlan: async () => reach(undefined),
  } as unknown as Partial<DashboardDeps>;
};

const base = {
  ...storesOf("deployment"),
  github,
  oauthClient: async () => ({ clientId: "c", clientSecret: "s" }),
  signingKey: async () => KEY,
  origin: async () => "https://d123.cloudfront.net",
  allowedOrgs: ["operator"],
  now: () => new Date(now),
  log: (message: string, fields?: Record<string, unknown>) =>
    logged.push({ message, ...(fields === undefined ? {} : { fields }) }),
} as unknown as DashboardDeps;

const deps: DashboardDeps = {
  ...base,
  multiTenant: true,
  multiTenantAuth: {
    listActiveTenants: async () => {
      reached.push("list");
      return tenants;
    },
  },
  tenantDeps: storesOf,
};
const single: DashboardDeps = { ...base, allowedOrgs: ["acme"] };

type Route = [name: string, method: string, path: string, query: Record<string, string>];
const PR = { repo: "acme/web", pr: "1" };
const byRepo: Route[] = [
  ["settings", "GET", "/api/settings", { repo: "acme/web" }],
  ["a settings change", "PUT", "/api/settings/maxExplanations", { repo: "acme/web" }],
  ["a settings removal", "DELETE", "/api/settings/maxExplanations", { repo: "acme/web" }],
  ["findings", "GET", "/api/findings", PR],
  ["runs", "GET", "/api/runs", PR],
  ["verify-plan", "GET", "/api/verify-plan", PR],
  ["ack", "POST", `/api/findings/${FINDING}/ack`, { repo: "acme/web" }],
];
const byOrg = byRepo
  .filter(([name]) => name.includes("settings") || name === "ack")
  .map(([name, method, path]): Route => [name, method, path, { org: "acme" }]);
const HEADER = { [TENANT_HEADER]: FIRST };
const ways: [string, Route, Record<string, string>][] = [
  ...byOrg.map((route): [string, Route, Record<string, string>] => [`${route[0]}, org`, route, {}]),
  ...byRepo.map((route): [string, Route, Record<string, string>] => [
    `${route[0]}, repo`,
    route,
    {},
  ]),
  ...byRepo.map((route): [string, Route, Record<string, string>] => [
    `${route[0]}, header`,
    route,
    HEADER,
  ]),
];

const request = (
  method: string,
  path: string,
  options: Partial<DashboardRequest> = {},
): DashboardRequest => ({ method, path, query: {}, headers: {}, cookies: {}, ...options });

/** One request with a cold cache: its answer, what it reached and what it asked GitHub. */
async function ask([, method, path, query]: Route, headers = {}, given = deps) {
  clearTokenCache();
  calls = [];
  reached = [];
  const body =
    method === "POST" ? { outcome: "declined", reason: "not a problem here" } : { value: 7 };
  const response = await handleDashboardRequest(
    given,
    request(method, path, {
      query,
      headers: { [TOKEN_HEADER]: TOKEN, ...headers },
      ...(method === "GET" || method === "DELETE" ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: response.body, calls, reached };
}

const settingsOf = (query: Record<string, string>): Route => [
  "settings",
  "GET",
  "/api/settings",
  query,
];

/** Signs in, and gives the tenants the cookie grants; none when it's refused. */
async function signIn() {
  const started = await handleDashboardRequest(deps, request("GET", "/api/auth/login"));
  const state = new URL(started.headers.location ?? "").searchParams.get("state") ?? "";
  const back = await handleDashboardRequest(
    deps,
    request("GET", "/api/auth/callback", {
      query: { code: "code", state },
      cookies: { [SIGN_IN_COOKIE]: parseCookies(started.cookies)[SIGN_IN_COOKIE] ?? "" },
    }),
  );
  const cookie = parseCookies(back.cookies)[TENANT_COOKIE];
  if (cookie === undefined || cookie === "") {
    expect(back.headers.location).toBe("/signed-out?error=not-member");
    return [];
  }
  return (verify(KEY, cookie) as { t: { id: string; l: string; r: string }[] }).t;
}

beforeEach(() => {
  clearTokenCache();
  person = { login: "kim", id: 77 };
  orgs = { acme: { id: 5001 } };
  installations = [{ id: 71, account: { login: "acme" } }];
  tenants = [tenant()];
  calls = [];
  reached = [];
  logged = [];
  now = Date.parse("2026-12-26T10:00:00Z");
  afterMembership = () => undefined;
  unreadable = undefined;
});

describe("a token request's tenant", () => {
  it.each(ways)("is the account with its ID: %s", async (_name, route, headers) => {
    const { status, body, reached: stores, calls: asked } = await ask(route, headers);
    expect({ status, body }).toMatchObject({ status: 200 });
    expect(stores).toContain(FIRST);
    // The role and the ID are one answer: the membership is read once.
    expect(asked.filter((path) => path.includes("/memberships/"))).toHaveLength(1);
  });

  it.each(ways)("is never another account with its login: %s", async (_name, route, headers) => {
    orgs = { acme: { id: 9002 } };
    const refused = await ask(route, headers);
    expect([403, 404]).toContain(refused.status);
    expect(refused.reached).not.toContain(FIRST);
    expect(refused.reached).not.toContain("deployment");
  });

  it.each(ways)("needs an ID from GitHub that can be used: %s", async (_name, route, headers) => {
    for (const id of [undefined, null, "5001", 0, -5001, 5001.5]) {
      orgs = { acme: { id } };
      const refused = await ask(route, headers);
      expect([403, 404], String(id)).toContain(refused.status);
      expect(refused.reached).not.toContain(FIRST);
    }
  });

  it.each(ways)(
    "needs a stored ID, and logs a tenant without one: %s",
    async (_n, route, headers) => {
      tenants = [tenant({ githubAccountId: null })];
      for (const id of [5001, undefined]) {
        logged = [];
        orgs = { acme: { id } };
        const refused = await ask(route, headers);
        expect([403, 404]).toContain(refused.status);
        expect(refused.reached).not.toContain(FIRST);
        expect(logged).toContainEqual({
          message: "tenant refused: no GitHub account ID is stored for it",
          fields: { tenantId: FIRST },
        });
      }
    },
  );

  it.each([...byOrg, ...byRepo])(
    "answers another account as if the login weren't a tenant's: %s (%s %s)",
    async (...route) => {
      orgs = { acme: { id: 9002 } };
      for (const stored of [5001, null]) {
        tenants = [tenant({ githubAccountId: stored })];
        const refused = await ask(route);
        tenants = [];
        // The status, the body, the calls to GitHub in order, and the stores read.
        expect(refused).toEqual(await ask(route));
      }
    },
  );

  it.each([...byOrg, ...byRepo])(
    "answers someone with no role as if the login weren't a tenant's: %s (%s %s)",
    async (...route) => {
      orgs = {};
      const refused = await ask(route);
      tenants = [];
      expect(refused).toEqual(await ask(route));
    },
  );

  it.each(byRepo)("answers another account's header as a non-member's: %s", async (...route) => {
    orgs = { acme: { id: 9002 } };
    const refused = await ask(route, HEADER);
    orgs = {};
    expect(refused).toEqual(await ask(route, HEADER));
  });

  it.each(byRepo.slice(3))(
    "never gives another account the deployment's own data, its login allowed or not: %s",
    async (...route) => {
      orgs = { acme: { id: 9002 } };
      const refused = await ask(route, {}, { ...deps, allowedOrgs: ["acme"] });
      expect(refused).toMatchObject({ status: 404, reached: ["list"] });
    },
  );

  it("says when the token can't read the membership, before reading the tenants", async () => {
    for (const status of [403, 404] as const) {
      unreadable = status;
      for (const route of [...byOrg, ...byRepo]) {
        const refused = await ask(route);
        expect(refused, route[0]).toMatchObject({ status: 403, reached: [] });
        expect(refused.body).toContain("this token can't read your organization membership");
      }
    }
  });

  it("says so with the tenant header too, and gives GitHub's reason for settings", async () => {
    unreadable = 403;
    for (const route of byRepo.slice(0, 3)) {
      expect(await ask(route, HEADER)).toMatchObject({
        status: 403,
        body: JSON.stringify({
          error: "GitHub refused this token: You need at least read:org scope",
        }),
        reached: ["list"],
      });
    }
    for (const route of byRepo.slice(3)) {
      const refused = await ask(route, HEADER);
      expect(refused, route[0]).toMatchObject({ status: 403, reached: ["list"] });
      expect(refused.body).toContain("this token can't read your organization membership");
    }
  });

  it("refuses someone with no role in the named organization before reading the tenants", async () => {
    orgs = {};
    expect(await ask(settingsOf({ org: "acme" }))).toMatchObject({ status: 403, reached: [] });
  });

  it("doesn't let write access to a repository of the same name answer a finding", async () => {
    orgs = { acme: { id: 9002 } };
    for (const headers of [{}, HEADER]) {
      for (const outcome of ["declined", "fixed"]) {
        clearTokenCache();
        reached = [];
        const response = await handleDashboardRequest(
          deps,
          request("POST", `/api/findings/${FINDING}/ack`, {
            query: { repo: "acme/web" },
            headers: { [TOKEN_HEADER]: TOKEN, ...headers },
            body: JSON.stringify({ outcome, reason: "not a problem here" }),
          }),
        );
        expect(response.status).toBe(404);
        expect(reached).toEqual(["list"]);
      }
    }
  });

  it("is each account's own when two have one login", async () => {
    const second = tenant({ tenantId: SECOND, githubInstallationId: 72, githubAccountId: 9002 });
    tenants = [tenant(), second];
    // The finding is the first one's: another test has it.
    for (const route of [...byOrg, ...byRepo].filter(([name]) => name !== "ack")) {
      for (const [id, own, other] of [
        [5001, FIRST, SECOND],
        [9002, SECOND, FIRST],
      ] as const) {
        orgs = { acme: { id } };
        const answered = await ask(route);
        expect(answered.status, route[0]).toBe(200);
        expect(answered.reached).toContain(own);
        expect(answered.reached).not.toContain(other);
      }
    }
  });

  it("is the newest when two have one account ID", async () => {
    tenants = [tenant(), tenant({ tenantId: SECOND, githubInstallationId: 72 })];
    expect((await ask(settingsOf({ org: "acme" }))).reached).toEqual(["list", SECOND]);
  });

  it("is found by the account's login now, whichever is stored", async () => {
    orgs = { "acme-new": { id: 5001 } };
    for (const query of [{ org: "acme-new" }, { repo: "acme-new/web" }]) {
      expect(await ask(settingsOf(query))).toMatchObject({ status: 200, reached: ["list", FIRST] });
    }
  });

  it("is a personal account only by its own ID", async () => {
    orgs = {};
    for (const [id, status] of [
      [5001, 200],
      [9002, 403],
      [undefined, 403],
    ] as const) {
      person = { login: "Acme", id };
      for (const [query, headers] of [
        [{ org: "acme" }, {}],
        [{ repo: "acme/web" }, {}],
        [{}, HEADER],
      ] as const) {
        const answered = await ask(settingsOf(query), headers);
        expect(answered.status).toBe(status);
        expect(answered.reached.includes(FIRST)).toBe(status === 200);
      }
    }
  });

  it("never pairs one answer's role with another's ID", async () => {
    // Each answer is out of the cache by the next question, and names another account.
    afterMembership = () => {
      now += 61_000;
      orgs = { acme: { id: 9002 } };
    };
    for (const route of [...byOrg, ...byRepo]) {
      orgs = { acme: { id: 5001 } };
      const refused = await ask(route);
      expect([403, 404], route[0]).toContain(refused.status);
      expect(refused.reached.filter((name) => name !== "list")).toEqual([]);
    }
  });

  it("never becomes the deployment's own settings for an owner of an allowed org", async () => {
    for (const acme of [{ acme: { id: 9002 } }, {}]) {
      orgs = { operator: { id: 1 }, ...acme };
      for (const route of byRepo.slice(0, 3)) {
        expect(await ask(route)).toMatchObject({ status: 403, reached: ["list"] });
      }
    }
  });
});

describe("the ack commands suggested (NIC-2509)", () => {
  it("tells the CLI there are several tenants, only where there are", async () => {
    const list: Route = ["findings", "GET", "/api/findings", PR];
    expect(JSON.parse((await ask(list)).body)).toMatchObject({ findings: [], multiTenant: true });
    const one = await ask(list, {}, single);
    expect(one.status).toBe(200);
    expect(JSON.parse(one.body)).not.toHaveProperty("multiTenant");
  });

  it("names the organization when the pull request's author can't decline", async () => {
    const target = {
      ...(await storesOf(FIRST).store?.answerTarget(FINDING)),
      severity: "blocking",
      prAuthor: "Someone",
    };
    const store = { answerTarget: async () => target } as unknown as AnswerDeps["store"];
    const asker = { login: "someone", access: async () => "write" as const };
    for (const [multiTenant, command] of [
      [true, `ack ${FINDING} declined --reason "…" --org acme\``],
      [false, `ack ${FINDING} declined --reason "…"\``],
    ] as const) {
      const refused = await answerFinding(
        { store, multiTenant, log: () => undefined, now: () => new Date() },
        asker,
        FINDING,
        JSON.stringify({ outcome: "declined", reason: "fine" }),
      );
      expect(refused.status).toBe(403);
      expect((JSON.parse(refused.body) as { error: string }).error).toContain(command);
    }
  });
});

describe("an answer to a finding, by organization (NIC-2498)", () => {
  const ackOf = (query: Record<string, string>): Route => [
    "ack",
    "POST",
    `/api/findings/${FINDING}/ack`,
    query,
  ];
  const second = () =>
    tenant({ tenantId: SECOND, githubInstallationId: 72, githubAccountId: 5002, login: "beta" });

  it("answers the finding of the organization it names, and no other's", async () => {
    tenants = [tenant(), second()];
    orgs = { acme: { id: 5001 }, beta: { id: 5002 } };
    // As a member: the role in the organization isn't what lets a person answer.
    for (const role of ["admin", "member"]) {
      orgs.acme = { id: 5001, role };
      expect(await ask(ackOf({ org: "Acme" }))).toMatchObject({
        status: 200,
        reached: ["list", FIRST],
      });
    }
    // An owner of both, and still the finding isn't this one's.
    expect(await ask(ackOf({ org: "beta" }))).toMatchObject({
      status: 404,
      body: JSON.stringify({ error: "no such finding" }),
      reached: ["list"],
    });
  });

  it("still needs write access to the finding's repository", async () => {
    const reading: DashboardDeps = {
      ...deps,
      github: { ...github, repoAccess: async () => "read" },
    };
    const refused = await ask(ackOf({ org: "acme" }), {}, reading);
    expect(refused).toMatchObject({ status: 403, reached: ["list"] });
    expect(refused.body).toContain("needs write access on acme/web");
  });

  it("refuses someone with no role there before reading the tenants", async () => {
    orgs = {};
    const refused = await ask(ackOf({ org: "acme" }));
    expect(refused).toMatchObject({ status: 403, reached: [] });
    expect(refused.body).toContain("only a member of the organization may answer its findings");
    expect(await ask(ackOf({ org: "nobody" }))).toMatchObject({
      status: 403,
      body: refused.body,
      reached: [],
    });
  });

  it("refuses a header or repository of another organization, and what isn't a login", async () => {
    tenants = [tenant(), second()];
    orgs = { acme: { id: 5001 }, beta: { id: 5002 } };
    const forbidden = { status: 403, body: JSON.stringify({ error: "forbidden tenant" }) };
    expect(await ask(ackOf({ org: "acme" }), { [TENANT_HEADER]: SECOND })).toMatchObject(forbidden);
    expect(await ask(ackOf({ org: "acme", repo: "beta/web" }))).toMatchObject(forbidden);
    for (const org of ["", "a/b"]) {
      expect(await ask(ackOf({ org }))).toMatchObject({ status: 400, calls: ["/user"] });
    }
  });

  it("asks for the organization when nothing names one", async () => {
    const refused = await ask(ackOf({}));
    expect(refused).toMatchObject({ status: 400 });
    expect(refused.body).toContain("name yours with --org <login>");
  });

  it("isn't taken on a single-tenant deployment", async () => {
    const refused = await ask(ackOf({ org: "acme" }), {}, single);
    expect(refused).toMatchObject({ status: 400, reached: [], calls: ["/user"] });
    expect(refused.body).toContain("leave out --org");
  });

  it("is nothing to the other requests, which name a repository", async () => {
    for (const [name, method, path] of byRepo.slice(3, 6)) {
      const route: Route = [name, method, path, { ...PR, org: "nobody" }];
      expect((await ask(route)).status, name).toBe(200);
      expect((await ask(route, {}, single)).status, name).toBe(200);
    }
  });
});

describe("a repository whose owner isn't a tenant (NIC-2498)", () => {
  /** The operator's own organization, allowed on the deployment, and the caller its owner. */
  const own = byRepo.map(([name, method, path, query]): Route => [
    name,
    method,
    path,
    { ...query, repo: "operator/web" },
  ]);
  /** The deployment has the finding too, as one from before it had tenants. */
  const kept: DashboardDeps = {
    ...deps,
    store: {
      ...deps.store,
      answerTarget: async (id) => {
        const target = await storesOf(FIRST).store?.answerTarget(id);
        return target === undefined ? undefined : { ...target, repo: "operator/web" };
      },
    },
  };

  it.each(own)("never gives the deployment's own data: %s", async (...route) => {
    orgs = { operator: { id: 1 } };
    const refused = await ask(route, {}, kept);
    expect([403, 404]).toContain(refused.status);
    expect(refused.reached).toEqual(["list"]);
    // One answer: the same to its owner and a stranger, and with it a tenant or not.
    orgs = {};
    expect(await ask(route, {}, kept)).toEqual(refused);
    tenants = [tenant({ login: "operator", githubAccountId: 1 })];
    expect(await ask(route, {}, kept)).toEqual(refused);
  });
});

describe("a sign-in's tenants", () => {
  it("are the accounts with their IDs", async () => {
    expect(await signIn()).toEqual([{ id: FIRST, l: "acme", r: "owner" }]);
    orgs = { acme: { id: 5001, role: "member" } };
    expect(await signIn()).toEqual([{ id: FIRST, l: "acme", r: "member" }]);
  });

  it("are asked for by the installation's login now", async () => {
    installations = [{ id: 71, account: { login: "Acme-New" } }];
    orgs = { "acme-new": { id: 5001 } };
    expect(await signIn()).toEqual([{ id: FIRST, l: "acme-new", r: "owner" }]);
    // A role in the account that has the stored login is no role in this one.
    orgs = { acme: { id: 9002 } };
    expect(await signIn()).toEqual([]);
  });

  it("need GitHub's ID and the stored one to be the same", async () => {
    for (const id of [9002, undefined, "5001"]) {
      orgs = { acme: { id } };
      expect(await signIn()).toEqual([]);
    }
    orgs = { acme: { id: 5001 } };
    tenants = [tenant({ githubAccountId: null })];
    expect(await signIn()).toEqual([]);
    expect(logged).toContainEqual({
      message: "tenant refused: no GitHub account ID is stored for it",
      fields: { tenantId: FIRST },
    });
  });

  it("are each account's own when two have one login", async () => {
    tenants = [
      tenant(),
      tenant({ tenantId: SECOND, githubInstallationId: 72, githubAccountId: 9002 }),
    ];
    installations = [
      { id: 71, account: { login: "acme-new" } },
      { id: 72, account: { login: "acme" } },
    ];
    orgs = { acme: { id: 9002 } };
    expect(await signIn()).toEqual([{ id: SECOND, l: "acme", r: "owner" }]);
    orgs = { "acme-new": { id: 5001 } };
    expect(await signIn()).toEqual([{ id: FIRST, l: "acme-new", r: "owner" }]);
  });

  it("include a personal account only by its own ID", async () => {
    orgs = {};
    person = { login: "Acme", id: 5001 };
    expect(await signIn()).toEqual([{ id: FIRST, l: "acme", r: "owner" }]);
    person = { login: "Acme", id: 9002 };
    expect(await signIn()).toEqual([]);
  });
});

describe("a single-tenant deployment", () => {
  it("asks GitHub what it did before, and needs no account ID", async () => {
    const MEMBERSHIP = "/user/memberships/orgs/acme";
    const expected: Record<string, string[]> = {
      settings: ["/user", MEMBERSHIP],
      "a settings change": ["/user", MEMBERSHIP, "/user"],
      "a settings removal": ["/user", MEMBERSHIP, "/user"],
      findings: ["/user", MEMBERSHIP, "/repos/acme/web", "/repos/acme/web/pulls/1"],
      runs: ["/user", MEMBERSHIP, "/repos/acme/web"],
      "verify-plan": [
        "/user",
        MEMBERSHIP,
        "/repos/acme/web",
        "/repos/acme/web/pulls/1",
        `/repos/acme/web/compare/${SHA}...${SHA}`,
        "/repos/acme/web/contents/.lgtmoose.yaml",
      ],
    };
    person = { login: "kim", id: undefined };
    orgs = { acme: { id: undefined } };
    for (const route of byRepo.filter(([name]) => name !== "ack")) {
      const answered = await ask(route, {}, single);
      expect(answered.status, route[0]).toBe(200);
      expect(answered.reached).toContain("deployment");
      expect(answered.calls, route[0]).toEqual(expected[route[0]]);
    }
  });
});
