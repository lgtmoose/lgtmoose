import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { postgresArtifactStore, postgresExecutions } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { paidByPerson, personRefreshKey, readAttempts, runKeys } from "@lgtmoose/pipeline";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leaseKey, personLeaseKey, sealWithFreshKey } from "../credentials.js";
import { dockerBatchRunner, STOPPED_HOLD_MS, WATCH_MS } from "./sandbox.js";
import { writeTar } from "./tar.js";

/**
 * A newer push stops a review while its sandbox runs on a ChatGPT sign-in, whose one slot the next
 * review wants (NIC-2523): the real batch runner, broker and tables, with a Docker stand-in.
 */
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const executions = postgresExecutions(db);
const store = postgresArtifactStore(db);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);
afterAll(async () => {
  await client.close();
});
// Only the look at a running sandbox's execution: PGlite needs the others.
beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
afterEach(() => {
  // Nothing looks at a sandbox that's over.
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

const USER = 583231;
const signIn = (refresh: string) =>
  JSON.stringify({
    tokens: { access_token: `access-${refresh}`, refresh_token: refresh, account_id: "acct" },
  });
const file = (key: string) => encodeURIComponent(key);
let made = 0;

async function deployment(person: boolean) {
  made += 1;
  const n = made;
  await db.execute(sql`delete from artifacts`);
  const secret = { value: signIn("old"), version: 1 };
  const events: string[] = [];
  const provider = {
    id: "p",
    harness: "codex",
    auth: "chatgpt-login",
    model: "default",
    fastModel: "default",
  };

  /** One runner process, with one review it has claimed. */
  const review = async (
    name: string,
    options: {
      refreshes?: boolean;
      fails?: { read?: number; kill?: number; wait?: boolean; slow?: Promise<void> };
      alone?: boolean;
      onWait?: () => Promise<void>;
    } = {},
  ) => {
    const runId = `0f0f0f0f-1111-4222-8333-${String(n * 10 + ["old", "next", "holder"].indexOf(name)).padStart(12, "0")}`;
    const keys = runKeys(runId);
    await store.putText(keys.batchInput(0), '{"input":true}');
    await store.putText(keys.checkout, "tarball");
    await executions.start(`${name}-${n}`, { name });
    await executions.claim(`runner-${name}-${n}`, 100);
    const arn = executions.arnOf(`${name}-${n}`);
    const refreshKey = person ? personRefreshKey(runId, 0, "p") : keys.batchCredential(0);
    let running: ((code: number) => void) | undefined;
    const entry = (key: string, body: string) => ({
      name: `io/${file(key)}`,
      body: Buffer.from(body),
      mode: 0o600,
      uid: 1,
      gid: 1,
    });
    const wrote = options.refreshes === true ? [entry(refreshKey, signIn("new"))] : [];
    const kills: string[] = [];
    const reads: string[] = [];
    let broken: ((error: Error) => void) | undefined;
    const failing = { read: 0, kill: 0, ...options.fails };
    const runner = dockerBatchRunner({
      docker: {
        createSandbox: async () => name,
        putArchive: async () => undefined,
        start: async () => void events.push(`${name} starts on ${secret.value}`),
        wait: () =>
          new Promise((resolve, reject) => {
            running = resolve;
            broken = reject;
          }),
        kill: async (id: string) => {
          failing.kill -= 1;
          if (failing.kill >= 0) throw new Error("docker went away");
          kills.push(id);
          events.push(`${name} killed`);
          if (options.fails?.wait === true) broken?.(new Error("the connection was cut"));
          running?.(137);
        },
        logs: async () => "",
        getArchive: async () => writeTar(wrote),
        remove: async () => undefined,
      },
      store,
      secrets: {
        describe: async (id: string) => ({
          exists: !/\/[2-5]$/.test(id),
          deleting: false,
          currentVersion: `v${secret.version}`,
          currentSince: new Date(0),
          auth: "chatgpt-login",
        }),
        read: async () => secret.value,
        write: async (_id: string, value: string) => {
          secret.value = value;
          secret.version += 1;
          events.push("refresh stored");
          return `v${secret.version}`;
        },
      },
      broker: {
        store,
        executionRunning: async (arn: string) => {
          if (running !== undefined && (failing.read -= 1) >= 0) {
            throw new Error("the database went away");
          }
          if (running !== undefined) {
            reads.push(arn);
            await options.fails?.slow;
          }
          return (await executions.status(arn)) === "RUNNING";
        },
        leaseTtlMs: 3_600_000,
        now: Date.now,
        newToken: () => `token-0123456789-${Math.random()}`,
        random: () => 0,
        audit: () => undefined,
        problem: () => undefined,
        personal: {
          providers: { p: { harness: "codex", authMethods: ["chatgpt-login"] } },
          problem: () => undefined,
          seal: sealWithFreshKey,
        },
      },
      holdsSlots: (arn: string) => executions.holdsSlots(arn, STOPPED_HOLD_MS),
      providers: [
        ...(person ? [] : [{ ...provider, credential: { secretId: "s", limit: 1 } }]),
        // A stopped review moves on to neither.
        ...(options.alone === true
          ? []
          : [
              {
                ...provider,
                id: "other",
                auth: "api-key",
                credential: { secretId: "s2", limit: 1 },
              },
            ]),
      ],
      personal: { providers: [{ ...provider, refresh: true }], leaseWaitMs: 60_000 },
      image: "sandbox",
      network: "sandbox",
      runnerId: `runner-${name}-${n}`,
      proxyUrl: "http://egress-proxy:3128",
      timeoutMs: 60_000,
      memoryBytes: 1 << 30,
      cpus: 1,
      leaseWaitMs: 60_000,
      sleep: async () => {
        await options.onWait?.();
        await new Promise((resolve) => void setTimeout(resolve, 20));
      },
      log: () => undefined,
    });
    const batch = {
      runId,
      index: 0,
      executionArn: arn,
      ...(person ? { person: { userId: USER, providers: ["p"] } } : {}),
    };
    return {
      runId,
      arn,
      kills,
      reads,
      start: () => runner(batch),
      started: () => vi.waitFor(() => expect(running).toBeDefined(), 5_000),
      /** The sandbox reviews the batch and exits. */
      finish: () => {
        const output = { version: 1, index: 0, transcriptKeys: [], findings: [] };
        wrote.push(entry(keys.batchOutput(0), JSON.stringify(output)));
        running?.(0);
      },
    };
  };
  const slot = person ? personLeaseKey(USER, 0, "p") : leaseKey("p", 0);
  return { review, events, secret, slot };
}

describe.each([
  ["shared", false],
  ["author's", true],
])("a review stopped while its sandbox runs on the %s sign-in (NIC-2523)", (_kind, person) => {
  it("is ended and its refresh stored before the next review takes the slot", async () => {
    const t = await deployment(person);
    const old = await t.review("old", { refreshes: true });
    const next = await t.review("next");
    const first = old.start();
    await old.started();
    await executions.stop(old.arn, "a newer push");

    // The next review asks first, several times, before the old one's runner has looked.
    const second = next.start();
    await new Promise((resolve) => void setTimeout(resolve, 200));
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    await next.started();
    expect(t.events).toEqual([
      `old starts on ${signIn("old")}`,
      "old killed",
      "refresh stored",
      `next starts on ${signIn("new")}`,
    ]);
    await first;
    // Still running, however often it's looked at.
    await vi.advanceTimersByTimeAsync(10 * WATCH_MS);
    expect(next.kills).toEqual([]);
    next.finish();
    await second;
    expect(await store.getTagged(t.slot)).toBeUndefined();
  });

  it.each([
    ["", {}],
    [", also when waiting for it fails", { fails: { wait: true } }],
    [", also with no other one to move on to", { alone: true }],
    [", also with neither", { alone: true, fails: { wait: true } }],
  ])("starts no other provider, and counts at the estimate%s", async (_when, options) => {
    const t = await deployment(person);
    const old = await t.review("old", options);
    const run = old.start();
    await old.started();
    await executions.stop(old.arn, "the pull request was closed");
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    await run;
    expect(t.events).toEqual([`old starts on ${signIn("old")}`, "old killed"]);
    const attempts = await readAttempts((key) => store.getText(key), old.runId, 0);
    expect(attempts.map((attempt) => attempt.outcome)).toEqual(person ? ["fell_back"] : []);
    expect(paidByPerson(attempts)).toBe(false);
    expect(await store.getText(runKeys(old.runId).batchUrls(0))).toBeDefined();
  });

  it("takes no slot when it's stopped while it waits for one, so it never started", async () => {
    const t = await deployment(person);
    const holder = await t.review("holder");
    const first = holder.start();
    await holder.started();
    const old = await t.review("old", {
      onWait: async () => {
        await executions.stop(old.arn, "a newer push");
        holder.finish();
        await first;
      },
    });
    await old.start();
    expect(t.events).toEqual([`holder starts on ${signIn("old")}`]);
    expect(await store.getTagged(t.slot)).toBeUndefined();
    expect(await store.getText(runKeys(old.runId).batchUrls(0))).toBeUndefined();
  });

  it("isn't ended on a failed read while it runs, and is on the next look after one", async () => {
    const t = await deployment(person);
    const old = await t.review("old", { fails: { read: 2, kill: 1 } });
    const run = old.start();
    await old.started();
    // Each look ends before the next starts.
    const look = async () => {
      await vi.advanceTimersByTimeAsync(WATCH_MS);
      await new Promise((resolve) => void setTimeout(resolve, 50));
    };
    await look();
    expect(old.kills).toEqual([]);
    await executions.stop(old.arn, "a newer push");
    await look(); // The read fails.
    await look(); // The kill fails.
    expect(old.kills).toEqual([]);
    await look();
    await run;
    expect(old.kills).toEqual(["old"]);
  });

  it("is looked at once at a time, however slow a read is", async () => {
    const t = await deployment(person);
    let answer = () => undefined as void;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    const old = await t.review("old", { fails: { slow } });
    const run = old.start();
    await old.started();
    await vi.advanceTimersByTimeAsync(3 * WATCH_MS);
    expect(old.reads).toHaveLength(1);
    answer();
    old.finish();
    await run;
  });

  it("gives its slot up after the limit when its runner never ends it", async () => {
    const t = await deployment(person);
    const old = await t.review("old", { fails: { kill: Infinity } });
    const next = await t.review("next");
    const first = old.start();
    await old.started();
    await executions.stop(old.arn, "a newer push");
    const second = next.start();
    await new Promise((resolve) => void setTimeout(resolve, 200));
    expect(t.events).toHaveLength(1);
    await db.execute(
      sql`update local_executions set updated_at = now() - ${`${STOPPED_HOLD_MS} ms`}::interval
          where arn = ${old.arn}`,
    );
    await next.started();
    next.finish();
    old.finish();
    await Promise.all([first, second]);
  });
});
