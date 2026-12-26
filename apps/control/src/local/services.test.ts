import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { egressAllowlist, parseDeployConfig } from "@lgtmoose/config";
import { PostgresQueue } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEAD_QUEUE } from "./runner.js";
import {
  SecretUnreadableError,
  fileCredentialSecrets,
  readSecretFile,
  secretFile,
} from "./secrets.js";
import {
  CONVERSATION_MAX_RECEIVES,
  CONVERSATION_RETRY_MS,
  consumeConversations,
  queueSender,
  sweep,
} from "./services.js";
import { checkEgressHosts, localSettings } from "./settings.js";

describe("the runner's services", () => {
  it("sends a check's re-run in its commit's group (NIC-2114)", async () => {
    const groups: string[] = [];
    const sender = queueSender({
      send: async (message) => {
        groups.push(message.groupId);
        return true;
      },
    });
    await sender.send({
      kind: "check_rerun",
      deliveryId: "d1",
      installationId: 1,
      repo: "acme/shop",
      sha: "a".repeat(40),
      checkRunId: 5,
      actor: "dev",
      receivedAt: "2026-11-15T00:00:00.000Z",
    });
    expect(groups).toEqual(["a".repeat(40)]);
  });

  it("sends jobs in their PR's group, deduplicated by delivery", async () => {
    const sent: unknown[] = [];
    const sender = queueSender({
      send: async (message) => {
        sent.push(message);
        return true;
      },
    });
    const job = {
      kind: "pr_opened" as const,
      deliveryId: "d1",
      installationId: 1,
      repo: "acme/shop",
      prNumber: 7,
      actor: "dev",
      receivedAt: "2026-11-15T00:00:00.000Z",
    };
    await sender.send(job);
    await sender.sendWith(job, { groupId: "g", dedupeId: "x" });
    expect(sent).toEqual([
      { groupId: "acme/shop#7", dedupeId: "d1", body: JSON.stringify(job) },
      { groupId: "g", dedupeId: "x", body: JSON.stringify(job) },
    ]);
  });

  it("acks handled conversation jobs and retries failed ones", async () => {
    const acked: number[] = [];
    const retried: number[] = [];
    const queue = {
      send: async () => true,
      receive: async () => [
        { id: 1, groupId: "a#1", body: "{}", receiveCount: 1 },
        { id: 2, groupId: "a#2", body: "{}", receiveCount: 1 },
      ],
      ack: async (id: number) => {
        acked.push(id);
      },
      retryLater: async (id: number) => {
        retried.push(id);
      },
      deadLetter: async () => {},
      prune: async () => 0,
    };
    const deps = { queue, dead: { name: DEAD_QUEUE }, log: () => {} };
    const handled = await consumeConversations(deps, async (records) => {
      expect(records.map((record) => record.attributes?.MessageGroupId)).toEqual(["a#1", "a#2"]);
      return { batchItemFailures: [{ itemIdentifier: "2" }] };
    });
    expect(handled).toBe(2);
    expect(acked).toEqual([1]);
    expect(retried).toEqual([2]);
  });

  it("sweeps artifacts and ended executions after 30 days, and prunes the queues", async () => {
    const calls: string[] = [];
    const now = new Date("2026-11-15T00:00:00.000Z");
    const result = await sweep({
      now: () => now,
      artifacts: {
        deleteOlder: async (prefix, before) => {
          calls.push(`artifacts ${prefix}|${before.toISOString()}`);
          return 3;
        },
      },
      executions: {
        pruneEnded: async (before) => {
          calls.push(`executions ${before.toISOString()}`);
          return 2;
        },
      },
      queues: [{ prune: async () => 1 }, { prune: async () => 4 }],
    });
    expect(result).toEqual({ artifacts: 3, executions: 2, messages: 5 });
    expect(calls).toEqual([
      "artifacts |2026-10-16T00:00:00.000Z",
      "executions 2026-10-16T00:00:00.000Z",
    ]);
  });
});

