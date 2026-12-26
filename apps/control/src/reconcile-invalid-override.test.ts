import { randomUUID } from "node:crypto";
import { PGlite, types } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DEFAULT_TENANT_ID, settings, tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Database from "./database.js";
import type * as Feedback from "./feedback.js";
import type * as FindingAnswers from "./finding-answers.js";
import type * as Reconcile from "./reconcile.js";
import type * as ReconcileAws from "./reconcile-aws.js";
import type * as Spend from "./spend.js";

/**
 * The reconciler's handler with an invalid stored override (NIC-1457), read from the database.
 * GitHub, AWS and the PRs' records are stand-ins, and so are the steps after the walk over the
 * PRs: only whether each ran is asked.
 */

const fakes = vi.hoisted(() => ({
  databasePool: vi.fn(),
  syncLabel: vi.fn(async () => ({ ok: true })),
  collectFeedback: vi.fn(),
  learnFromAnswers: vi.fn(),
  settleStaleSpend: vi.fn(),
}));
const { syncLabel, collectFeedback, learnFromAnswers, settleStaleSpend } = fakes;
vi.mock("./database.js", async (actual) => ({
  ...(await actual<typeof Database>()),
  databasePool: fakes.databasePool,
}));
vi.mock("./feedback.js", async (actual) => ({
  ...(await actual<typeof Feedback>()),
  collectFeedback: fakes.collectFeedback,
}));
vi.mock("./finding-answers.js", async (actual) => ({
  ...(await actual<typeof FindingAnswers>()),
  learnFromAnswers: fakes.learnFromAnswers,
}));
vi.mock("./spend.js", async (actual) => ({
  ...(await actual<typeof Spend>()),
  settleStaleSpend: fakes.settleStaleSpend,
}));
vi.mock("./reconcile-aws.js", async (actual) => ({
  ...(await actual<typeof ReconcileAws>()),
  githubReconcile: () => ({
    installations: async () => [
      { id: 1, account: "acme" },
      { id: 2, account: "other" },
    ],
    forInstallation: async (id: number) => github(id === 1 ? "acme/web" : "other/web"),
  }),
  drizzleReconcileStore: () => ({
    // #2's reviewed head lost its label, #3 has a comment no webhook brought.
    pullRequests: async () =>
      new Map(
        [2, 3].map((number) => [
          number,
          {
            id: `pr-${number}`,
            headSha: sha(number),
            lastReviewedSha: sha(number),
            statusLabel: number === 2 ? "LGTM" : undefined,
            commentsThrough: number === 3 ? 5 : undefined,
            reviewLive: true,
          },
        ]),
      ),
    postedRunAt: async () => undefined,
    restore: async () => true,
  }),
}));

const sha = (number: number) => String(number).repeat(40);

/** #1 was never recorded: its webhook was missed. */
function github(repo: string): Reconcile.InstallationGitHub {
  return {
    repositories: async () => [repo],
    openPulls: async () =>
      [1, 2, 3].map((number) => ({
        number,
        headSha: sha(number),
        baseSha: "c".repeat(40),
        baseRef: "main",
        author: "dev",
        authorIsBot: false,
        draft: false,
        labels: [],
        updatedAt: new Date().toISOString(),
      })),
    pullOpen: async () => true,
    statusLabels: async () => ["LGTM"],
    newestHumanComment: async (_repo, number) =>
      number === 3 ? { id: 6, author: "dev", kind: "issue_comment" as const } : undefined,
    syncLabel: fakes.syncLabel,
  } as Reconcile.InstallationGitHub;
}

const ACME = randomUUID();
const OTHER = randomUUID();
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const pool = {
  async query(config: { text: string; rowMode?: "array" }, values?: unknown[]) {
    const text = (value: string) => value;
    const result = await client.query(config.text, values, {
      ...(config.rowMode === undefined ? {} : { rowMode: config.rowMode }),
      parsers: { [types.TIMESTAMPTZ]: text, [types.TIMESTAMP]: text, [types.DATE]: text },
    });
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  },
  on: () => undefined,
  end: async () => undefined,
};

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  const organization = { accountType: "Organization" as const, status: "active" as const };
  await db.insert(tenants).values([
    { ...organization, id: ACME, login: "acme", plan: "pro", githubInstallationId: 1 },
    { ...organization, id: OTHER, login: "other", plan: "pro", githubInstallationId: 2 },
  ]);
}, 60_000);
afterAll(() => client.close());

