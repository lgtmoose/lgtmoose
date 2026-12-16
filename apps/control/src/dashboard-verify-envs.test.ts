import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { postgresVerifyEnvironmentEvents, verifyEnvironmentEvents } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import {
  awsVerifyEnvStore,
  type StoredVerifyEnvironment,
  type VerifyEnvStore,
  type VerifyRemoveResult,
} from "@lgtmoose/verify-environments";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import { TOKEN_HEADER } from "./dashboard-findings.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import { SESSION_COOKIE, sha256Hex, type DashboardRequest } from "./dashboard-http.js";
import { DASHBOARD_CREDENTIALS_HINT } from "./dashboard-lambda.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import { VERIFY_ENV_MAX_BODY, type VerifyEnvironmentsDeps } from "./dashboard-verify-envs.js";

/**
 * Verify environments through the dashboard API (NIC-1875), against the real Postgres stores and
 * a store in memory that keeps what it's given, so a test can check a value went in and never
 * came out.
 */

const ORIGIN = "https://d123.cloudfront.net";
const NOW = new Date("2026-12-16T10:00:00Z");
/** A value: no answer, log line or record may contain it. */
const SECRET = "hunter2-verify-value-zq9";
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

/** Environments in memory, keyed `repo env`; a removed one is kept as scheduled. */
function memoryStore() {
  const stored = new Map<string, { variables: Record<string, string>; scheduled: boolean }>();
  const calls: string[] = [];
  let failure: Error | undefined;
  const store: VerifyEnvStore = {
    where: (repo, environment) => `${repo} ${environment}`,
    async put(repo, environment, variables) {
      calls.push(`put ${repo} ${environment}`);
      if (failure !== undefined) throw failure;
      const before = stored.get(`${repo} ${environment}`);
      stored.set(`${repo} ${environment}`, { variables: { ...variables }, scheduled: false });
      let outcome: "created" | "updated" | "restored" = "created";
      if (before !== undefined) outcome = before.scheduled ? "restored" : "updated";
      return { outcome };
    },
    async list(repo) {
      calls.push(`list ${repo}`);
      if (failure !== undefined) throw failure;
      const found: StoredVerifyEnvironment[] = [];
      for (const [key, entry] of stored) {
        const [name, environment = ""] = key.split(" ");
        if (name !== repo || entry.scheduled) continue;
        const keys = Object.keys(entry.variables);
        found.push({ environment, keys, keyCount: keys.length, lastChanged: NOW });
      }
      return found;
    },
    async loginNames() {
      return [];
    },
    async state() {
      return "missing";
    },
    async remove(repo, environment, recoveryDays): Promise<VerifyRemoveResult> {
      calls.push(`remove ${repo} ${environment} ${recoveryDays}`);
      const entry = stored.get(`${repo} ${environment}`);
      if (entry === undefined) return { status: "missing" };
      if (entry.scheduled) return { status: "already-scheduled" };
      entry.scheduled = true;
      return { status: "scheduled", deletionDate: new Date("2026-12-23T10:00:00Z") };
    },
  };
  return {
    store,
    stored,
    calls,
    fail(error: Error | undefined) {
      failure = error;
    },
  };
}

const logged: { message: string; fields?: Record<string, unknown> }[] = [];
let memory = memoryStore();

function verifyDeps(overrides: Partial<VerifyEnvironmentsDeps> = {}): VerifyEnvironmentsDeps {
  return {
    store: memory.store,
    events: postgresVerifyEnvironmentEvents(db),
    repos: ["acme/web"],
    ...overrides,
  };
}

function baseDeps(overrides: Partial<DashboardDeps> = {}): DashboardDeps {
  return {
    store: drizzleDashboardStore(db),
    learnings: drizzleLearningStore(db),
    feedbackReport: async () => undefined,
    github: {} as DashboardGitHub,
    oauthClient: async () => ({ clientId: "c", clientSecret: "s" }),
    signingKey: async () => Buffer.from("k".repeat(64)),
    origin: async () => ORIGIN,
    allowedOrgs: ["acme"],
    verifyEnvironments: verifyDeps(),
    now: () => NOW,
    log: (message, fields) => logged.push({ message, ...(fields === undefined ? {} : { fields }) }),
    ...overrides,
  };
}

let deps = baseDeps();

function request(
  method: string,
  path: string,
  options: Partial<Omit<DashboardRequest, "method" | "path">> = {},
): DashboardRequest {
  return { method, path, query: {}, headers: {}, cookies: {}, ...options };
}

let sessions = 0;

