import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { VERIFY_PLAN_KEY_PATTERN } from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  findingEvents,
  findings,
  providerUsage,
  pullRequests,
  reviewRuns,
  withTenant,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { headKeys } from "@lgtmoose/pipeline";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleFindingStore, drizzleRunStore } from "./aws.js";
import { CALLBACK_PATH, handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { TOKEN_HEADER, clearTokenCache } from "./dashboard-findings.js";
import { DashboardGitHubError, type DashboardGitHub, type RepoAccess } from "./dashboard-github.js";
import { SESSION_COOKIE, SIGN_IN_COOKIE, type DashboardRequest } from "./dashboard-http.js";
import { AnswerRefusedError, drizzleDashboardStore } from "./dashboard-store.js";
import { learnFromAnswers } from "./finding-answers.js";
import { drizzleAnswerLearningStore } from "./outcome-learning-aws.js";
import { SKIPPED_UNREAD } from "./skipped-unread.js";

/**
 * Listing a PR's findings and answering them (NIC-1140), against the real Postgres stores: with
 * the CLI's GitHub token, and with the dashboard's session.
 */

const ORIGIN = "https://d123.cloudfront.net";
const NOW = new Date("2026-11-23T10:00:00Z");
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const learnings = drizzleLearningStore(db);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const WRITER = "ghp_writer_token_aaaaaaaaaaaa";
const READER = "ghp_reader_token_bbbbbbbbbbbb";
const AUTHOR = "ghp_author_token_cccccccccccc";
const STRANGER = "ghp_stranger_token_dddddddddd";
/** The person may write, but the token can't: a fine-grained or scopeless token. */
const LIMITED = "github_pat_limited_ffffffffff";
const SSO = "ghp_sso_token_gggggggggggggggg";
const FORBIDDEN = "ghp_forbidden_token_hhhhhhhhhh";
const DOWN = "ghp_down_token_iiiiiiiiiiiiiiii";
const LIMITED_RATE = "ghp_rate_token_jjjjjjjjjjjjjjj";
/** Someone outside the org: GitHub shows them `pull` on a public repository. */
const OUTSIDER = "ghp_outsider_token_kkkkkkkkkkk";
/** A classic token without read:org: its membership can't be read. */
const NO_READ_ORG = "ghp_no_read_org_mmmmmmmmmmmm";
/** The repository was renamed: GitHub redirects. */
const MOVED = "ghp_moved_token_nnnnnnnnnnnnnn";

const people: Record<string, { login: string; access: RepoAccess }> = {
  [WRITER]: { login: "Carol", access: "write" },
  [READER]: { login: "Dan", access: "read" },
  [AUTHOR]: { login: "bob", access: "write" },
  [STRANGER]: { login: "Eve", access: "none" },
  [LIMITED]: { login: "Fay", access: "token-read-only" },
  [SSO]: { login: "Gus", access: "write" },
  [FORBIDDEN]: { login: "Hal", access: "write" },
  [DOWN]: { login: "Ivy", access: "write" },
  [LIMITED_RATE]: { login: "Jo", access: "write" },
  [OUTSIDER]: { login: "Kim", access: "read" },
  [NO_READ_ORG]: { login: "Lee", access: "write" },
  [MOVED]: { login: "Max", access: "write" },
  // The dashboard session's own sign-in token.
  gho_user: { login: "Alice", access: "write" },
};

const lookups: string[] = [];

/** acme/api#232 on GitHub now, for `decline.blocking_by` (NIC-1203), and what was read. */
function freshRepo() {
  return {
    baseRef: "main",
    defaultBranch: "main",
    /** The config at each branch's tip, by branch. */
    configs: {} as Record<string, string | undefined>,
    /** The config at tags, by name: what reading by the bare name could give instead. */
    tags: {} as Record<string, string | undefined>,
    /** A status GitHub answers the config read with, when it refuses it. */
    configRefused: undefined as number | undefined,
    /** The PR's head on GitHub now (NIC-1244), and a status GitHub refuses reading it with. */
    head: "c".repeat(40),
    headRefused: undefined as number | undefined,
    /** What else a refusal of the head carries. */
    headRefusal: {} as { sso?: boolean; rateLimited?: boolean; githubMessage?: string },
    prState: "open" as "open" | "closed" | "merged",
    reads: [] as string[],
  };
}

/** Each branch's tip, as `git/ref/heads/<branch>` resolves it. */
const TIPS: Record<string, string> = {
  main: "1".repeat(40),
  trunk: "2".repeat(40),
  mine: "3".repeat(40),
};
const repoState = freshRepo();

const github: DashboardGitHub = {
  exchangeCode: async () => ({ token: "gho_user", expiresInSeconds: 28_800 }),
  async login(token) {
    lookups.push(`login:${token}`);
    const person = people[token];
    if (person === undefined) throw new DashboardGitHubError("reading the signed-in user", 401);
    return person.login;
  },
  async identity(token) {
    const person = people[token];
    if (person === undefined) throw new DashboardGitHubError("reading the signed-in user", 401);
    return { login: person.login, id: 7 };
  },
  orgRole: async (_token, org) => (org === "acme" ? "member" : "none"),
  accountRole: async () => {
    throw new Error("only a deployment with several tenants asks this");
  },
  tokenAccount: async () => {
    throw new Error("only a deployment with several tenants asks this");
  },
  async membership(token, org) {
    lookups.push(`member:${token}:${org}`);
    if (token === NO_READ_ORG) return "unreadable";
    return org === "acme" && token !== OUTSIDER ? "member" : "none";
  },
  visibleRepos: async () => ({ repos: ["acme/api", "acme/web"], writeRepos: ["acme/api"] }),
  async repoAccess(token, repo) {
    lookups.push(`access:${token}:${repo}`);
    if (token === SSO) throw new DashboardGitHubError("reading a repository", 403, true);
    if (token === FORBIDDEN) {
      throw new DashboardGitHubError("reading a repository", 403, false, false, {
        githubMessage:
          "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled",
      });
    }
    if (token === DOWN) throw new DashboardGitHubError("reading a repository", 0);
    if (token === MOVED) throw new DashboardGitHubError("reading a repository", 301);
    if (token === LIMITED_RATE) {
      throw new DashboardGitHubError("reading a repository", 403, false, true);
    }
    return repo === "acme/api" ? (people[token]?.access ?? "none") : "none";
  },
  async pullBase(token, repo, number) {
    repoState.reads.push(`pull:${token}:${repo}#${number}`);
    return { baseRef: repoState.baseRef, defaultBranch: repoState.defaultBranch };
  },
  async pullHead(token, repo, number) {
    repoState.reads.push(`head:${token}:${repo}#${number}`);
    if (repoState.headRefused !== undefined) {
      const { sso, rateLimited, ...details } = repoState.headRefusal;
      throw new DashboardGitHubError(
        "reading a pull request",
        repoState.headRefused,
        sso,
        rateLimited,
        details,
      );
    }
    return { headSha: repoState.head, state: repoState.prState };
  },
  async branchTip(token, _repo, branch) {
    repoState.reads.push(`tip:${token}:${branch}`);
    const tip = TIPS[branch];
    if (tip === undefined) throw new DashboardGitHubError("reading the default branch", 404);
    return tip;
  },
  async configAt(token, _repo, ref) {
    if (repoState.configRefused !== undefined) {
      throw new DashboardGitHubError("reading the repo config", repoState.configRefused);
    }
    const branch = Object.keys(TIPS).find((name) => TIPS[name] === ref);
    repoState.reads.push(`config:${token}:${branch ?? `by name ${ref}`}`);
    // By the bare name, GitHub could give a tag's commit instead of the branch's.
    return branch === undefined ? repoState.tags[ref] : repoState.configs[branch];
  },
};

const logged: { message: string; fields?: Record<string, unknown> }[] = [];

const deps: DashboardDeps = {
  store: drizzleDashboardStore(db),
  learnings,
  feedbackReport: async () => undefined,
  github,
  oauthClient: async () => ({ clientId: "c", clientSecret: "s" }),
  signingKey: async () => Buffer.from("k".repeat(64)),
  origin: async () => ORIGIN,
  allowedOrgs: ["acme"],
  now: () => now,
  log: (message, fields) => logged.push({ message, ...(fields === undefined ? {} : { fields }) }),
};

function request(
  method: string,
  path: string,
  options: Partial<Omit<DashboardRequest, "method" | "path">> = {},
): DashboardRequest {
  return { method, path, query: {}, headers: {}, cookies: {}, ...options };
}

const withToken = (token: string, options: Partial<DashboardRequest> = {}) => ({
  ...options,
  headers: { [TOKEN_HEADER]: token, ...options.headers },
});

const ack = (id: string, token: string, body: unknown) =>
  handleDashboardRequest(
    deps,
    request("POST", `/api/findings/${id}/ack`, withToken(token, { body: JSON.stringify(body) })),
  );

let pullId = "";

async function finding(values: Partial<typeof findings.$inferInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(findings)
    .values({
      pullRequestId: pullId,
      fingerprint: `fp:${Math.random()}`,
      ruleCategory: "correctness",
      severity: "should_fix",
      title: "Quantity drops the note",
      body: "The merge loses the note.",
      path: "src/cart.ts",
      line: 4,
      side: "RIGHT",
      raisedAtSha: "a".repeat(40),
      ...values,
    })
    .returning({ id: findings.id });
  return row?.id ?? "";
}

let now = NOW;

beforeEach(async () => {
  now = NOW;
  clearTokenCache();
  lookups.length = 0;
  logged.length = 0;
  await db.delete(pullRequests);
  Object.assign(repoState, freshRepo());
  const [pull] = await db
    .insert(pullRequests)
    .values({
      installationId: 1,
      repo: "acme/api",
      number: 232,
      author: "bob",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    })
    .returning({ id: pullRequests.id });
  pullId = pull?.id ?? "";
});

describe("the head's verification plan with a token (NIC-1284)", () => {
  const HEAD = "c".repeat(40);
  const BASE = "b".repeat(40);
  const MERGE_BASE = "a".repeat(40);
  const plan = {
    scenarios: [
      {
        goal: "Saving keeps the note",
        steps: ["Change the quantity of a line with a note"],
        expected: "The note is still there",
      },
    ],
  };
  /** The repo config at the PR's base, and what was read. */
  let config: string | undefined;
  let stored: Map<string, string>;
  let reads: string[];

  function planDeps(): DashboardDeps {
    return {
      ...deps,
      github: {
        ...github,
        async pullCommits(token, repo, number) {
          reads.push(`pull:${token}:${repo}#${number}`);
          return { headSha: HEAD, baseSha: BASE, mergeBase: MERGE_BASE };
        },
        async configAt(token, _repo, sha) {
          reads.push(`config:${token}:${sha}`);
          return config;
        },
      },
      async verifyPlan(key) {
        reads.push(`plan:${key}`);
        return stored.get(key);
      },
    };
  }

  const ask = (token: string, query: Record<string, string>, using = planDeps()) =>
    handleDashboardRequest(using, request("GET", "/api/verify-plan", withToken(token, { query })));
  const key = headKeys("acme/api", 232, HEAD).verifyPlan;

  beforeEach(() => {
    config = "verify_plan:\n  enabled: true\n";
    stored = new Map();
    reads = [];
  });

  it("gives the plan stored for the PR's head on GitHub now, opted in at its base", async () => {
    stored.set(key, JSON.stringify({ version: 1, plan }));
    const reply = await ask(READER, { repo: "acme/api", pr: "232" });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ headSha: HEAD, plan });
    expect(reads).toEqual([
      `pull:${READER}:acme/api#232`,
      `config:${READER}:${BASE}`,
      `plan:${key}`,
    ]);
  });

  it("gives null when the head has no plan yet, or one that doesn't validate", async () => {
    expect(JSON.parse((await ask(READER, { repo: "acme/api", pr: "232" })).body)).toEqual({
      headSha: HEAD,
      plan: null,
    });
    stored.set(key, JSON.stringify({ version: 1, plan: { scenarios: [{ goal: "no steps" }] } }));
    expect(JSON.parse((await ask(READER, { repo: "acme/api", pr: "232" })).body)).toMatchObject({
      plan: null,
    });
  });

  it("gives the plan only for the diff the PR has now (NIC-2369)", async () => {
    for (const [mergeBase, given] of [
      [MERGE_BASE, plan],
      ["d".repeat(40), null],
    ] as const) {
      stored.set(key, JSON.stringify({ version: 1, mergeBase, plan }));
      const reply = await ask(READER, { repo: "acme/api", pr: "232" });
      expect(JSON.parse(reply.body)).toEqual({ headSha: HEAD, plan: given });
    }
  });

  it("refuses a repo that hasn't opted in, or whose config is invalid, without reading a plan", async () => {
    stored.set(key, JSON.stringify({ version: 1, plan }));
    for (const text of [undefined, "verify_plan:\n  enabled: false\n"]) {
      config = text;
      const reply = await ask(READER, { repo: "acme/api", pr: "232" });
      expect(reply.status).toBe(409);
      expect(JSON.parse(reply.body).error).toContain("Verification plans are off");
    }
    config = "verify_plan:\n  enabled: maybe\n";
    const invalid = await ask(READER, { repo: "acme/api", pr: "232" });
    expect(invalid.status).toBe(409);
    expect(JSON.parse(invalid.body).error).toContain("invalid");
    expect(reads.filter((read) => read.startsWith("plan:"))).toEqual([]);
  });

  it("checks the asker's access as the findings list does, before reading anything", async () => {
    stored.set(key, JSON.stringify({ version: 1, plan }));
    expect((await ask(STRANGER, { repo: "acme/api", pr: "232" })).status).toBe(404);
    expect((await ask(OUTSIDER, { repo: "acme/api", pr: "232" })).status).toBe(404);
    expect((await ask(NO_READ_ORG, { repo: "acme/api", pr: "232" })).status).toBe(403);
    expect((await ask(READER, { repo: "other/api", pr: "232" })).status).toBe(404);
    expect((await ask(READER, { repo: "acme/api" })).status).toBe(400);
    expect((await ask("not a token", { repo: "acme/api", pr: "232" })).status).toBe(401);
    expect(reads).toEqual([]);
    // Without a token, it's not a session route either.
    const session = await handleDashboardRequest(
      planDeps(),
      request("GET", "/api/verify-plan", { query: { repo: "acme/api", pr: "232" } }),
    );
    expect(session.status).toBe(401);
    expect(reads).toEqual([]);
  });

  it("reads keys the dashboard's IAM grant covers (VERIFY_PLAN_KEY_PATTERN)", () => {
    const escaped = VERIFY_PLAN_KEY_PATTERN.split("*").map((part) =>
      part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    expect(key).toMatch(new RegExp(`^${escaped.join(".+")}$`));
  });

  it("says so where the dashboard can't read plans", async () => {
    const without = planDeps();
    delete without.verifyPlan;
    const reply = await ask(READER, { repo: "acme/api", pr: "232" }, without);
    expect(reply.status).toBe(501);
  });
});