let queued: string[] = [];
beforeEach(async () => {
  queued = [];
  vi.clearAllMocks();
  await db.delete(settings);
  collectFeedback.mockResolvedValue({ feedbackCommentsRead: 0, categoriesFlagged: 0, errors: 0 });
  for (const [name, value] of Object.entries({
    JOB_QUEUE_URL: "https://sqs/jobs.fifo",
    DATABASE_SECRET_ARN: "arn:db",
    DATABASE_NAME: "lgtmoose",
    GITHUB_APP_SECRET_ARN: "arn:app",
    ARTIFACT_BUCKET: "artifacts",
    LGTMOOSE_SHADOW: "false",
    RECONCILE_INTERVAL_MINUTES: "30",
    LGTMOOSE_RUNTIME_PROVIDERS:
      '{"claude":{"harness":"claude-code","auth":"api-key","credentials":"shared"}}',
  })) {
    vi.stubEnv(name, value);
  }
  const secret = {
    appId: 1,
    privateKey: "k",
    host: "db",
    port: 5432,
    username: "a",
    password: "p",
  };
  vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation((async () => ({
    SecretString: JSON.stringify(secret),
  })) as never);
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async () => ({})) as never);
  vi.spyOn(SQSClient.prototype, "send").mockImplementation((async (command: {
    input: { MessageBody: string };
  }) => {
    const job = JSON.parse(command.input.MessageBody) as { repo: string; prNumber: number };
    queued.push(`${job.repo}#${job.prNumber}`);
    return {};
  }) as never);
  fakes.databasePool.mockResolvedValue(pool);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Stores an override as an earlier release may have: no schema is asked. */
const store = (key: string, value: unknown, tenantId: string = DEFAULT_TENANT_ID) =>
  db.insert(settings).values({ tenantId, key, value, updatedBy: "olga" } as never);

/** Loads the Lambda, as a cold start does. */
async function load(multiTenant = false) {
  vi.stubEnv("MULTI_TENANT", String(multiTenant));
  vi.stubEnv("ALLOWED_ORGS", multiTenant ? "" : "acme");
  vi.resetModules();
  return (await import("./reconcile-lambda.js")).handler;
}

/** What one invocation did, returned or thrown, and logged. */
async function invoke(
  handler: Awaited<ReturnType<typeof load>>,
  awsRequestId: string = randomUUID(),
) {
  const lines: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  const error = await handler({}, { awsRequestId }).then(
    () => undefined,
    (thrown: Error) => thrown.message,
  );
  stdout.mockRestore();
  const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { error, logged, text: lines.join("") };
}

/** Which parts of the pass ran. */
const ran = () => ({
  missedPush: queued.includes("acme/web#1"),
  comment: queued.includes("acme/web#3"),
  label: syncLabel.mock.calls.length > 0,
  feedback: collectFeedback.mock.calls.length > 0,
  learnsFromReactions: collectFeedback.mock.calls[0]?.[0].onRejected !== undefined,
  answers: learnFromAnswers.mock.calls.length > 0,
  spend: settleStaleSpend.mock.calls.length > 0,
});
const ALL = {
  missedPush: true,
  comment: true,
  label: true,
  feedback: true,
  learnsFromReactions: true,
  answers: true,
  spend: true,
};
const NO_JOBS = { missedPush: false, comment: false };

const SECRET = "not-a-valid-value";