/** A signed-in person: an owner of acme by default, who can see acme/web and acme/api. */
async function signedIn(
  options: { ownerOrgs?: string[]; repos?: string[]; headers?: Record<string, string> } = {},
) {
  sessions += 1;
  const token = `verify-session-${sessions}`;
  await deps.store.createSession(sha256Hex(token), {
    login: "Olga",
    orgs: ["acme"],
    repos: options.repos ?? ["acme/web", "acme/api"],
    writeRepos: [],
    ownerOrgs: options.ownerOrgs ?? ["acme"],
    expiresAt: new Date(NOW.getTime() + 3_600_000),
  });
  return async (method: string, path: string, body?: unknown, query?: Record<string, string>) => {
    const response = await handleDashboardRequest(
      deps,
      request(method, path, {
        cookies: { [SESSION_COOKIE]: token },
        headers: options.headers ?? { origin: ORIGIN, "sec-fetch-site": "same-origin" },
        ...(query === undefined ? {} : { query }),
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );
    return {
      status: response.status,
      text: response.body,
      body: JSON.parse(response.body) as Record<string, unknown>,
    };
  };
}

const ITEM = "/api/verify/environments/acme/web/staging";
const LIST = "/api/verify/environments";

const recorded = () =>
  db
    .select({
      login: verifyEnvironmentEvents.login,
      source: verifyEnvironmentEvents.source,
      repo: verifyEnvironmentEvents.repo,
      environment: verifyEnvironmentEvents.environment,
      action: verifyEnvironmentEvents.action,
      names: verifyEnvironmentEvents.names,
    })
    .from(verifyEnvironmentEvents);

beforeEach(async () => {
  logged.length = 0;
  memory = memoryStore();
  deps = baseDeps();
  await db.delete(verifyEnvironmentEvents);
});

afterEach(() => {
  // Nothing logged in any test holds a value.
  expect(JSON.stringify(logged)).not.toContain(SECRET);
});

describe("setting, listing and removing", () => {
  it("sets an environment from variables, answers with names only, and records it", async () => {
    const owner = await signedIn();
    const put = await owner("PUT", ITEM, { variables: { API_URL: "https://x", TOKEN: SECRET } });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({
      repo: "acme/web",
      environment: "staging",
      outcome: "created",
      names: ["API_URL", "TOKEN"],
    });
    expect(put.text).not.toContain(SECRET);
    expect(memory.stored.get("acme/web staging")?.variables.TOKEN).toBe(SECRET);
    expect(await recorded()).toEqual([
      {
        login: "Olga",
        source: "session",
        repo: "acme/web",
        environment: "staging",
        action: "set",
        names: ["API_URL", "TOKEN"],
      },
    ]);
    expect(logged).toContainEqual({
      message: "dashboard verify environment changed",
      fields: {
        login: "Olga",
        repo: "acme/web",
        environment: "staging",
        action: "set",
        variables: 2,
        outcome: "created",
        names: ["API_URL", "TOKEN"],
      },
    });
    // A second set replaces the whole environment.
    const again = await owner("PUT", ITEM, { variables: { ONLY: "1" } });
    expect(again.body).toMatchObject({ outcome: "updated", names: ["ONLY"] });
    expect(memory.stored.get("acme/web staging")?.variables).toEqual({ ONLY: "1" });
  });

  it("sets an environment from a .env file's text, parsed on the server", async () => {
    const owner = await signedIn();
    const put = await owner("PUT", ITEM, {
      dotenv: `# staging\nexport API_URL=https://x\nTOKEN="${SECRET}" # note\n`,
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ outcome: "created", names: ["API_URL", "TOKEN"] });
    expect(memory.stored.get("acme/web staging")?.variables).toEqual({
      API_URL: "https://x",
      TOKEN: SECRET,
    });
  });

  it("lists environments with their variables' names, never a value", async () => {
    const owner = await signedIn();
    await owner("PUT", ITEM, { variables: { TOKEN: SECRET } });
    const list = await owner("GET", LIST, undefined, { repo: "Acme/Web" });
    expect(list.status).toBe(200);
    expect(list.body).toEqual({
      repo: "acme/web",
      environments: [
        { environment: "staging", names: ["TOKEN"], count: 1, lastChanged: NOW.toISOString() },
      ],
    });
    expect(list.text).not.toContain(SECRET);
  });

  it("schedules a removal with the recovery window, and records the names it had", async () => {
    const owner = await signedIn();
    await owner("PUT", ITEM, { variables: { TOKEN: SECRET } });
    await db.delete(verifyEnvironmentEvents);
    const removed = await owner("DELETE", ITEM);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({
      repo: "acme/web",
      environment: "staging",
      status: "scheduled",
      recoveryDays: 7,
      deletionDate: "2026-12-23T10:00:00.000Z",
    });
    expect(memory.calls).toContain("remove acme/web staging 7");
    expect(await recorded()).toEqual([
      expect.objectContaining({ action: "remove", environment: "staging", names: ["TOKEN"] }),
    ]);
    // Again: the earlier schedule applies, and nothing changed, so nothing is recorded.
    const again = await owner("DELETE", ITEM);
    expect(again.body).toMatchObject({ status: "already-scheduled" });
    const missing = await owner("DELETE", "/api/verify/environments/acme/web/qa");
    expect(missing.status).toBe(404);
    expect(await recorded()).toHaveLength(1);
  });
});

describe("who may", () => {
  it("refuses a request without a session", async () => {
    const response = await handleDashboardRequest(
      deps,
      request("GET", LIST, { query: { repo: "acme/web" } }),
    );
    expect(response.status).toBe(401);
    expect(memory.calls).toEqual([]);
  });

  it("refuses a GitHub token: only the session may", async () => {
    const response = await handleDashboardRequest(
      deps,
      request("PUT", ITEM, {
        headers: { [TOKEN_HEADER]: "ghp_token", origin: ORIGIN },
        body: JSON.stringify({ variables: { TOKEN: SECRET } }),
      }),
    );
    expect(response.status).toBe(404);
    expect(memory.calls).toEqual([]);
  });

  it("refuses a member who doesn't own the repository's org", async () => {
    const member = await signedIn({ ownerOrgs: [] });
    for (const [method, path, body] of [
      ["GET", LIST, undefined],
      ["PUT", ITEM, { variables: { TOKEN: SECRET } }],
      ["DELETE", ITEM, undefined],
    ] as const) {
      const response = await member(method, path, body, { repo: "acme/web" });
      expect(response.status, method).toBe(403);
      expect(response.body.error).toBe(
        "only an owner of acme may manage acme/web's verify environments",
      );
    }
    expect(memory.calls).toEqual([]);
  });

  it("refuses a write from another origin", async () => {
    const owner = await signedIn({
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    for (const method of ["PUT", "DELETE"]) {
      const response = await owner(method, ITEM, { variables: { TOKEN: SECRET } });
      expect(response.status, method).toBe(403);
      expect(response.body).toEqual({ error: "cross-origin" });
    }
    expect(memory.calls).toEqual([]);
    expect(await recorded()).toEqual([]);
  });

  it("refuses a repository the deployment's verify.repos doesn't list", async () => {
    const owner = await signedIn();
    const put = await owner("PUT", "/api/verify/environments/acme/api/staging", {
      variables: { TOKEN: SECRET },
    });
    expect(put.status).toBe(403);
    expect(put.body.error).toMatch(/acme\/api isn't in this deployment's verify\.repos/);
    // Unset on the Lambda: none is listed.
    deps = baseDeps({ verifyEnvironments: verifyDeps({ repos: [] }) });
    expect((await owner("GET", LIST, undefined, { repo: "acme/web" })).status).toBe(403);
    expect(memory.calls).toEqual([]);
  });

  it("answers a repository the session can't see as not found", async () => {
    const owner = await signedIn({ repos: ["acme/api"] });
    const list = await owner("GET", LIST, undefined, { repo: "acme/web" });
    expect(list.status).toBe(404);
    expect(list.body).toEqual({ error: "no repository acme/web" });
    expect((await owner("DELETE", ITEM)).status).toBe(404);
    expect(memory.calls).toEqual([]);
  });

  it("refuses on a multi-tenant deployment", async () => {
    deps = baseDeps({ multiTenant: true });
    const owner = await signedIn();
    const put = await owner("PUT", ITEM, { variables: { TOKEN: SECRET } });
    expect(put.status).toBe(404);
    expect(put.body.error).toMatch(/multi-tenant/);
    expect(memory.calls).toEqual([]);
  });

  it("points to the CLI when the dashboard has no store (docker compose)", async () => {
    deps = baseDeps();
    delete deps.verifyEnvironments;
    const owner = await signedIn();
    const put = await owner("PUT", ITEM, { variables: { TOKEN: SECRET } });
    expect(put.status).toBe(404);
    expect(put.body.error).toContain("lgtmoose verify env set <owner/repo> <env> --secrets-dir");
  });
});

describe("what a change may hold", () => {
  it("refuses an environment's name the CLI refuses, and a repository that isn't one", async () => {
    const owner = await signedIn();
    for (const name of ["Staging", "qa_1", "1qa", "a".repeat(41)]) {
      const put = await owner("PUT", `/api/verify/environments/acme/web/${name}`, {
        variables: { A: "1" },
      });
      expect(put.status, name).toBe(400);
      expect(put.body.error).toMatch(/^Environment names are lowercase letters/);
    }
    expect((await owner("GET", LIST, undefined, { repo: "acme" })).status).toBe(400);
    expect((await owner("DELETE", "/api/verify/environments/acme/../staging")).status).toBe(400);
    expect(memory.calls).toEqual([]);
  });

  it("names the .env line that's wrong, never its value", async () => {
    const owner = await signedIn();
    const unclosed = await owner("PUT", ITEM, { dotenv: `A=1\nTOKEN="${SECRET}\n` });
    expect(unclosed.status).toBe(400);
    expect(unclosed.body).toEqual({
      error: "line 2 (TOKEN): the value's quote isn't closed. Nothing stored.",
    });
    const garbled = await owner("PUT", ITEM, { dotenv: `A=1\n\n${SECRET}\n` });
    expect(garbled.body).toEqual({ error: "line 3 isn't NAME=value. Nothing stored." });
    expect(unclosed.text + garbled.text).not.toContain(SECRET);
    expect(memory.calls).toEqual([]);
  });

  it("refuses a body that isn't one of the two shapes, without echoing it", async () => {
    const owner = await signedIn();
    for (const body of [
      `{"variables": {"TOKEN": "${SECRET}"`,
      { variables: { TOKEN: SECRET }, dotenv: "A=1" },
      { variables: [SECRET] },
      { dotenv: 1 },
      {},
    ]) {
      const put = await owner("PUT", ITEM, body);
      expect(put.status).toBe(400);
      expect(put.text).not.toContain(SECRET);
    }
    const number = await owner("PUT", ITEM, { variables: { TOKEN: 1 } });
    expect(number.body).toEqual({ error: "Each variable's value is a string." });
    expect(memory.calls).toEqual([]);
  });

  it("refuses too many variables, a bad name, and values past the limit", async () => {
    const owner = await signedIn();
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`V${i}`, "1"]));
    expect((await owner("PUT", ITEM, { variables: many })).body).toEqual({
      error: "An environment holds at most 100 variables. Nothing stored.",
    });
    expect((await owner("PUT", ITEM, { variables: {} })).body).toEqual({
      error: "No variables given. Nothing stored.",
    });
    const badName = await owner("PUT", ITEM, { variables: { [SECRET]: "1", "a-b": "2" } });
    expect(badName.status).toBe(400);
    expect(badName.text).not.toContain(SECRET);
    const large = await owner("PUT", ITEM, {
      variables: { BIG: `${SECRET}${"x".repeat(33_000)}` },
    });
    expect(large.status).toBe(400);
    expect(large.body).toEqual({ error: "The values take more than 32 KB. Nothing stored." });
    const huge = await owner("PUT", ITEM, { dotenv: `BIG=${"x".repeat(VERIFY_ENV_MAX_BODY)}` });
    expect(huge.status).toBe(413);
    expect(memory.calls).toEqual([]);
    expect(await recorded()).toEqual([]);
  });
});

describe("when the store fails", () => {
  it("answers with the store's error and records nothing", async () => {
    memory.fail(new Error("AWS Secrets Manager (us-east-1) failed on creating x: not allowed."));
    const owner = await signedIn();
    const put = await owner("PUT", ITEM, { variables: { TOKEN: SECRET } });
    expect(put.status).toBe(502);
    expect(put.body.error).toMatch(/not allowed/);
    expect(put.text).not.toContain(SECRET);
    expect(await recorded()).toEqual([]);
    expect(logged.map((line) => line.message)).toContain("dashboard verify environment failed");
    expect((await owner("DELETE", ITEM)).status).toBe(502);
    expect((await owner("GET", LIST, undefined, { repo: "acme/web" })).status).toBe(502);
    expect(await recorded()).toEqual([]);
  });

  it("gives the dashboard's hint for AWS credentials, never the CLI's sign-in", async () => {
    const expired = Object.assign(new Error("The security token has expired."), {
      name: "ExpiredTokenException",
    });
    deps = baseDeps({
      verifyEnvironments: verifyDeps({
        store: awsVerifyEnvStore(
          {
            async send() {
              throw expired;
            },
          },
          "us-east-1",
          { credentialsHint: DASHBOARD_CREDENTIALS_HINT },
        ),
      }),
    });
    const owner = await signedIn();
    const put = await owner("PUT", ITEM, { variables: { TOKEN: SECRET } });
    expect(put.status).toBe(502);
    expect(put.body.error).toBe(
      `AWS Secrets Manager (us-east-1) failed on creating lgtmoose/verify/acme/web/staging: The security token has expired. ${DASHBOARD_CREDENTIALS_HINT}`,
    );
    expect(put.text).not.toContain("aws sso login");
    expect(await recorded()).toEqual([]);
  });
});