describe("a conversation job that always fails (NIC-2542)", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client);
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }, 60_000);
  afterAll(async () => {
    await client.close();
  });

  it("is given up on after half an hour, and lets its PR's later jobs go on", async () => {
    const queue = new PostgresQueue(db, "conversation");
    const dead = new PostgresQueue(db, DEAD_QUEUE);
    const waits: number[] = [];
    const logged: unknown[] = [];
    const deps = {
      // Due again at once, so the test waits for nothing.
      queue: {
        receive: (max: number, visibilityMs: number) => queue.receive(max, visibilityMs),
        ack: (id: number) => queue.ack(id),
        retryLater: async (id: number, delayMs: number) => {
          waits.push(delayMs);
          await queue.retryLater(id, 0);
        },
        deadLetter: queue.deadLetter.bind(queue),
      },
      dead,
      log: (...entry: unknown[]) => void logged.push(entry),
    };
    const handled: string[] = [];
    const round = () =>
      consumeConversations(deps, async (records) => {
        handled.push(...records.map(({ body }) => body));
        return {
          batchItemFailures: records
            .filter(({ body }) => body === "bad")
            .map(({ messageId }) => ({ itemIdentifier: messageId })),
        };
      });
    const send = (dedupeId: string, body: string) =>
      queue.send({ groupId: "acme/shop#7", dedupeId, body });
    await send("webhook", "bad");
    await send("later", "good");

    for (let i = 1; i < CONVERSATION_MAX_RECEIVES; i += 1) await round();
    expect(handled).not.toContain("good");
    expect(await dead.receive(10, 0)).toEqual([]);
    // As long as SQS and its five receives, six minutes apart, give on AWS.
    expect(new Set(waits)).toEqual(new Set([CONVERSATION_RETRY_MS]));
    expect(waits.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThan(29 * 60_000);

    await round();
    await round();
    expect(handled.filter((body) => body === "bad")).toHaveLength(CONVERSATION_MAX_RECEIVES);
    expect(handled.at(-1)).toBe("good");
    const [given] = await dead.receive(10, 60_000);
    expect(given?.groupId).toBe("acme/shop#7");
    expect(JSON.parse(given?.body ?? "")).toEqual({
      queue: "conversation",
      reason: `failed ${CONVERSATION_MAX_RECEIVES} times`,
      body: "bad",
    });
    expect(logged).toEqual([
      [
        "conversation job dead-lettered",
        { messageId: 1, group: "acme/shop#7", receives: CONVERSATION_MAX_RECEIVES },
      ],
    ]);

    // Its own delivery isn't taken again, as the job queue's isn't. Another one is: the
    // reconciler's job for the comment, or the person's next comment.
    expect(await send("webhook", "bad")).toBe(false);
    expect(await send("reconcile", "again")).toBe(true);
    await round();
    expect(handled.at(-1)).toBe("again");
  });
});

