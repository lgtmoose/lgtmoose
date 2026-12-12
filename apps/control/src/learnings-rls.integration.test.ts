import { randomBytes } from "node:crypto";
import { ensureAppRole, learnings, tenants, withTenant, type Database } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER, runMigrations } from "@lgtmoose/db/migrate";
import {
  drizzleLearningStore,
  learningsForPullRequest,
  retrieveLearnings,
  type Embedder,
} from "@lgtmoose/learnings";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleBootstrapStore } from "./bootstrap-store.js";

/**
 * Real-Postgres RLS integration test proving `drizzleLearningStore`, `retrieveLearnings`, and
 * `drizzleBootstrapStore` isolate tenants under the non-superuser, `NOBYPASSRLS` `lgtmoose_app`
 * role even when two tenants review identical repository names and comment IDs (NIC-1567).
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (
  adminUrl === undefined &&
  process.env.CI === "true" &&
  process.env.LGTMOOSE_TEST_DOCKER === undefined
) {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe.skipIf(adminUrl === undefined)("learnings and bootstrap RLS isolation (NIC-1567)", () => {
  const database = `lgtmoose_learnings_rls_${randomBytes(4).toString("hex")}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;

  const dbUrl = (dbName: string, user?: { username: string; password: string }) => {
    const parsed = new URL(adminUrl ?? "");
    parsed.pathname = `/${dbName}`;
    if (user !== undefined) {
      parsed.username = user.username;
      parsed.password = user.password;
    }
    return parsed.toString();
  };

  beforeAll(async () => {
    const setup = new pg.Client({ connectionString: adminUrl });
    setup.on("error", onError);
    await setup.connect();
    try {
      await setup.query(`create database ${database}`);
    } finally {
      await setup.end();
    }
    await runMigrations({ connectionString: dbUrl(database), migrationsFolder: MIGRATIONS_FOLDER });
    adminPool = new pg.Pool({ connectionString: dbUrl(database), max: 4 });
    adminPool.on("error", onError);

    const adminDb = drizzle({ client: adminPool }) as unknown as Database;
    await adminDb
      .insert(tenants)
      .values([
        { id: TENANT_A, login: "tenant-a", accountType: "Organization" },
        { id: TENANT_B, login: "tenant-b", accountType: "Organization" },
      ])
      .onConflictDoNothing();

    const appPassword = randomBytes(16).toString("hex");
    await ensureAppRole(adminPool, appPassword);
    appPool = new pg.Pool({
      connectionString: dbUrl(database, { username: "lgtmoose_app", password: appPassword }),
      max: 4,
    });
    appPool.on("error", onError);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    const teardown = new pg.Client({ connectionString: adminUrl });
    teardown.on("error", onError);
    await teardown.connect();
    try {
      await teardown.query(`drop database if exists ${database} with (force)`);
    } finally {
      await teardown.end();
    }
  });

  it("isolates learnings retrieval and bootstrap history under lgtmoose_app FORCE RLS", async () => {
    const rawAppDb = drizzle({ client: appPool });
    const appDb = rawAppDb as unknown as Database;
    const storeA = drizzleLearningStore(appDb, () => new Date("2031-05-01T00:00:00Z"), TENANT_A);
    const storeB = drizzleLearningStore(appDb, () => new Date("2031-05-01T00:00:00Z"), TENANT_B);

    // Seed identical org, repo, pathGlob, and sourceCommentId for both tenants under lgtmoose_app.
    const a = await storeA.insert(
      {
        org: "acme",
        repo: "acme/shop",
        pathGlob: "src/**",
        kind: "convention",
        category: undefined,
        text: "Tenant A only: store prices in integer cents.",
        status: "active",
        sourceRepo: "acme/shop",
        sourcePr: 10,
        sourceCommentId: 777,
        author: "alice",
        authorPermission: "write",
      },
      [
        {
          type: "proposed",
          actor: "alice",
          actorPermission: "write",
          githubCommentId: 777,
        },
      ],
    );
    const b = await storeB.insert(
      {
        org: "acme",
        repo: "acme/shop",
        pathGlob: "src/**",
        kind: "convention",
        category: undefined,
        text: "Tenant B only: prices use fixed decimal dollars.",
        status: "active",
        sourceRepo: "acme/shop",
        sourcePr: 10,
        sourceCommentId: 777,
        author: "bob",
        authorPermission: "write",
      },
      [
        {
          type: "proposed",
          actor: "bob",
          actorPermission: "write",
          githubCommentId: 777,
        },
      ],
    );
    const orgWideB = await storeB.insert(
      {
        org: "acme",
        repo: undefined,
        pathGlob: undefined,
        kind: "convention",
        category: undefined,
        text: "Tenant B org-wide only: prefer UTC timestamps.",
        status: "active",
        sourceRepo: "acme/shop",
        sourcePr: 11,
        sourceCommentId: 778,
        author: "bob",
        authorPermission: "org:admin",
      },
      [],
    );
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(orgWideB.created).toBe(true);

    // Without withTenant, lgtmoose_app sees zero rows due to FORCE ROW LEVEL SECURITY.
    expect(await appDb.select({ id: learnings.id }).from(learnings)).toEqual([]);

    // Inside Tenant A's transaction, raw SQL targeting Tenant B's ID still returns zero rows.
    const rawCross = await withTenant(appDb, TENANT_A, (tx) =>
      tx.select({ id: learnings.id }).from(learnings).where(eq(learnings.id, b.learning.id)),
    );
    expect(rawCross).toEqual([]);
    expect(await storeA.events(b.learning.id)).toEqual([]);

    // PR listing and keyword retrieval isolate identical org/repo/pathGlob and org-wide learnings.
    const listedA = await learningsForPullRequest(storeA, {
      org: "acme",
      repo: "acme/shop",
      paths: ["src/prices.ts"],
    });
    expect(listedA.map((l) => l.id)).toEqual([a.learning.id]);
    const listedB = await learningsForPullRequest(storeB, {
      org: "acme",
      repo: "acme/shop",
      paths: ["src/prices.ts"],
    });
    expect(listedB.map((l) => l.id).sort()).toEqual([b.learning.id, orgWideB.learning.id].sort());

    const retrievedA = await retrieveLearnings(
      { store: storeA },
      {
        org: "acme",
        repo: "acme/shop",
        paths: ["src/prices.ts"],
        text: "prices integer cents decimal dollars",
      },
    );
    const retrievedB = await retrieveLearnings(
      { store: storeB },
      {
        org: "acme",
        repo: "acme/shop",
        paths: ["src/prices.ts"],
        text: "prices integer cents decimal dollars",
      },
    );
    expect(retrievedA.learnings.map((l) => l.id)).toEqual([a.learning.id]);
    expect(retrievedB.learnings.map((l) => l.id).sort()).toEqual(
      [b.learning.id, orgWideB.learning.id].sort(),
    );

    // pgvector embedding retrieval and nearest lookup isolate across tenants under FORCE RLS.
    const embedder: Embedder = {
      model: "rls-test:v1",
      async embed(texts) {
        return texts.map(() => {
          const vec = Array.from({ length: 1024 }, () => 0);
          vec[0] = 1;
          return vec;
        });
      },
    };
    const embA = await retrieveLearnings(
      { store: storeA, embedder },
      {
        org: "acme",
        repo: "acme/shop",
        paths: ["src/prices.ts"],
        text: "prices integer cents decimal dollars",
      },
    );
    expect(embA.ranking).toBe("embedding");
    expect(embA.learnings.map((l) => l.id)).toEqual([a.learning.id]);
    const embB = await retrieveLearnings(
      { store: storeB, embedder },
      {
        org: "acme",
        repo: "acme/shop",
        paths: ["src/prices.ts"],
        text: "prices integer cents decimal dollars",
      },
    );
    expect(embB.ranking).toBe("embedding");
    expect(embB.learnings.map((l) => l.id).sort()).toEqual(
      [b.learning.id, orgWideB.learning.id].sort(),
    );
    expect(
      await storeA.nearest(
        [a.learning.id, b.learning.id, orgWideB.learning.id],
        "rls-test:v1",
        Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)),
        10,
      ),
    ).toEqual([a.learning.id]);

    // Bootstrap requests and items on identical repo names are isolated per tenant.
    const bootA = drizzleBootstrapStore(rawAppDb, undefined, TENANT_A);
    const bootB = drizzleBootstrapStore(rawAppDb, undefined, TENANT_B);
    const reqA = await bootA.request({
      repo: "acme/shop",
      requestedBy: "alice",
      maxPrs: 20,
      maxCostUsd: 5,
    });
    const reqB = await bootB.request({
      repo: "acme/shop",
      requestedBy: "bob",
      maxPrs: 20,
      maxCostUsd: 5,
    });
    if (!reqA.created || !reqB.created) throw new Error("expected distinct tenant bootstraps");
    await bootA.addItem(reqA.bootstrap.id, a.learning.id, [
      { pr: 10, commentId: 777, url: "https://github.com/acme/shop/pull/10#discussion_r777" },
    ]);
    await bootB.addItem(reqB.bootstrap.id, b.learning.id, [
      { pr: 10, commentId: 777, url: "https://github.com/acme/shop/pull/10#discussion_r777" },
    ]);

    expect((await bootA.recent(["acme/shop"], 10)).map((row) => row.id)).toEqual([
      reqA.bootstrap.id,
    ]);
    expect((await bootB.recent(["acme/shop"], 10)).map((row) => row.id)).toEqual([
      reqB.bootstrap.id,
    ]);
    expect(await bootA.get(reqB.bootstrap.id)).toBeUndefined();
    expect(await bootA.items({ repos: ["acme/shop"] })).toEqual([
      {
        bootstrapId: reqA.bootstrap.id,
        learningId: a.learning.id,
        sources: [
          { pr: 10, commentId: 777, url: "https://github.com/acme/shop/pull/10#discussion_r777" },
        ],
      },
    ]);
  });
});