describe("a PR's decision and runs with a token (NIC-1145)", () => {
  const runs = drizzleRunStore(db);

  async function decidedRun(
    arn: string,
    headSha: string,
    decision: { outcome: "approve" | "request_changes" | "comment" | "skipped"; blocking: number },
    eventAt: Date,
  ): Promise<string> {
    const run = await runs.startRun({
      installationId: 1,
      repo: "acme/api",
      number: 232,
      author: "bob",
      headSha,
      baseSha: "b".repeat(40),
      executionArn: arn,
      eventAt,
    });
    await runs.succeedRun(run.runId, {
      filesDone: 1,
      costUsd: 0.25,
      headSha,
      statusLabel: undefined,
      summaryCommentId: undefined,
      decision: {
        outcome: decision.outcome,
        counts: { blocking: decision.blocking, should_fix: 1, nit: 0 },
        holds: decision.outcome === "comment" ? ["incomplete"] : [],
      },
    });
    return run.runId;
  }

  const get = (path: string, token: string, query: Record<string, string>) =>
    handleDashboardRequest(deps, request("GET", path, withToken(token, { query })));

  it("gives the findings with the PR's latest decision, or null before there is one", async () => {
    await finding();
    const before = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
    expect(JSON.parse(before.body)).toMatchObject({ decision: null });

    await decidedRun("arn:d:1", "c".repeat(40), { outcome: "request_changes", blocking: 2 }, NOW);
    const newest = await decidedRun(
      "arn:d:2",
      "d".repeat(40),
      { outcome: "comment", blocking: 0 },
      new Date(NOW.getTime() + 60_000),
    );
    const after = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body)).toMatchObject({
      decision: {
        runId: newest,
        headSha: "d".repeat(40),
        decision: "comment",
        blocking: 0,
        shouldFix: 1,
        nits: 0,
        shadow: true,
        holds: ["incomplete"],
      },
    });
  });

  it("gives a decision that waits for a person's approval, with its hold (NIC-1983)", async () => {
    const id = await decidedRun(
      "arn:p:1",
      "c".repeat(40),
      { outcome: "comment", blocking: 0 },
      NOW,
    );
    await db
      .update(reviewRuns)
      .set({ decisionHolds: ["human_approval_required"] })
      .where(eq(reviewRuns.id, id));
    const reply = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
    expect(JSON.parse(reply.body)).toMatchObject({
      decision: { runId: id, holds: ["human_approval_required"] },
    });
  });

  it("gives the PR's head on GitHub now, read with the person's token (NIC-1244)", async () => {
    await decidedRun("arn:h:1", "c".repeat(40), { outcome: "approve", blocking: 0 }, NOW);
    const ask = async () =>
      JSON.parse((await get("/api/findings", READER, { repo: "acme/api", pr: "232" })).body) as {
        headSha?: string;
        decision: { headSha: string };
      };
    expect(await ask()).toMatchObject({
      headSha: "c".repeat(40),
      decision: { headSha: "c".repeat(40) },
    });
    expect(repoState.reads).toContain(`head:${READER}:acme/api#232`);

    // Pushed, and no webhook has reached LGTMoose yet: GitHub's head, not the one it recorded.
    repoState.head = "e".repeat(40);
    expect(await ask()).toMatchObject({
      headSha: "e".repeat(40),
      decision: { headSha: "c".repeat(40) },
    });

    // GitHub can't give it: left out, saying why, and the findings still listed.
    for (const [status, prState] of [
      [404, "not_found"],
      [0, "unreadable"],
      [403, "unreadable"],
      [429, "unreadable"],
      [502, "unreadable"],
    ] as const) {
      repoState.headRefused = status;
      const refused = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
      expect(refused.status).toBe(200);
      expect(JSON.parse(refused.body)).not.toHaveProperty("headSha");
      expect(JSON.parse(refused.body)).toHaveProperty("decision");
      expect(JSON.parse(refused.body)).toMatchObject({ prState });
    }
  });

  it("says a token may not read pull requests only when that's GitHub's reason", async () => {
    const githubMessage = "Resource not accessible by personal access token";
    const ip = "the `acme` organization has an IP allow list enabled";
    for (const [status, refusal, prState] of [
      [403, { githubMessage }, "no_permission"],
      [403, { githubMessage: "Resource not accessible by integration" }, "no_permission"],
      [403, { githubMessage, rateLimited: true }, "unreadable"],
      [403, { githubMessage, sso: true }, "unreadable"],
      [403, { githubMessage: ip }, "unreadable"],
      [403, {}, "unreadable"],
      [502, { githubMessage }, "unreadable"],
    ] as const) {
      repoState.headRefused = status;
      repoState.headRefusal = refusal;
      const reply = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
      const body = JSON.parse(reply.body) as object;
      expect(body).toMatchObject({ prState });
      expect(body).not.toHaveProperty("headSha");
      // GitHub's own words aren't passed on.
      expect(reply.body).not.toMatch(/not accessible|allow list/);
    }
  });

  it("says whether the PR is open, closed or merged, from the one read of it", async () => {
    for (const prState of ["open", "closed", "merged"] as const) {
      repoState.prState = prState;
      repoState.reads.length = 0;
      const reply = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
      expect(JSON.parse(reply.body)).toMatchObject({ headSha: repoState.head, prState });
      expect(repoState.reads).toEqual([`head:${READER}:acme/api#232`]);
    }
  });

  it("never asks GitHub about a PR of a repository the person can't see", async () => {
    repoState.reads.length = 0;
    repoState.headRefused = 404;
    const hidden = await get("/api/findings", READER, { repo: "acme/secret", pr: "232" });
    expect(hidden.status).toBe(404);
    expect(JSON.parse(hidden.body)).not.toHaveProperty("prState");
    expect(repoState.reads).toEqual([]);
  });

  it("gives no head when the GitHub port can't read one (NIC-1244)", async () => {
    await decidedRun("arn:h:2", "c".repeat(40), { outcome: "approve", blocking: 0 }, NOW);
    const withoutHead: DashboardGitHub = { ...github };
    delete withoutHead.pullHead;
    const reply = await handleDashboardRequest(
      { ...deps, github: withoutHead },
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(JSON.parse(reply.body)).not.toHaveProperty("headSha");
    expect(JSON.parse(reply.body)).not.toHaveProperty("prState");
  });

  it("lists the PR's runs, newest first, each with what it decided", async () => {
    const first = await decidedRun(
      "arn:r:1",
      "c".repeat(40),
      { outcome: "request_changes", blocking: 1 },
      NOW,
    );
    const second = await decidedRun(
      "arn:r:2",
      "d".repeat(40),
      { outcome: "approve", blocking: 0 },
      new Date(NOW.getTime() + 60_000),
    );
    const response = await get("/api/runs", READER, { repo: "acme/api", pr: "232" });
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as { runs: { id: string; decision?: string }[] };
    expect(body.runs.map((run) => run.id)).toEqual([second, first]);
    expect(body.runs[0]).toMatchObject({ decision: "approve", blocking: 0, shadow: true });
    expect(body.runs[1]).toMatchObject({ decision: "request_changes", blocking: 1 });
    // A run that decided nothing has no mode either: its column's default isn't one it recorded.
    const covered = await runs.startRun({
      installationId: 1,
      repo: "acme/api",
      number: 232,
      author: "bob",
      headSha: "e".repeat(40),
      baseSha: "b".repeat(40),
      executionArn: "arn:r:3",
      eventAt: new Date(NOW.getTime() + 120_000),
    });
    await runs.coverRun(covered.runId, { filesDone: 0, costUsd: undefined });
    const again = JSON.parse(
      (await get("/api/runs", READER, { repo: "acme/api", pr: "232" })).body,
    ) as { runs: Record<string, unknown>[] };
    expect(again.runs[0]).toMatchObject({ id: covered.runId, status: "covered" });
    expect(again.runs[0]).not.toHaveProperty("decision");
    expect(again.runs[0]).not.toHaveProperty("shadow");
  });

  it("never names the author's personal providers to a token (NIC-1335)", async () => {
    const run = await decidedRun(
      "arn:p:1",
      "c".repeat(40),
      { outcome: "approve", blocking: 0 },
      NOW,
    );
    await db.insert(providerUsage).values([
      { runId: run, providerId: "claude-personal", personId: 7, role: "reviewer" },
      { runId: run, providerId: "bedrock", role: "reviewer" },
    ]);
    const response = await get("/api/runs", READER, { repo: "acme/api", pr: "232" });
    const body = JSON.parse(response.body) as { runs: Record<string, unknown>[] };
    // A token can't show it's an org owner or the author: only that the author's credential ran it.
    expect(body.runs[0]).toMatchObject({
      id: run,
      providers: ["bedrock"],
      personalProviders: [],
      authorCredential: true,
    });
    expect(body.runs[0]).not.toHaveProperty("authorIds");
    expect(response.body).not.toContain("claude-personal");
  });

  it("knows no decision when the newest one isn't readable, and shows no counts for it", async () => {
    await decidedRun("arn:u:1", "c".repeat(40), { outcome: "approve", blocking: 0 }, NOW);
    const newest = await decidedRun(
      "arn:u:2",
      "d".repeat(40),
      { outcome: "request_changes", blocking: 3 },
      new Date(NOW.getTime() + 60_000),
    );
    // A stored value no version writes: not a decision we can show, so the older one isn't either.
    await db.update(reviewRuns).set({ decision: "merge" }).where(eq(reviewRuns.id, newest));
    const findings = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
    // Recorded, but not a decision this version can read: left out, not "none recorded".
    expect(JSON.parse(findings.body)).not.toHaveProperty("decision");
    const listed = JSON.parse(
      (await get("/api/runs", READER, { repo: "acme/api", pr: "232" })).body,
    ) as { runs: Record<string, unknown>[] };
    expect(listed.runs[0]).toMatchObject({ id: newest });
    for (const key of ["decision", "blocking", "shouldFix", "nits", "shadow"]) {
      expect(listed.runs[0]).not.toHaveProperty(key);
    }
    expect(listed.runs[1]).toMatchObject({ decision: "approve", blocking: 0 });
  });

  it("passes over a skipped run: its head moved, so it decided nothing about the PR", async () => {
    const decided = await decidedRun(
      "arn:s:1",
      "c".repeat(40),
      { outcome: "request_changes", blocking: 1 },
      NOW,
    );
    const skipped = await decidedRun(
      "arn:s:2",
      "d".repeat(40),
      { outcome: "skipped", blocking: 1 },
      new Date(NOW.getTime() + 60_000),
    );
    // A skipped run posts a COMMENT, as it always has: still not the PR's decision.
    await db.update(reviewRuns).set({ reviewEvent: "COMMENT" }).where(eq(reviewRuns.id, skipped));
    const body = JSON.parse(
      (await get("/api/findings", READER, { repo: "acme/api", pr: "232" })).body,
    ) as { decision: Record<string, unknown> };
    expect(body.decision).toMatchObject({ runId: decided, decision: "request_changes" });
    // Listed, it shows no decision.
    const runs = JSON.parse(
      (await get("/api/runs", READER, { repo: "acme/api", pr: "232" })).body,
    ) as { runs: Record<string, unknown>[] };
    expect(runs.runs[0]).toMatchObject({ id: skipped });
    expect(runs.runs[0]).not.toHaveProperty("decision");
  });

  it("knows no decision when the newest run wrote the PR's state without one", async () => {
    await decidedRun("arn:p:1", "c".repeat(40), { outcome: "approve", blocking: 0 }, NOW);
    // Older code finished this one during a deploy: it posted a review, and recorded no decision.
    const older = await decidedRun(
      "arn:p:2",
      "d".repeat(40),
      { outcome: "comment", blocking: 0 },
      new Date(NOW.getTime() + 60_000),
    );
    await db
      .update(reviewRuns)
      .set({ decision: null, decisionBlocking: null, reviewEvent: "COMMENT" })
      .where(eq(reviewRuns.id, older));
    const findings = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
    expect(JSON.parse(findings.body)).not.toHaveProperty("decision");
  });

  it("sends no mark of an unread file, which an older CLI would refuse (NIC-2604)", async () => {
    const run = await decidedRun(
      "arn:h:2",
      "c".repeat(40),
      { outcome: "comment", blocking: 0 },
      NOW,
    );
    await db
      .update(reviewRuns)
      .set({ decisionHolds: ["incomplete", SKIPPED_UNREAD] })
      .where(eq(reviewRuns.id, run));
    const { body } = await get("/api/findings", READER, { repo: "acme/api", pr: "232" });
    expect(JSON.parse(body)).toMatchObject({ decision: { runId: run, holds: ["incomplete"] } });
    expect(body).not.toContain(SKIPPED_UNREAD);
  });

  it("claims no reason when a stored hold isn't one it knows", async () => {
    const run = await decidedRun(
      "arn:h:1",
      "c".repeat(40),
      { outcome: "comment", blocking: 0 },
      NOW,
    );
    await db
      .update(reviewRuns)
      .set({ decisionHolds: ["incomplete", "a_hold_from_later"] })
      .where(eq(reviewRuns.id, run));
    const body = JSON.parse(
      (await get("/api/findings", READER, { repo: "acme/api", pr: "232" })).body,
    ) as { decision: Record<string, unknown> };
    expect(body.decision).toMatchObject({ runId: run, decision: "comment" });
    expect(body.decision).not.toHaveProperty("holds");
  });

  it("refuses runs as it refuses findings: a PR is needed, and outsiders see nothing", async () => {
    await decidedRun("arn:x:1", "c".repeat(40), { outcome: "approve", blocking: 0 }, NOW);
    expect((await get("/api/runs", READER, { repo: "acme/api" })).status).toBe(400);
    expect((await get("/api/runs", READER, { repo: "acme/api", pr: "2147483648" })).status).toBe(
      400,
    );
    expect((await get("/api/runs", STRANGER, { repo: "acme/api", pr: "232" })).status).toBe(404);
    expect((await get("/api/runs", OUTSIDER, { repo: "acme/api", pr: "232" })).status).toBe(404);
    expect((await get("/api/runs", NO_READ_ORG, { repo: "acme/api", pr: "232" })).status).toBe(403);
  });
});