describe("the runner's settings", () => {
  const base = {
    region: "us-east-1",
    allowedOrgs: ["acme"],
    providers: [
      { id: "claude", harness: "claude-code", auth: "oauth-token" },
      { id: "chatgpt", harness: "codex", auth: "chatgpt-login" },
    ],
  };

  it("orders providers reviewer first, with their credentials and limits", () => {
    const settings = localSettings(parseDeployConfig({ ...base, roles: { reviewer: "chatgpt" } }));
    expect(settings.providers.map((provider) => [provider.id, provider.credential])).toEqual([
      ["chatgpt", { secretId: "lgtmoose/provider/chatgpt", limit: 1 }],
      ["claude", { secretId: "lgtmoose/provider/claude", limit: 2 }],
    ]);
    expect(settings.verifierProviders.map((provider) => [provider.id, provider.model])).toEqual([
      ["claude", "opus"],
      ["chatgpt", "default"],
    ]);
    expect(settings.embeddings).toEqual({ provider: "none" });
    expect(settings.tickets).toEqual({ provider: "none" });
  });

  it("gives shared and personal providers their effort, and none to a provider without", () => {
    const settings = localSettings(
      parseDeployConfig({
        ...base,
        providers: [
          { ...base.providers[0]!, effort: { standard: "max" } },
          base.providers[1]!,
          {
            id: "mine",
            harness: "claude-code",
            credentials: "personal",
            auth: "oauth-token",
            effort: { deep: "high" },
          },
        ],
      }),
    );
    expect(settings.providers.map((provider) => [provider.id, provider.effort])).toEqual([
      ["claude", { standard: "max" }],
      ["chatgpt", undefined],
    ]);
    expect(settings.personalProviders.map((provider) => provider.effort)).toEqual([
      { deep: "high" },
    ]);
  });

  it("gives the verifier a personal chain of its own: roles.verifier first, deep-tier models", () => {
    const settings = localSettings(
      parseDeployConfig({
        ...base,
        providers: [
          ...base.providers,
          { id: "mine", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
          { id: "my-codex", harness: "codex", credentials: "personal", auth: "api-key" },
        ],
        roles: { verifier: "my-codex" },
      }),
    );
    expect(settings.personalProviders.map((provider) => provider.id)).toEqual(["mine", "my-codex"]);
    expect(settings.personalVerifierProviders.map((provider) => provider.id)).toEqual([
      "my-codex",
      "mine",
    ]);
    expect(settings.personalVerifierProviders[1]?.model).toBe("opus");
    // A person's credential comes from the broker, never a provider's secret.
    expect(settings.personalVerifierProviders.every((p) => p.credential === undefined)).toBe(true);
    expect(localSettings(parseDeployConfig(base)).personalVerifierProviders).toEqual([]);
  });

  it("runs a config with only personal providers: no shared chain, the reviewer's model from a personal one", () => {
    const parsed = parseDeployConfig({
      ...base,
      providers: [
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        {
          id: "claude",
          harness: "claude-code",
          credentials: "personal",
          auth: "oauth-token",
          models: { standard: "sonnet" },
        },
      ],
      roles: { reviewer: "claude" },
    });
    const settings = localSettings(parsed);
    expect(settings.providers).toEqual([]);
    expect(settings.verifierProviders).toEqual([]);
    expect(settings.personalProviders.map((provider) => provider.id)).toEqual(["claude", "codex"]);
    expect(settings.reviewerModel).toBe("sonnet");
    // The verifier still has the author's chain, for runs that wait on them.
    expect(
      settings.personalVerifierProviders.map((provider) => [provider.id, provider.model]),
    ).toEqual([
      ["codex", "default"],
      ["claude", "opus"],
    ]);
  });

  it("checks the proxy's allowlist against the config", () => {
    const config = parseDeployConfig(base);
    const want = egressAllowlist(config);
    expect(() => checkEgressHosts(config, ` ${want.join(" , ").toUpperCase()} `)).not.toThrow();
    expect(() => checkEgressHosts(config, want.slice(1).join(","))).toThrow(/Set it to/);
    expect(() => checkEgressHosts(config, [...want, "evil.example"].join(","))).toThrow(
      /doesn't match/,
    );
  });

  it("refuses providers that need a cloud account", () => {
    expect(() =>
      localSettings(
        parseDeployConfig({
          ...base,
          providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
        }),
      ),
    ).toThrow(/can't use claude \(bedrock\)/);
  });
});

describe("secret files", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-secrets-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps each secret in a file named after it, and refuses other names", () => {
    expect(secretFile(dir, "lgtmoose/github-app")).toBe(join(dir, "lgtmoose__github-app"));
    for (const bad of ["../x", "..", ".hidden", "a b", "a\\b"]) {
      expect(() => secretFile(dir, bad)).toThrow(/Not a secret name/);
    }
  });

  it("reads, versions and replaces a credential", async () => {
    const secrets = fileCredentialSecrets(dir);
    expect(await readSecretFile(dir, "lgtmoose/providers/x")).toBeUndefined();
    expect((await secrets.describe("lgtmoose/providers/x")).exists).toBe(false);
    await writeFile(secretFile(dir, "lgtmoose/providers/x"), "token-1\n");
    const before = await secrets.describe("lgtmoose/providers/x");
    expect(before.exists).toBe(true);
    expect(await secrets.read("lgtmoose/providers/x")).toBe("token-1");
    const version = await secrets.write("lgtmoose/providers/x", "token-2", "req");
    expect(version).not.toBe(before.currentVersion);
    expect((await secrets.describe("lgtmoose/providers/x")).currentVersion).toBe(version);
    expect(await readFile(secretFile(dir, "lgtmoose/providers/x"), "utf8")).toBe("token-2");
    expect((await stat(secretFile(dir, "lgtmoose/providers/x"))).mode & 0o777).toBe(0o600);
  });

  // Root reads any file, so this needs an ordinary user (as in CI).
  it.skipIf(process.getuid?.() === 0)(
    "says a person's token is there but unreadable, naming the file and never the value",
    async () => {
      const personDir = join(dir, "person");
      await mkdir(personDir);
      const file = secretFile(personDir, "lgtmoose/person/42");
      await writeFile(file, "sk-ant-oat01-SECRET-VALUE", { mode: 0o000 });
      const secrets = fileCredentialSecrets(dir, { personDir });
      const error = await secrets.describe("lgtmoose/person/42").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SecretUnreadableError);
      expect((error as Error).name).toBe("SecretUnreadable");
      expect((error as Error).message).toContain(file);
      expect((error as Error).message).toContain("chown 10001");
      expect((error as Error).message).not.toContain("SECRET-VALUE");
    },
  );
});
