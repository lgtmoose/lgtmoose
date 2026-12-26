import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresQueue,
  localExecutionArn,
  postgresArtifactStore,
  postgresExecutions,
} from "./local.js";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { postgresRunners } from "./runners.js";
import { DEFAULT_TENANT_ID, tenants } from "./schema.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

// PGlite starts slowly, and more slowly while turbo runs other packages alongside.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("PostgresQueue", () => {
  it("hands out each group's messages one at a time, oldest first", async () => {
    const queue = new PostgresQueue(db, "order");
    await queue.send({ groupId: "pr-1", dedupeId: "a", body: "a1" });
    await queue.send({ groupId: "pr-1", dedupeId: "b", body: "a2" });
    await queue.send({ groupId: "pr-2", dedupeId: "c", body: "b1" });

    const first = await queue.receive(10, 60_000);
    expect(first.map((m) => m.body)).toEqual(["a1", "b1"]);
    // pr-1's second waits while its first is in flight.
    expect(await queue.receive(10, 60_000)).toEqual([]);

    await queue.ack(first[0]?.id ?? 0);
    const second = await queue.receive(10, 60_000);
    expect(second.map((m) => m.body)).toEqual(["a2"]);
  });

  it("drops a repeat of a dedupe ID, also after the first is done", async () => {
    const queue = new PostgresQueue(db, "dedupe");
    expect(await queue.send({ groupId: "g", dedupeId: "delivery-1", body: "x" })).toBe(true);
    expect(await queue.send({ groupId: "g", dedupeId: "delivery-1", body: "x" })).toBe(false);
    const [message] = await queue.receive(10, 60_000);
    await queue.ack(message?.id ?? 0);
    expect(await queue.send({ groupId: "g", dedupeId: "delivery-1", body: "x" })).toBe(false);
    // Other queues have their own IDs.
    expect(
      await new PostgresQueue(db, "other").send({
        groupId: "g",
        dedupeId: "delivery-1",
        body: "x",
      }),
    ).toBe(true);
  });

  it("hands a message out again when it isn't acknowledged in time, and holds its group", async () => {
    const queue = new PostgresQueue(db, "visibility");
    await queue.send({ groupId: "g", dedupeId: "1", body: "first" });
    await queue.send({ groupId: "g", dedupeId: "2", body: "second" });
    const [taken] = await queue.receive(1, 0);
    expect(taken?.receiveCount).toBe(1);
    // Its visibility has run out: it comes back before the group's next message.
    const again = await queue.receive(10, 60_000);
    expect(again.map((m) => [m.body, m.receiveCount])).toEqual([["first", 2]]);
  });

  it("retries a failed message later, still ahead of its group", async () => {
    const queue = new PostgresQueue(db, "retry");
    await queue.send({ groupId: "g", dedupeId: "1", body: "first" });
    await queue.send({ groupId: "g", dedupeId: "2", body: "second" });
    const [taken] = await queue.receive(1, 60_000);
    await queue.retryLater(taken?.id ?? 0, 0);
    expect((await queue.receive(10, 60_000)).map((m) => m.body)).toEqual(["first"]);
  });

  it("hides a retried message until its delay has passed", async () => {
    const queue = new PostgresQueue(db, "retry-delay");
    await queue.send({ groupId: "g", dedupeId: "1", body: "first" });
    await queue.send({ groupId: "g", dedupeId: "2", body: "second" });
    const [taken] = await queue.receive(1, 60_000);
    if (taken === undefined) throw new Error("no message");
    await queue.retryLater(taken.id, 60_000);
    // Still ahead of its group, and not due yet. A delay of 0 would hand it straight back.
    expect(await queue.receive(10, 60_000)).toEqual([]);
    const locked = await client.query<{ secs: string }>(
      "select extract(epoch from (locked_until - now())) as secs from job_queue where id = $1",
      [taken.id],
    );
    const secs = Number(locked.rows[0]?.secs);
    expect(secs).toBeGreaterThan(50);
    expect(secs).toBeLessThan(70);
  });

  it("dead-letters a message with its reason and lets its group go on", async () => {
    const queue = new PostgresQueue(db, "jobs-dl");
    const dead = new PostgresQueue(db, "dead-dl");
    await queue.send({ groupId: "g", dedupeId: "1", body: "bad" });
    await queue.send({ groupId: "g", dedupeId: "2", body: "good" });
    const [bad] = await queue.receive(1, 60_000);
    if (bad === undefined) throw new Error("no message");
    await queue.deadLetter(bad, dead, "not a job");
    expect((await queue.receive(10, 60_000)).map((m) => m.body)).toEqual(["good"]);
    const [letter] = await dead.receive(1, 60_000);
    expect(JSON.parse(letter?.body ?? "{}")).toEqual({
      queue: "jobs-dl",
      reason: "not a job",
      body: "bad",
    });
  });

  it("prunes only messages done long enough ago", async () => {
    const queue = new PostgresQueue(db, "prune");
    await queue.send({ groupId: "g", dedupeId: "1", body: "x" });
    await queue.send({ groupId: "g", dedupeId: "2", body: "y" });
    const [first] = await queue.receive(1, 60_000);
    await queue.ack(first?.id ?? 0);
    expect(await queue.prune(60_000)).toBe(0);
    expect(await queue.prune(-1)).toBe(1);
    // The waiting one is kept.
    expect((await queue.receive(10, 60_000)).map((m) => m.body)).toEqual(["y"]);
  });
});

