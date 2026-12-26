import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  localExecutionArn,
  localExecutions,
  postgresArtifactStore,
  postgresExecutions,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { personRefreshKey, runKeys } from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealWithFreshKey } from "../credentials.js";
import { log } from "../log.js";
import type { ControlDeps } from "../ports.js";
import { message } from "./retry.js";
import { dockerBatchRunner } from "./sandbox.js";
import { writeTar } from "./tar.js";
import { runExecution, type LocalWorkflowDeps } from "./workflow.js";

/**
 * A refreshed sign-in whose write to Postgres fails never reaches a log line or a stored cause
 * (NIC-2504): the real store and driver error, and the real log.
 */
const RUN = "0f0f0f0f-1111-4222-8333-444455556666";
const USER = 583231;
const signIn = (refresh: string) =>
  JSON.stringify(
    {
      note: "params: ",
      tokens: {
        access_token: `FAKE-access-${refresh}`,
        refresh_token: `FAKE-${refresh}`,
        account_id: "acct",
      },
    },
    null,
    2,
  );

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = postgresArtifactStore(db);
const keys = runKeys(RUN);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  // Refuses the sign-in alone: the store's other writes work.
  await client.exec(
    `alter table artifacts add constraint no_sign_in check (position('FAKE-access'::bytea in body) = 0)`,
  );
}, 60_000);
afterAll(() => client.close());

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  return () => write.mockRestore();
});

/** Runs a batch on one ChatGPT sign-in, whose sandbox hands a refreshed one back. */
async function runBatch(person: boolean): Promise<unknown> {
  await store.putText(keys.batchInput(0), "{}");
  await store.putText(keys.checkout, "tarball");
  const refresh = person ? personRefreshKey(RUN, 0, "p") : keys.batchCredential(0);
  const provider = {
    id: "p",
    harness: "codex" as const,
    auth: "chatgpt-login" as const,
    model: "default",
    fastModel: "default",
    refresh: true,
  };
  const runner = dockerBatchRunner({
    docker: {
      createSandbox: async () => "c1",
      putArchive: async () => undefined,
      start: async () => undefined,
      wait: async () => 0,
      kill: async () => undefined,
      logs: async () => "",
      getArchive: async () =>
        writeTar([
          {
            name: `io/${encodeURIComponent(refresh)}`,
            body: Buffer.from(signIn("new")),
            mode: 0o600,
            uid: 10001,
            gid: 10001,
          },
        ]),
      remove: async () => undefined,
    },
    store,
    secrets: {
      describe: async () => ({
        exists: true,
        deleting: false,
        currentVersion: "v1",
        currentSince: new Date(0),
        auth: "chatgpt-login",
      }),
      read: async () => signIn("old"),
      write: async () => "v2",
    },
    broker: {
      store,
      executionRunning: async () => true,
      leaseTtlMs: 60_000,
      now: Date.now,
      newToken: () => "token-0123456789abcdef",
      random: () => 0,
      audit: (event, fields) => log(event, fields),
      problem: () => undefined,
      personal: {
        providers: { p: { harness: "codex", authMethods: ["chatgpt-login"] } },
        problem: () => undefined,
        seal: sealWithFreshKey,
      },
    },
    providers: person ? [] : [{ ...provider, credential: { secretId: "s", limit: 1 } }],
    personal: { providers: [provider], leaseWaitMs: 0 },
    image: "sandbox:test",
    network: "sandbox",
    runnerId: "runner-test",
    proxyUrl: "http://egress-proxy:3128",
    timeoutMs: 60_000,
    memoryBytes: 1 << 30,
    cpus: 1,
    leaseWaitMs: 0,
    sleep: async () => undefined,
    log,
  });
  const batch = { runId: RUN, index: 0, executionArn: "arn" };
  return runner(person ? { ...batch, person: { userId: USER, providers: ["p"] } } : batch).then(
    () => undefined,
    (error: unknown) => error,
  );
}

for (const person of [false, true]) {
  it(`logs no sign-in when ${person ? "its author's" : "a shared"} refresh isn't stored`, async () => {
    const thrown = await runBatch(person);
    const failed = lines.filter((line) => line.includes("sandbox attempt failed"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("Failed query: insert into");
    if (!person) {
      // What the workflow logs of it as "batch failed", and as itself.
      expect(message(thrown)).toContain("Failed query: insert into");
      expect(message(thrown)).not.toContain("FAKE");
      log("batch failed", { error: thrown instanceof Error ? thrown.message : "" });
      expect(lines.join("")).toContain("batch failed");
    }
    expect(lines.join("")).not.toContain("FAKE");
  });
}

it("stores no sign-in as the cause of a failed execution, and logs none", async () => {
  const executions = postgresExecutions(db);
  await executions.start("query-params", {});
  const arn = localExecutionArn("query-params");
  const control = {
    log,
    store,
    runs: { failRun: () => store.putText("k", signIn("fail step")) },
  } as unknown as ControlDeps;
  await runExecution(
    {
      control,
      executions,
      forExecution: () => store.putText("k", signIn("prepare")),
    } as unknown as LocalWorkflowDeps,
    { arn, input: {} },
  );
  const [row] = await db.select().from(localExecutions);
  expect(row).toMatchObject({ arn, status: "FAILED" });
  expect(row?.cause).toContain("Failed query: insert into");
  expect(lines.join("")).toContain("fail step failed");
  expect(`${row?.cause}${lines.join("")}`).not.toContain("FAKE");
});