describe("an invalid stored override, one tenant", () => {
  it("changes nothing when every override is valid", async () => {
    await store("budgets.monthlyUsd", 50);
    await store("reconcileLookbackHours", 48);
    const { error, logged } = await invoke(await load());
    expect(error).toBeUndefined();
    expect(ran()).toEqual(ALL);
    expect(settleStaleSpend.mock.calls[0]?.[0].budgets.monthlyUsd).toBe(50);
    expect(logged.at(-1)).toMatchObject({ ReconcileErrors: 0, MissedHeads: 1 });
  });

  it.each([
    ["budgets.monthlyUsd", { ...NO_JOBS, spend: false }],
    ["providers.claude.models.standard", { ...NO_JOBS, spend: false }],
    ["shadow", { ...NO_JOBS, label: false }],
    ["learnings.repeatThreshold", { ...NO_JOBS, answers: false, learnsFromReactions: false }],
    ["reconcileLookbackHours", { missedPush: false }],
    ["feedback.minSamples", { feedback: false, learnsFromReactions: false }],
  ])("%s: skips what needs it, does the rest, then fails", async (key, skipped) => {
    await store(key, { [SECRET]: SECRET });
    const { error, logged, text } = await invoke(await load());
    const section = key.split(".")[0];
    expect(error).toBe(`The runtime settings are invalid: ${section}`);
    expect(ran()).toEqual({ ...ALL, ...skipped });
    expect(logged).toContainEqual(
      expect.objectContaining({ tenantId: DEFAULT_TENANT_ID, sections: [section] }),
    );
    expect(logged.at(-1)).toMatchObject({ ReconcileErrors: 1 });
    expect(text).not.toContain(SECRET);
  });

  it("names a lookback shorter than the interval it's deployed with", async () => {
    vi.stubEnv("RECONCILE_INTERVAL_MINUTES", "120");
    await store("reconcileLookbackHours", 1);
    const { error } = await invoke(await load());
    expect(error).toBe("The runtime settings are invalid: reconcileLookbackHours");
    expect(ran()).toEqual({ ...ALL, missedPush: false });
  });

  it("runs as before when an override makes the deployed lookback valid", async () => {
    vi.stubEnv("RECONCILE_INTERVAL_MINUTES", "120");
    vi.stubEnv("RECONCILE_LOOKBACK_HOURS", "1");
    await store("reconcileLookbackHours", 48);
    await store("budgets.monthlyUsd", 50);
    expect((await invoke(await load())).error).toBeUndefined();
    expect(ran()).toEqual(ALL);
  });

  it("starts no bootstrap and looks up no credentials where a control task would fail", async () => {
    const { withoutInvalid } = await import("./reconcile-lambda.js");
    const ready = { bootstraps: {}, credentials: {} } as never;
    expect(Object.keys(withoutInvalid(ready, ["feedback"]))).toEqual(
      expect.arrayContaining(["bootstraps", "credentials"]),
    );
    const cut = withoutInvalid(ready, ["budgets"]);
    expect([cut.bootstraps, cut.credentials]).toEqual([undefined, undefined]);
  });

  it("keeps a valid section's override next to an invalid one", async () => {
    await store("budgets.monthlyUsd", 50);
    await store("feedback.minSamples", SECRET);
    await invoke(await load());
    expect(settleStaleSpend.mock.calls[0]?.[0].budgets.monthlyUsd).toBe(50);
  });

  it("fails again without doing the work twice when Lambda retries", async () => {
    await store("feedback.minSamples", SECRET);
    const handler = await load();
    const first = await invoke(handler, "request-1");
    const retry = await invoke(handler, "request-1");
    expect(retry).toEqual({ error: first.error, logged: [], text: "" });
    expect(settleStaleSpend).toHaveBeenCalledTimes(1);
    // The next scheduled run is another request, and reads the settings again.
    await db.delete(settings);
    expect((await invoke(handler, "request-2")).error).toBeUndefined();
    expect(settleStaleSpend).toHaveBeenCalledTimes(2);
  });
});

describe("an invalid stored override, several tenants", () => {
  it.each(["shadow", "access.whenMissing"])("%s: only its tenant's work is cut", async (key) => {
    await store(key, SECRET, ACME);
    const { error, logged, text } = await invoke(await load(true));
    expect(error).toBeUndefined();
    expect(queued).toEqual(["other/web#1", "other/web#3"]);
    expect(settleStaleSpend).toHaveBeenCalledTimes(2);
    expect(logged).toContainEqual(
      expect.objectContaining({ tenantId: ACME, sections: [key.split(".")[0]] }),
    );
    expect(logged).toContainEqual(expect.objectContaining({ ReconcileErrors: 1 }));
    expect(text).not.toContain(SECRET);
  });
});