describe("postgresArtifactStore", () => {
  const store = postgresArtifactStore(db);

  it("creates an object only when there's none, unless it holds exactly this body", async () => {
    const etag = await store.createText("claims/a", "mine");
    expect(etag).toMatch(/^".+"$/);
    // A retry of our own write counts.
    expect(await store.createText("claims/a", "mine")).toBe(etag);
    expect(await store.createText("claims/a", "theirs")).toBeUndefined();
    expect(await store.getTagged("claims/a")).toEqual({ text: "mine", etag });
  });

  it("replaces an object only while it's the version read", async () => {
    const first = (await store.createText("claims/b", "v1")) ?? "";
    const second = await store.replaceText("claims/b", "v2", first);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    // A stale ETag fails, unless the object already holds this body.
    expect(await store.replaceText("claims/b", "v3", first)).toBeUndefined();
    expect(await store.replaceText("claims/b", "v2", first)).toBe(second);
    expect(await store.replaceText("claims/missing", "x", first)).toBeUndefined();
    expect(await store.getText("claims/b")).toBe("v2");
  });

  it("deletes an object only while it's the version read", async () => {
    const etag = (await store.createText("claims/c", "x")) ?? "";
    await store.deleteIfMatch("claims/c", '"other"');
    expect(await store.getText("claims/c")).toBe("x");
    await store.deleteIfMatch("claims/c", etag);
    expect(await store.getText("claims/c")).toBeUndefined();
    expect(await store.createText("claims/c", "y")).toBeDefined();
  });

  it("puts text and files over what's there, each with a new ETag", async () => {
    await store.putText("runs/x/a.json", "1");
    const before = await store.getTagged("runs/x/a.json");
    await store.putText("runs/x/a.json", "2");
    const after = await store.getTagged("runs/x/a.json");
    expect(after?.text).toBe("2");
    expect(after?.etag).not.toBe(before?.etag);

    const dir = await mkdtemp(join(tmpdir(), "lgtmoose-artifacts-"));
    try {
      const path = join(dir, "checkout.tar.gz");
      await writeFile(path, Buffer.from([0, 1, 2, 255]));
      await store.putFile("runs/x/checkout.tar.gz", path, "application/gzip");
      expect(await store.getObject("runs/x/checkout.tar.gz")).toEqual({
        body: Buffer.from([0, 1, 2, 255]),
        contentType: "application/gzip",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deletes old objects under a prefix only", async () => {
    await store.putText("old/1", "x");
    await store.putText("keep/1", "x");
    expect(await store.deleteOlder("old/", new Date(Date.now() + 60_000))).toBe(1);
    expect(await store.getText("keep/1")).toBe("x");
  });
});

describe("postgresExecutions", () => {
  const executions = postgresExecutions(db);

  it("starts a name once, and again only while it runs with the same input", async () => {
    expect(await executions.start("pr-1-abc", { head: "abc" })).toEqual({ started: true });
    expect(await executions.start("pr-1-abc", { head: "abc" })).toEqual({ started: true });
    expect(await executions.start("pr-1-abc", { head: "other" })).toEqual({ started: false });
    const arn = executions.arnOf("pr-1-abc");
    expect(await executions.status(arn)).toBe("RUNNING");

    await executions.finish(arn, "SUCCEEDED");
    expect(await executions.start("pr-1-abc", { head: "abc" })).toEqual({ started: false });
  });

  it("reads the delivery an execution was started for, also once it ended", async () => {
    await executions.start("pr-4-abc", { deliveryId: "verify-plan-9" });
    const arn = executions.arnOf("pr-4-abc");
    await executions.finish(arn, "FAILED");
    expect(await executions.deliveryOf(arn)).toBe("verify-plan-9");
    await executions.start("pr-4-none", { head: "abc" });
    expect(await executions.deliveryOf(executions.arnOf("pr-4-none"))).toBeUndefined();
    await executions.finish(executions.arnOf("pr-4-none"), "SUCCEEDED");
    expect(await executions.deliveryOf(executions.arnOf("never"))).toBeUndefined();
  });

  it("stops only a running execution, and a stopped one stays stopped", async () => {
    await executions.start("pr-2-abc", {});
    const arn = executions.arnOf("pr-2-abc");
    await executions.stop(arn, "a newer push");
    expect(await executions.status(arn)).toBe("ABORTED");
    await executions.finish(arn, "SUCCEEDED");
    expect(await executions.status(arn)).toBe("ABORTED");
    expect(await executions.status(executions.arnOf("never"))).toBeUndefined();
  });

  it("hands each running execution to one runner, and finds those another runner left", async () => {
    await executions.start("pr-3-abc", {});
    const mine = await executions.claim("runner-a", 10);
    expect(mine.map((e) => e.name)).toContain("pr-3-abc");
    expect((await executions.claim("runner-b", 10)).map((e) => e.name)).not.toContain("pr-3-abc");
    const arn = executions.arnOf("pr-3-abc");
    // runner-a beats: its execution stays its own.
    const runners = postgresRunners(db);
    await runners.register("runner-a", "host-a");
    expect((await executions.takeOrphans("runner-b", 60_000)).map((e) => e.arn)).not.toContain(arn);
    // runner-a stopped a while ago: runner-b takes it, to fail it.
    await db.execute(
      sql`update local_runners set last_seen = now() - interval '5 minutes' where id = 'runner-a'`,
    );
    expect(await executions.takeOrphans("runner-b", 60_000)).toContainEqual({
      arn,
      previousOwner: "runner-a",
    });
    expect((await executions.get(arn))?.owner).toBe("runner-b");
    // Nobody takes their own.
    expect((await executions.takeOrphans("runner-b", 60_000)).map((e) => e.arn)).not.toContain(arn);
    // runner-a owns nothing now: its row goes; runner-b's live one stays.
    await runners.register("runner-b", "host-b");
    expect(await runners.pruneStale(60_000)).toBe(1);
    expect(await runners.live(60_000)).toEqual(new Set(["runner-b"]));
  });

  it("holds a stopped execution's slots until its runner is gone, or for the limit (NIC-2523)", async () => {
    const holds = (name: string) => executions.holdsSlots(executions.arnOf(name), 60_000);
    for (const name of ["hold-a", "hold-b", "hold-c"]) await executions.start(name, {});
    await executions.claim("runner-hold", 100);
    expect(await holds("hold-a")).toBe(true);
    for (const name of ["hold-a", "hold-b"]) {
      await executions.stop(executions.arnOf(name), "a newer push");
      expect(await holds(name)).toBe(true);
    }
    await db.execute(sql`
      update local_executions set updated_at = now() - interval '61 seconds' where name = 'hold-a'`);
    expect(await holds("hold-a")).toBe(false);
    // However long ago a running one was claimed.
    await db.execute(sql`
      update local_executions set updated_at = now() - interval '1 hour' where name = 'hold-c'`);
    expect(await holds("hold-c")).toBe(true);
    await executions.finish(executions.arnOf("hold-c"), "FAILED");
    expect(await holds("hold-c")).toBe(false);
    // Its runner has no row, so it's dead: another one has seen to its sandboxes.
    await executions.takeOrphans("runner-other", 60_000, "ABORTED");
    expect(await holds("hold-b")).toBe(false);
    // Stopped before any runner took it, and never started.
    await executions.start("hold-d", {});
    await executions.stop(executions.arnOf("hold-d"), "a newer push");
    expect(await holds("hold-d")).toBe(false);
    expect(await holds("never")).toBe(false);
  });

  it("hands out a stopped runner's stopped executions once (NIC-2492)", async () => {
    const runners = postgresRunners(db);
    await runners.register("runner-live", "host-a");
    const arns: Record<string, string> = {};
    for (const [n, name] of ["old", "new", "live", "mine", "ended"].entries()) {
      await executions.start(`stopped-${name}`, { n });
      const arn = (arns[name] = executions.arnOf(`stopped-${name}`));
      const owner = { live: "runner-live", mine: "runner-c" }[name] ?? "runner-gone";
      await executions.claim(owner, 100);
      expect(await executions.runningOf(owner)).toContain(arn);
      if (name === "ended") await executions.finish(arn, "SUCCEEDED");
      else await executions.stop(arn, "a newer push");
      expect(await executions.runningOf(owner)).not.toContain(arn);
    }
    // Stopped before any runner took it: it has nothing to settle.
    await executions.start("stopped-unclaimed", {});
    await executions.stop(executions.arnOf("stopped-unclaimed"), "a newer push");
    const take = () => executions.takeOrphans("runner-c", 60_000, "ABORTED");
    const gone = { previousOwner: "runner-gone" };
    const taken = await take();
    expect(taken).toHaveLength(2);
    expect(taken).toContainEqual({ arn: arns.old, ...gone });
    expect(taken).toContainEqual({ arn: arns.new, ...gone });
    expect(await take()).toEqual([]);
    expect(await executions.get(arns.new ?? "")).toMatchObject({ status: "ABORTED" });
    expect((await executions.get(arns.live ?? ""))?.owner).toBe("runner-live");

    // More than one pass takes: the latest first.
    await db.execute(sql`
      insert into local_executions (arn, name, input, status, owner, updated_at)
      select 'many-' || n, 'many-' || n, '{}', 'ABORTED', 'runner-gone', now() - make_interval(hours => n)
      from generate_series(1, 101) n`);
    const first = (await take()).map(({ arn }) => arn);
    expect(first).toHaveLength(100);
    expect(first).not.toContain("many-101");
    expect(await take()).toEqual([{ arn: "many-101", ...gone }]);
  });
});

describe("multi-tenant local stand-ins", () => {
  const TENANT_A = "11111111-1111-4111-8111-111111111111";
  const TENANT_B = "22222222-2222-4222-8222-222222222222";

  beforeAll(async () => {
    await db
      .insert(tenants)
      .values([
        {
          id: TENANT_A,
          githubInstallationId: 1001,
          login: "tenant-a",
          accountType: "Organization",
          plan: "pro",
        },
        {
          id: TENANT_B,
          githubInstallationId: 1002,
          login: "tenant-b",
          accountType: "Organization",
          plan: "pro",
        },
      ])
      .onConflictDoNothing();
  });

  it("computes localExecutionArn for DEFAULT_TENANT_ID and named tenants, and rejects bad tenant IDs", () => {
    expect(localExecutionArn("pr-1")).toBe("local:execution:pr-1");
    expect(localExecutionArn("pr-1", DEFAULT_TENANT_ID)).toBe("local:execution:pr-1");
    expect(localExecutionArn("pr-1", TENANT_B)).toBe(`local:execution:${TENANT_B}:pr-1`);
    expect(() => localExecutionArn("pr-1", "invalid")).toThrow(/Invalid tenant ID/);
    expect(() => new PostgresQueue(db, "jobs", "invalid")).toThrow(/Invalid tenant ID/);
    expect(() => postgresArtifactStore(db, "invalid")).toThrow(/Invalid tenant ID/);
    expect(() => postgresExecutions(db, "invalid")).toThrow(/Invalid tenant ID/);
  });

  it("isolates PostgresQueue messages and head-of-line group blocking across tenants", async () => {
    const queueA = new PostgresQueue(db, "mt-jobs", TENANT_A);
    const queueB = new PostgresQueue(db, "mt-jobs", TENANT_B);
    const deadA = new PostgresQueue(db, "mt-dead", TENANT_A);
    const deadB = new PostgresQueue(db, "mt-dead", TENANT_B);

    // Same groupId and dedupeId across two tenants must not collide or block each other.
    expect(await queueA.send({ groupId: "acme/shop#1", dedupeId: "d-1", body: "a1" })).toBe(true);
    expect(await queueB.send({ groupId: "acme/shop#1", dedupeId: "d-1", body: "b1" })).toBe(true);

    // Tenant A locks acme/shop#1; tenant B can still receive its own acme/shop#1 message.
    const takenA = await queueA.receive(10, 60_000);
    expect(takenA.map((m) => m.body)).toEqual(["a1"]);

    const takenB = await queueB.receive(10, 60_000);
    expect(takenB.map((m) => m.body)).toEqual(["b1"]);

    // Dead-lettering in tenant A stays isolated from tenant B.
    if (takenA[0] === undefined) throw new Error("missing A");
    await queueA.deadLetter(takenA[0], deadA, "bad");
    expect((await deadA.receive(10, 60_000)).map((m) => JSON.parse(m.body).body)).toEqual(["a1"]);
    expect(await deadB.receive(10, 60_000)).toEqual([]);

    if (takenB[0] === undefined) throw new Error("missing B");
    await queueB.ack(takenB[0].id);
    expect(await queueA.prune(-1)).toBe(1);
    expect(await queueB.prune(-1)).toBe(1);
  });

  it("isolates postgresArtifactStore keys across tenants", async () => {
    const storeA = postgresArtifactStore(db, TENANT_A);
    const storeB = postgresArtifactStore(db, TENANT_B);

    const etagA = await storeA.createText("claims/lock", "from-a");
    const etagB = await storeB.createText("claims/lock", "from-b");
    expect(etagA).toBeDefined();
    expect(etagB).toBeDefined();
    expect(etagA).not.toBe(etagB);

    expect(await storeA.getText("claims/lock")).toBe("from-a");
    expect(await storeB.getText("claims/lock")).toBe("from-b");

    // Replacing/deleting in tenant A does not affect tenant B's key.
    await storeA.delete("claims/lock");
    expect(await storeA.getText("claims/lock")).toBeUndefined();
    expect(await storeB.getText("claims/lock")).toBe("from-b");
  });

  it("isolates postgresExecutions with the same execution name across tenants", async () => {
    const execA = postgresExecutions(db, TENANT_A);
    const execB = postgresExecutions(db, TENANT_B);

    expect(execA.arnOf("pr-1")).toBe(`local:execution:${TENANT_A}:pr-1`);
    expect(execB.arnOf("pr-1")).toBe(`local:execution:${TENANT_B}:pr-1`);

    expect(await execA.start("pr-1", { tenant: "a" })).toEqual({ started: true });
    expect(await execB.start("pr-1", { tenant: "b" })).toEqual({ started: true });

    const claimedA = await execA.claim("runner-mt", 10);
    expect(claimedA.map((e) => e.arn)).toEqual([execA.arnOf("pr-1")]);
    expect(await execB.status(execB.arnOf("pr-1"))).toBe("RUNNING");

    await execA.finish(execA.arnOf("pr-1"), "SUCCEEDED");
    expect(await execA.status(execA.arnOf("pr-1"))).toBe("SUCCEEDED");
    expect(await execB.status(execB.arnOf("pr-1"))).toBe("RUNNING");
  });
});