describe("listing a PR's findings with a token", () => {
  it("lists the PR's open findings for someone who can read the repository", async () => {
    const id = await finding();
    await finding({ status: "fixed", fingerprint: "closed" });
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as { findings: { id: string }[] };
    expect(body.findings.map((f) => f.id)).toEqual([id]);
  });

  // NIC-1202: the CLI's md, text and json all read this.
  it("gives each finding's reason it can't close yet, as the last run recorded it", async () => {
    const id = await finding({
      blocker: "fix_not_reviewed",
      blockerDetail: "skipped",
      blockerSha: "c".repeat(40),
      blockerAt: NOW,
    });
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    const body = JSON.parse(response.body) as { findings: { id: string; blocker?: unknown }[] };
    expect(body.findings.find((f) => f.id === id)?.blocker).toEqual({
      reason: "fix_not_reviewed",
      detail: "skipped",
    });
  });

  it("lists ours even when other reviewers' findings fill more than the limit", async () => {
    const ours = await finding({ severity: "nit", fingerprint: "ours" });
    // 201 blocking findings from other reviewers: sorted first, they'd take every row.
    await db.insert(findings).values(
      Array.from({ length: 201 }, (_, i) => ({
        pullRequestId: pullId,
        fingerprint: `theirs:${i}`,
        source: i % 2 === 0 ? ("human" as const) : ("bot" as const),
        sourceLogin: "zed",
        ruleCategory: "correctness",
        severity: "blocking" as const,
        title: "Theirs",
        body: "Another reviewer's.",
        path: "src/cart.ts",
        line: 4,
        side: "RIGHT" as const,
        raisedAtSha: "a".repeat(40),
      })),
    );
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    const body = JSON.parse(response.body) as { findings: { id: string }[] };
    expect(body.findings.map((f) => f.id)).toEqual([ours]);
  });

  it("needs a token GitHub accepts", async () => {
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken("ghp_unknown_token_eeeeeeeeeeee", { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(response.status).toBe(401);
    const malformed = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", withToken("not a token", { query: { repo: "acme/api" } })),
    );
    expect(malformed.status).toBe(401);
  });

  it("without a token, falls back to the session, which there isn't", async () => {
    const response = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", { query: { repo: "acme/api", pr: "232" } }),
    );
    expect(response.status).toBe(401);
  });

  it("hides a repository the token can't read, or whose owner isn't allowed", async () => {
    await finding();
    const hidden = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(STRANGER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(hidden.status).toBe(404);
    const elsewhere = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(WRITER, { query: { repo: "evil/api", pr: "232" } }),
      ),
    );
    expect(elsewhere.status).toBe(404);
    // An owner outside allowedOrgs is never asked about.
    expect(lookups.some((entry) => entry.includes("evil/api"))).toBe(false);
  });

  it("needs a repository and a PR number", async () => {
    const response = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", withToken(READER, { query: { repo: "acme/api" } })),
    );
    expect(response.status).toBe(400);
  });

  it("takes a token only on the findings endpoints", async () => {
    const response = await handleDashboardRequest(
      deps,
      request("GET", "/api/me", withToken(WRITER)),
    );
    expect(response.status).toBe(404);
  });

  it("asks GitHub once per token and repository a minute, and never logs the token", async () => {
    await finding();
    for (let i = 0; i < 3; i += 1) {
      await handleDashboardRequest(
        deps,
        request(
          "GET",
          "/api/findings",
          withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
        ),
      );
    }
    expect(lookups).toEqual([
      `login:${READER}`,
      `member:${READER}:acme`,
      `access:${READER}:acme/api`,
    ]);
    expect(JSON.stringify(logged)).not.toContain(READER);
  });
});

describe("answering a finding with a token", () => {
  it("records a fix claim for the recheck without closing the finding", async () => {
    const id = await finding();
    const response = await ack(id, WRITER, { outcome: "fixed" });
    expect(response.status).toBe(200);
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect(row?.status).toBe("open");
    expect(row?.fixClaimedBy).toBe("Carol");
    // The database's time, to the millisecond, so the recheck's copy of it matches exactly.
    expect(row?.fixClaimedAt?.getUTCMilliseconds()).toBeTypeOf("number");
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(events.map((event) => [event.type, event.actorLogin])).toEqual([
      ["fix_claimed", "Carol"],
    ]);
    // The recheck sees the claim.
    const tracked = await drizzleFindingStore(db).trackedFindings(pullId);
    expect(tracked.find((record) => record.id === id)?.fixClaimedAt).toBe(
      row?.fixClaimedAt?.toISOString(),
    );
  });

  it("keeps a claim made again after the run's recheck looked, and clears the one it saw", async () => {
    const id = await finding();
    await ack(id, WRITER, { outcome: "fixed" });
    const store = drizzleFindingStore(db);
    const seen = (await store.trackedFindings(pullId))[0]?.fixClaimedAt ?? "";
    // The run saw an earlier claim: this one is newer, so it stays.
    await store.clearFixClaims?.([{ findingId: id, fixClaimedAt: "2026-11-23T09:00:00.000Z" }]);
    expect((await store.trackedFindings(pullId))[0]?.fixClaimedAt).toBe(seen);
    await store.clearFixClaims?.([{ findingId: id, fixClaimedAt: seen }]);
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect([row?.status, row?.fixClaimedAt, row?.fixClaimedBy]).toEqual(["open", null, null]);
  });

  it("marks a claim checked at a head, and a new claim clears the mark (NIC-1201)", async () => {
    const id = await finding();
    await ack(id, WRITER, { outcome: "fixed" });
    const store = drizzleFindingStore(db);
    const seen = (await store.trackedFindings(pullId))[0]?.fixClaimedAt ?? "";
    const head = "c".repeat(40);
    // Only the claim the run saw is marked.
    await store.markFixClaimsChecked?.(
      [{ findingId: id, fixClaimedAt: "2026-11-23T09:00:00.000Z" }],
      head,
    );
    expect((await store.trackedFindings(pullId))[0]?.fixClaimCheckedSha).toBeUndefined();
    await store.markFixClaimsChecked?.([{ findingId: id, fixClaimedAt: seen }], head);
    expect((await store.trackedFindings(pullId))[0]?.fixClaimCheckedSha).toBe(head);
    // Saying it again makes it a new claim, to check at this head too.
    await ack(id, WRITER, { outcome: "fixed" });
    expect((await store.trackedFindings(pullId))[0]?.fixClaimCheckedSha).toBeUndefined();
  });

  it("declines with the reason, and queues it for outcome learning", async () => {
    const id = await finding();
    const response = await ack(id, WRITER, {
      outcome: "declined",
      reason: "The note is kept upstream.",
    });
    expect(response.status).toBe(200);
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect(row?.status).toBe("declined");
    const [event] = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(event).toMatchObject({
      type: "declined",
      actor: "human",
      actorLogin: "Carol",
      reason: "The note is kept upstream.",
      learnPending: true,
    });
    // The reason is never logged.
    expect(JSON.stringify(logged)).not.toContain("kept upstream");
    // The reconciler learns from it once, then it's read.
    const rejected: { repo: string; ids: string[] }[] = [];
    const learn = {
      store: drizzleAnswerLearningStore(db),
      rejected: async (
        _installation: number,
        repo: string,
        list: readonly { findingId: string }[],
      ) => {
        rejected.push({ repo, ids: list.map((entry) => entry.findingId) });
      },
      log: () => undefined,
    };
    expect(await learnFromAnswers(learn)).toBe(1);
    expect(await learnFromAnswers(learn)).toBe(0);
    expect(rejected).toEqual([{ repo: "acme/api", ids: [id] }]);
  });

  it("stores a decline's reason as a reply's body is: with secrets redacted", async () => {
    const id = await finding({ fingerprint: "secret" });
    const token = `ghp_${"a".repeat(36)}`;
    const answered = await ack(id, WRITER, {
      outcome: "declined",
      reason: `The test uses ${token} on purpose, password = "hunter22"`,
    });
    expect(answered.status).toBe(200);
    const [event] = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(event?.reason).not.toContain(token);
    expect(event?.reason).not.toContain("hunter22");
    expect(event?.reason).toContain("[redacted token]");
  });

  it("caps a reason redaction made longer, rather than failing the decline", async () => {
    const id = await finding({ fingerprint: "long" });
    // 90 secrets, each of which redaction lengthens: 1997 characters in, far more after.
    const reason = 'password = "hunter22" '.repeat(90) + "x".repeat(17);
    expect(reason.length).toBe(1997);
    const answered = await ack(id, WRITER, { outcome: "declined", reason });
    expect(answered.status).toBe(200);
    const [event] = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(event?.reason?.length).toBeLessThanOrEqual(2000);
    expect(event?.reason).not.toContain("hunter22");
  });

  it("takes a reason of control characters, which JSON-encoding makes six times longer", async () => {
    const id = await finding({ fingerprint: "escaped" });
    const reason = `${"\u001b".repeat(1999)}x`;
    expect(JSON.stringify({ outcome: "declined", reason }).length).toBeGreaterThan(8192);
    const answered = await ack(id, WRITER, { outcome: "declined", reason });
    expect(answered.status).toBe(200);
  });

  it("turns the database's own refusal of an answer into AnswerRefusedError", async () => {
    const id = await finding({ fingerprint: "refused" });
    await expect(deps.store.declineFinding(id, "", "a reason")).rejects.toBeInstanceOf(
      AnswerRefusedError,
    );
    await expect(deps.store.claimFix(id, "")).rejects.toThrow(/login/);
  });

  it("refuses a NUL in a reason with 400, and never puts a reason in a database error", async () => {
    const id = await finding({ fingerprint: "nul" });
    const answered = await ack(id, WRITER, { outcome: "declined", reason: "a\u0000b" });
    expect(answered.status).toBe(400);
    // Any other database failure is rethrown without the query's parameters.
    const failure = await deps.store
      .declineFinding("not-a-uuid", "secret-login", "a secret reason")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toMatch(/secret/);
    expect(JSON.stringify(failure)).not.toMatch(/secret/);
  });

  it("says a renamed or transferred repository has moved", async () => {
    const response = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", withToken(MOVED, { query: { repo: "acme/api", pr: "232" } })),
    );
    expect(response.status).toBe(404);
    expect(response.body).toContain("has moved");
  });

  it("keeps a decline pending when learning failed on it, and gives it up after five", async () => {
    const id = await finding({ fingerprint: "half" });
    await ack(id, WRITER, { outcome: "declined", reason: "nope" });
    // Learning doesn't throw: it says it failed on this finding.
    const failingOne = {
      store: drizzleAnswerLearningStore(db),
      rejected: async (_i: number, _r: string, list: readonly { findingId: string }[]) =>
        list.map((entry) => ({ findingId: entry.findingId, skipped: "failed" })),
      log: () => undefined,
    };
    expect(await learnFromAnswers(failingOne)).toBe(0);
    let [event] = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect([event?.learnPending, event?.learnAttempts]).toEqual([true, 1]);
    for (let i = 0; i < 4; i += 1) await learnFromAnswers(failingOne);
    [event] = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect([event?.learnPending, event?.learnAttempts]).toEqual([false, 5]);
  });

  it("gives up on a decline whose learning keeps failing, without holding up the rest", async () => {
    const stuck = await finding({ fingerprint: "stuck" });
    await ack(stuck, WRITER, { outcome: "declined", reason: "uninstalled" });
    const failing = {
      store: drizzleAnswerLearningStore(db),
      rejected: async () => {
        throw new Error("no installation");
      },
      log: (message: string) => logged.push({ message }),
    };
    for (let i = 0; i < 5; i += 1) expect(await learnFromAnswers(failing)).toBe(0);
    expect(logged.map((entry) => entry.message)).toContain(
      "answers given up on: outcome learning kept failing",
    );
    const [event] = await db.select().from(findingEvents).where(eq(findingEvents.findingId, stuck));
    expect([event?.learnPending, event?.learnAttempts]).toEqual([false, 5]);
    // A newer decline is read first even while an older one is still failing.
    const older = await finding({ fingerprint: "older" });
    await ack(older, WRITER, { outcome: "declined", reason: "a" });
    await learnFromAnswers(failing);
    const newer = await finding({ fingerprint: "newer" });
    await ack(newer, WRITER, { outcome: "declined", reason: "b" });
    const order = await drizzleAnswerLearningStore(db).pendingAnswers(10);
    expect(order.map((answer) => answer.findingId)).toEqual([newer, older]);
  });

  it("needs write access to answer, and a reason to decline", async () => {
    const id = await finding();
    expect((await ack(id, READER, { outcome: "fixed" })).status).toBe(403);
    expect((await ack(id, STRANGER, { outcome: "fixed" })).status).toBe(404);
    expect((await ack(id, WRITER, { outcome: "declined" })).status).toBe(400);
    expect((await ack(id, WRITER, { outcome: "declined", reason: " " })).status).toBe(400);
    expect((await ack(id, WRITER, { outcome: "resolved" })).status).toBe(400);
    const broken = await handleDashboardRequest(
      deps,
      request("POST", `/api/findings/${id}/ack`, withToken(WRITER, { body: "{" })),
    );
    expect(broken.status).toBe(400);
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect(row?.status).toBe("open");
  });

  it("won't let the PR's author decline a blocking or protected finding", async () => {
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const money = await finding({ ruleCategory: "money", fingerprint: "m" });
    const nit = await finding({ severity: "nit", fingerprint: "n" });
    const why = { outcome: "declined", reason: "fine" };
    expect((await ack(blocking, AUTHOR, why)).status).toBe(403);
    expect((await ack(money, AUTHOR, why)).status).toBe(403);
    expect((await ack(nit, AUTHOR, why)).status).toBe(200);
    // The author may still say a blocking one is fixed: only the recheck closes it.
    expect((await ack(blocking, AUTHOR, { outcome: "fixed" })).status).toBe(200);
    // Someone else with write access may decline it.
    expect((await ack(blocking, WRITER, why)).status).toBe(200);
  });

  const errorOf = (response: { body: string }) =>
    (JSON.parse(response.body) as { error: string }).error;

  it("lets an author the repository lists decline a blocking finding, not a protected one (NIC-1203)", async () => {
    repoState.configs.main = "decline:\n  blocking_by: [Bob]\n";
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const money = await finding({ severity: "blocking", ruleCategory: "money", fingerprint: "m" });
    const injected = await finding({
      severity: "blocking",
      ruleCategory: "prompt_injection",
      fingerprint: "i",
    });
    const why = { outcome: "declined", reason: "Only one maintainer here." };
    expect((await ack(blocking, AUTHOR, why)).status).toBe(200);
    const [row] = await db.select().from(findings).where(eq(findings.id, blocking));
    expect(row?.status).toBe("declined");
    // Read live with the person's own token, at the default branch by name.
    expect(repoState.reads).toEqual([
      `pull:${AUTHOR}:acme/api#232`,
      `tip:${AUTHOR}:main`,
      `config:${AUTHOR}:main`,
    ]);
    // A protected or prompt_injection finding: never the author, and no hint about the list.
    for (const id of [money, injected]) {
      const refused = await ack(id, AUTHOR, why);
      expect(refused.status).toBe(403);
      expect(errorOf(refused)).toContain("protected");
      expect(errorOf(refused)).not.toContain("decline.blocking_by");
    }
  });

  it("refuses an unlisted author, saying how to list them", async () => {
    repoState.configs.main = "decline:\n  blocking_by: [carol]\n";
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const refused = await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toContain("can also name its author in `decline.blocking_by`");
    // Someone else with write access may anyway.
    expect((await ack(blocking, WRITER, { outcome: "declined", reason: "fine" })).status).toBe(200);
  });

  it("refuses a listed author once the PR is retargeted off the default branch, live", async () => {
    repoState.configs.main = "decline:\n  blocking_by: [bob]\n";
    repoState.configs.mine = "decline:\n  blocking_by: [bob]\n";
    repoState.baseRef = "mine";
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const refused = await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toContain("only applies to pull requests based on the default branch");
    // Back on the default branch, the next answer sees it.
    repoState.baseRef = "main";
    expect((await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" })).status).toBe(200);
  });

  it("follows a renamed default branch live", async () => {
    repoState.configs.main = "decline:\n  blocking_by: []\n";
    repoState.configs.trunk = "decline:\n  blocking_by: [bob]\n";
    repoState.baseRef = "trunk";
    repoState.defaultBranch = "trunk";
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    expect((await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" })).status).toBe(200);
    expect(repoState.reads).toContain(`config:${AUTHOR}:trunk`);
  });

  it("never uses a tag named like the default branch (NIC-1203)", async () => {
    // A tag `main` points at a commit that lists Bob; the branch `main` doesn't.
    repoState.tags.main = "decline:\n  blocking_by: [bob]\n";
    repoState.configs.main = "decline:\n  blocking_by: []\n";
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const refused = await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toContain("can also name its author");
    expect(repoState.reads.filter((read) => read.startsWith("config:"))).toEqual([
      `config:${AUTHOR}:main`,
    ]);
  });

  it("says why the config couldn't be read, by GitHub's answer (NIC-1203)", async () => {
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    repoState.configRefused = 403;
    const forbidden = await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" });
    expect(forbidden.status).toBe(403);
    expect(errorOf(forbidden)).toContain("The token can't read the repository's `.lgtmoose.yaml`");
    repoState.configRefused = 502;
    const down = await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" });
    expect(down.status).toBe(503);
    expect(errorOf(down)).toContain("try again");
  });

  it("refuses on an invalid config, naming its keys", async () => {
    repoState.configs.main = 'decline:\n  blocking_by: ["not a login"]\n';
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const refused = await ack(blocking, AUTHOR, { outcome: "declined", reason: "fine" });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toContain("is invalid (`decline.blocking_by[0]`)");
  });

  it("refuses the author in the database whatever the API says, for a protected finding", async () => {
    const money = await finding({ severity: "blocking", ruleCategory: "money", fingerprint: "m" });
    const injected = await finding({
      severity: "blocking",
      ruleCategory: "prompt_injection",
      fingerprint: "i",
    });
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    // A caller passing p_author_allowed = true still can't decline a protected one.
    for (const id of [money, injected]) {
      await expect(deps.store.declineFinding(id, "bob", "a reason", true)).rejects.toBeInstanceOf(
        AnswerRefusedError,
      );
    }
    // Without the flag, not a blocking one either; with it, a blocking one.
    await expect(deps.store.declineFinding(blocking, "bob", "a reason")).rejects.toBeInstanceOf(
      AnswerRefusedError,
    );
    expect(await deps.store.declineFinding(blocking, "bob", "a reason", true)).toBe(true);
    // Someone other than the author needs no flag.
    const other = await finding({ severity: "blocking", fingerprint: "o" });
    expect(await deps.store.declineFinding(other, "carol", "a reason")).toBe(true);
  });

  it("keeps the three-argument function for one release, never letting the author decline", async () => {
    // What a dashboard still on the old code calls during a deploy.
    const blocking = await finding({ severity: "blocking", fingerprint: "b" });
    const old = (id: string, login: string) =>
      withTenant(db, DEFAULT_TENANT_ID, (tx) =>
        tx.execute(sql`select lgtmoose_decline_finding(${id}::uuid, ${login}, 'a reason') as done`),
      );
    await expect(old(blocking, "bob")).rejects.toThrow();
    const result = (await old(blocking, "carol")) as unknown as { rows: { done: unknown }[] };
    expect(result.rows[0]?.done).toBe(true);
  });

  it("answers only open or outdated findings of ours", async () => {
    const closed = await finding({ status: "fixed", fingerprint: "c" });
    const theirs = await finding({ source: "human", sourceLogin: "zed", fingerprint: "h" });
    expect((await ack(closed, WRITER, { outcome: "fixed" })).status).toBe(409);
    expect((await ack(theirs, WRITER, { outcome: "fixed" })).status).toBe(409);
    expect(
      (await ack("00000000-0000-4000-8000-000000000000", WRITER, { outcome: "fixed" })).status,
    ).toBe(404);
  });

  it("lists a verify finding (NIC-1323) for answering, and lets a person decline it, not claim a fix", async () => {
    const verify = await finding({
      source: "verify",
      scenarioId: "checkout",
      fingerprint: "verify:checkout",
      ruleCategory: "verify",
      path: null,
      line: null,
      side: null,
    });
    const listed = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(WRITER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    const ids = (JSON.parse(listed.body) as { findings: { id: string }[] }).findings.map(
      (entry) => entry.id,
    );
    expect(ids).toContain(verify);
    // No line for a recheck to check: only a later verify run's pass closes it as fixed.
    expect((await ack(verify, WRITER, { outcome: "fixed" })).status).toBe(409);
    const declined = await ack(verify, WRITER, { outcome: "declined", reason: "flaky page" });
    expect(declined.status).toBe(200);
    const [row] = await db.select().from(findings).where(eq(findings.id, verify));
    expect(row?.status).toBe("declined");
  });
});

describe("review round 1 (NIC-1140)", () => {
  it("lets a token that can't write list, not answer", async () => {
    const id = await finding();
    const listed = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(LIMITED, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(listed.status).toBe(200);
    const answered = await ack(id, LIMITED, { outcome: "fixed" });
    expect(answered.status).toBe(403);
    expect(answered.body).toContain("can't write");
  });

  const list = (token: string) =>
    handleDashboardRequest(
      deps,
      request("GET", "/api/findings", withToken(token, { query: { repo: "acme/api", pr: "232" } })),
    );

  it("remembers a refused token for ten minutes", async () => {
    const bad = "ghp_unknown_token_000000000000";
    expect((await list(bad)).status).toBe(401);
    expect((await list(bad)).status).toBe(401);
    // GitHub was asked once: the refusal is remembered by the token's hash.
    expect(lookups.filter((entry) => entry === `login:${bad}`)).toHaveLength(1);
    now = new Date(NOW.getTime() + 11 * 60_000);
    expect((await list(bad)).status).toBe(401);
    expect(lookups.filter((entry) => entry === `login:${bad}`)).toHaveLength(2);
  });

  it("keeps a verified login an hour after it was last used, and permissions for a minute", async () => {
    const at = (minutes: number) => {
      now = new Date(NOW.getTime() + minutes * 60_000);
    };
    const logins = () => lookups.filter((entry) => entry === `login:${READER}`).length;
    await list(READER);
    at(2);
    await list(READER);
    // Membership and access read again after a minute; the login isn't.
    expect(logins()).toBe(1);
    expect(lookups.filter((entry) => entry === `access:${READER}:acme/api`)).toHaveLength(2);
    // Used every 50 minutes, it never expires.
    at(52);
    await list(READER);
    at(102);
    await list(READER);
    expect(logins()).toBe(1);
    // Left alone for over an hour, it's looked up again.
    at(170);
    await list(READER);
    expect(logins()).toBe(2);
  });

  it("rejects a malformed token cheaply, counting it nowhere", async () => {
    for (let i = 0; i < 150; i += 1) expect((await list("not a token")).status).toBe(401);
    expect(lookups).toEqual([]);
    expect((await list(WRITER)).status).toBe(200);
  });

  it("says when a token can't read org membership", async () => {
    const response = await list(NO_READ_ORG);
    expect(response.status).toBe(403);
    expect(response.body).toContain("read:org");
    expect(response.body).toContain("Members permission");
  });

  it("tells an installation token to use a person's", async () => {
    const response = await list("ghs_installation_token_llllllll");
    expect(response.status).toBe(401);
    expect(response.body).toContain("installation token");
    expect(lookups).toEqual([]);
  });

  /** A made-up token of GitHub's newer form, `ghs_<app id>_<JWT>`, joined so scanners pass it. */
  const newerInstallationToken = (signature: number) =>
    ["ghs", "123456", ["h".repeat(36), "p".repeat(130), "s".repeat(signature)].join(".")].join("_");

  it("tells a newer, longer installation token the same, without repeating it", async () => {
    const token = newerInstallationToken(342);
    expect(token).toHaveLength(521);
    const response = await list(token);
    expect(response.status).toBe(401);
    expect(response.body).toContain("installation token");
    expect(response.body).not.toContain(token);
    expect(lookups).toEqual([]);
  });

  it("takes a person's token of up to 2,048 characters", async () => {
    const token = "ghu_".padEnd(2048, "a");
    await list(token);
    expect(lookups).toEqual([`login:${token}`]);
  });

  it.each([
    ["an over-long installation one", newerInstallationToken(2048)],
    ["a malformed installation one", `${newerInstallationToken(342)} x`],
    ["an over-long personal one", "ghu_".padEnd(2049, "a")],
  ])("refuses a token that is %s as a bad one, without asking GitHub", async (_name, token) => {
    const response = await list(token);
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toEqual({ error: "bad-token" });
    expect(lookups).toEqual([]);
  });

  it("lists nothing to someone outside the org, even on a public repository", async () => {
    await finding({ ruleCategory: "secrets", fingerprint: "s" });
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(OUTSIDER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(response.status).toBe(404);
    expect(lookups).toContain(`member:${OUTSIDER}:acme`);
  });

  it("says why GitHub refused, or that it couldn't be asked", async () => {
    const id = await finding();
    for (const [token, status, text] of [
      [SSO, 403, "single sign-on"],
      [FORBIDDEN, 403, "IP allow list"],
      [DOWN, 503, "couldn't be asked"],
      [LIMITED_RATE, 503, "rate limit"],
    ] as const) {
      const response = await ack(id, token, { outcome: "fixed" });
      expect(response.status).toBe(status);
      expect(response.body).toContain(text);
    }
  });

  it("won't take a fix claim the recheck can't check", async () => {
    const wide = await finding({ path: null, line: null, side: null, fingerprint: "wide" });
    const response = await ack(wide, WRITER, { outcome: "fixed" });
    expect(response.status).toBe(409);
    expect(response.body).toContain("a recheck can't check this finding");
    // It can still be declined.
    expect((await ack(wide, WRITER, { outcome: "declined", reason: "old code" })).status).toBe(200);
  });

  it("takes a fix claim on the old side of the diff (NIC-1201)", async () => {
    const left = await finding({ side: "LEFT", fingerprint: "left" });
    expect((await ack(left, WRITER, { outcome: "fixed" })).status).toBe(200);
    const [row] = await db.select().from(findings).where(eq(findings.id, left));
    expect(row?.fixClaimedAt).not.toBeNull();
  });

  it("takes fix claims on both findings from a private repository's PR (NIC-1201)", async () => {
    // 4435809a: on the old side of the generated types (refused before: not RIGHT).
    const onTypes = await finding({
      severity: "blocking",
      path: "packages/api-types/src/generated.d.ts",
      basePath: "packages/api-types/src/generated.d.ts",
      line: 23491,
      side: "LEFT",
      fingerprint: "fp-4435809a",
    });
    // 4d7098c6: on the new side of the spec.
    const onSpec = await finding({
      severity: "blocking",
      path: "packages/api-types/openapi.json",
      line: 14308,
      fingerprint: "fp-4d7098c6",
    });
    for (const id of [onTypes, onSpec]) {
      expect((await ack(id, WRITER, { outcome: "fixed" })).status).toBe(200);
    }
    const tracked = await drizzleFindingStore(db).trackedFindings(pullId);
    expect(tracked.filter((record) => record.fixClaimedAt !== undefined)).toHaveLength(2);
  });

  it("lists a PR's outdated findings too, with their status", async () => {
    await finding({ status: "outdated", fingerprint: "o" });
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    expect(JSON.parse(response.body)).toMatchObject({ findings: [{ status: "outdated" }] });
  });

  it("says which findings can be marked fixed, so the CLI's markdown can say so (NIC-1142)", async () => {
    const right = await finding({ fingerprint: "right" });
    // On either side now (NIC-1201): only one on no line of a file can't be.
    const left = await finding({ side: "LEFT", fingerprint: "left-listed" });
    const wide = await finding({ path: null, line: null, side: null, fingerprint: "wide-listed" });
    const response = await handleDashboardRequest(
      deps,
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    const { findings: listed } = JSON.parse(response.body) as {
      findings: { id: string; recheckable: boolean }[];
    };
    const flag = (id: string) => listed.find((entry) => entry.id === id)?.recheckable;
    expect(flag(right)).toBe(true);
    expect(flag(left)).toBe(true);
    expect(flag(wide)).toBe(false);
  });
});

describe("answering a finding with the dashboard's session", () => {
  async function signIn(): Promise<Record<string, string>> {
    const started = await handleDashboardRequest(deps, request("GET", "/api/auth/login"));
    const state = new URL(started.headers.location ?? "").searchParams.get("state") ?? "";
    const signInCookie = (started.cookies[0] ?? "").split(";")[0]?.split("=").slice(1).join("=");
    const back = await handleDashboardRequest(
      deps,
      request("GET", CALLBACK_PATH, {
        query: { code: "c", state },
        cookies: { [SIGN_IN_COOKIE]: signInCookie ?? "" },
      }),
    );
    const session =
      back.cookies
        .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`))
        ?.split(";")[0]
        ?.slice(SESSION_COOKIE.length + 1) ?? "";
    return { [SESSION_COOKIE]: session };
  }

  it("answers with the session's write access, from the dashboard's own origin", async () => {
    const id = await finding();
    const cookies = await signIn();
    const crossSite = await handleDashboardRequest(
      deps,
      request("POST", `/api/findings/${id}/ack`, {
        cookies,
        body: JSON.stringify({ outcome: "fixed" }),
      }),
    );
    expect(crossSite.status).toBe(403);
    const response = await handleDashboardRequest(
      deps,
      request("POST", `/api/findings/${id}/ack`, {
        cookies,
        headers: { origin: ORIGIN },
        body: JSON.stringify({ outcome: "fixed" }),
      }),
    );
    expect(response.status).toBe(200);
    const listed = await handleDashboardRequest(
      deps,
      request("GET", "/api/findings", { cookies, query: { repo: "acme/api", pr: "232" } }),
    );
    const body = JSON.parse(listed.body) as { findings: { id: string; fixClaimedBy?: string }[] };
    expect(body.findings).toMatchObject([{ id, fixClaimedBy: "Alice" }]);
  });

  it("refuses the PR's author a blocking decline, pointing to the CLI and GitHub (NIC-1203)", async () => {
    // Alice wrote the PR and is listed, but a session has no GitHub token to check that with.
    await db.update(pullRequests).set({ author: "alice" });
    repoState.configs.main = "decline:\n  blocking_by: [alice]\n";
    const id = await finding({ severity: "blocking", fingerprint: "b" });
    const cookies = await signIn();
    const refused = await handleDashboardRequest(
      deps,
      request("POST", `/api/findings/${id}/ack`, {
        cookies,
        headers: { origin: ORIGIN },
        body: JSON.stringify({ outcome: "declined", reason: "fine" }),
      }),
    );
    expect(refused.status).toBe(403);
    const { error } = JSON.parse(refused.body) as { error: string };
    expect(error).toContain(`lgtmoose findings ack ${id} declined --reason`);
    expect(error).toContain("`@lgtmoose ignore`");
    expect(repoState.reads).toEqual([]);
    expect(error).not.toContain("--org");
  });
});

describe("fix claims and shadow mode (NIC-1140, NIC-1141)", () => {
  const sha = (c: string) => c.repeat(40);
  const runs = drizzleRunStore(db);
  const startRun = (arn: string) =>
    runs.startRun({
      installationId: 1,
      repo: "acme/api",
      number: 232,
      author: "bob",
      headSha: sha("a"),
      baseSha: sha("b"),
      executionArn: arn,
    });
  /** A finding raised by a run in shadow mode, never posted. */
  async function shadowFinding(fingerprint: string): Promise<string> {
    const run = await startRun(`arn:exec:${fingerprint}`);
    await runs.recordShadow?.(run.runId, true);
    return finding({ runId: run.runId, fingerprint });
  }
  const live: DashboardDeps = { ...deps, store: drizzleDashboardStore(db, { live: true }) };
  const list = async (with_: DashboardDeps) => {
    const response = await handleDashboardRequest(
      with_,
      request(
        "GET",
        "/api/findings",
        withToken(READER, { query: { repo: "acme/api", pr: "232" } }),
      ),
    );
    return (JSON.parse(response.body) as { findings: { id: string }[] }).findings.map(
      (listed) => listed.id,
    );
  };

  it("retires a shadow finding whose fix claim the recheck rejected, once live", async () => {
    const id = await shadowFinding("claimed");
    // Claimed in shadow mode.
    expect((await ack(id, WRITER, { outcome: "fixed" })).status).toBe(200);
    // The recheck found it still there: the claim is cleared, and the finding stays open.
    const store = drizzleFindingStore(db);
    const claimedAt = (await store.trackedFindings(pullId))[0]?.fixClaimedAt ?? "";
    await store.clearFixClaims?.([{ findingId: id, fixClaimedAt: claimedAt }]);
    // A claim isn't an answer: still unposted and unanswered, so live, it's retired.
    expect((await store.trackedFindings(pullId))[0]?.unpostedShadow).toBe(true);
    expect(await store.retireShadowFindings?.(pullId, sha("c"))).toBe(1);
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect(row?.status).toBe("shadow");
  });

  it("live, won't answer an unposted shadow finding the list hides", async () => {
    const id = await shadowFinding("hidden");
    const posted = await finding({ fingerprint: "posted", githubCommentId: 77 });
    expect(await list(deps)).toEqual(expect.arrayContaining([id, posted]));
    expect(await list(live)).toEqual([posted]);
    for (const body of [{ outcome: "fixed" }, { outcome: "declined", reason: "intended" }]) {
      const response = await handleDashboardRequest(
        live,
        request(
          "POST",
          `/api/findings/${id}/ack`,
          withToken(WRITER, { body: JSON.stringify(body) }),
        ),
      );
      expect(response.status).toBe(404);
    }
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect([row?.status, row?.fixClaimedAt]).toEqual(["open", null]);
  });

  it("drops a fix claim when the finding is raised again after closing, or unresolved", async () => {
    const store = drizzleFindingStore(db);
    const { runId } = await startRun("arn:exec:raised-again");
    const claimed = async (id: string) =>
      (await db.select().from(findings).where(eq(findings.id, id)))[0];
    // Closed as fixed with a claim still on it, then raised again: a new finding, unclaimed.
    const raised = await finding({ fingerprint: "fp:raised" });
    expect((await ack(raised, WRITER, { outcome: "fixed" })).status).toBe(200);
    await store.closeFixed?.(raised, sha("c"));
    await store.saveFindings(pullId, runId, sha("d"), [
      {
        finding: {
          rule_category: "correctness",
          severity: "should_fix",
          path: "src/cart.ts",
          line: 4,
          side: "RIGHT",
          title: "Quantity drops the note",
          body: "The merge loses the note.",
          evidence: "code",
        },
        fingerprint: "fp:raised",
      },
    ]);
    expect(await claimed(raised)).toMatchObject({
      status: "open",
      fixClaimedAt: null,
      fixClaimedBy: null,
    });
    // Still open when raised again: the claim stands, for the recheck.
    expect((await ack(raised, WRITER, { outcome: "fixed" })).status).toBe(200);
    await store.saveFindings(pullId, runId, sha("e"), [
      {
        finding: {
          rule_category: "correctness",
          severity: "should_fix",
          path: "src/cart.ts",
          line: 4,
          side: "RIGHT",
          title: "Quantity drops the note",
          body: "The merge loses the note.",
          evidence: "code",
        },
        fingerprint: "fp:raised",
      },
    ]);
    expect((await claimed(raised))?.fixClaimedBy).toBe("Carol");

    // Resolved by a person with a claim on it, then unresolved: open again, unclaimed.
    const resolved = await finding({ fingerprint: "fp:resolved", githubCommentId: 88 });
    expect((await ack(resolved, WRITER, { outcome: "fixed" })).status).toBe(200);
    await store.syncThreads(pullId, [{ resolved: true, firstCommentId: 88 }], sha("c"));
    expect((await claimed(resolved))?.status).toBe("resolved_by_human");
    await store.syncThreads(pullId, [{ resolved: false, firstCommentId: 88 }], sha("d"));
    expect(await claimed(resolved)).toMatchObject({
      status: "open",
      fixClaimedAt: null,
      fixClaimedBy: null,
    });
  });
});
