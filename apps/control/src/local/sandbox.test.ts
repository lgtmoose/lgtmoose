import { personRefreshKey, runKeys, type BatchOutput } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import { personLeaseKey, sealWithFreshKey, type CredentialSecrets } from "../credentials.js";
import type { SandboxContainer } from "./docker.js";
import {
  PERSON_LIMITED_ROUNDS,
  PERSON_LIMITED_WAIT_MS,
  dockerBatchRunner,
  LOCAL_BATCH_ORIGIN,
  removeStrandedSandboxes,
  type SandboxProvider,
} from "./sandbox.js";
import { readTar, writeTar } from "./tar.js";

const RUN = "0f0f0f0f-1111-4222-8333-444455556666";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeffff0000";

/** An in-memory artifact store with the conditional writes the broker's leases use. */
function memoryStore() {
  const objects = new Map<string, { body: Buffer; etag: string }>();
  let n = 0;
  const etag = () => `e${(n += 1)}`;
  return {
    objects,
    async getText(key: string) {
      return objects.get(key)?.body.toString("utf8");
    },
    async putText(key: string, body: string) {
      objects.set(key, { body: Buffer.from(body), etag: etag() });
    },
    async getObject(key: string) {
      const object = objects.get(key);
      return object === undefined ? undefined : { body: object.body };
    },
    async createText(key: string, body: string) {
      if (objects.has(key)) return undefined;
      const tag = etag();
      objects.set(key, { body: Buffer.from(body), etag: tag });
      return tag;
    },
    async replaceText(key: string, body: string, current: string) {
      if (objects.get(key)?.etag !== current) return undefined;
      const tag = etag();
      objects.set(key, { body: Buffer.from(body), etag: tag });
      return tag;
    },
    async getTagged(key: string) {
      const object = objects.get(key);
      return object === undefined ? undefined : { text: object.body.toString(), etag: object.etag };
    },
    async deleteIfMatch(key: string, current: string) {
      if (objects.get(key)?.etag === current) objects.delete(key);
    },
  };
}

interface Created {
  id: string;
  spec: SandboxContainer;
  copiedIn: Map<string, Buffer>;
  removed: boolean;
}

/**
 * A Docker stand-in. `behave` plays the sandbox: given the files copied in and the container's
 * environment, it returns the files the sandbox wrote, keyed by name under `io/`.
 */
function fakeDocker(
  behave: (files: Map<string, Buffer>, env: Record<string, string>) => Record<string, string>,
) {
  const created: Created[] = [];
  const written = new Map<string, Record<string, string>>();
  return {
    created,
    docker: {
      async createSandbox(spec: SandboxContainer) {
        const id = `c${created.length + 1}`;
        created.push({ id, spec, copiedIn: new Map(), removed: false });
        return id;
      },
      async putArchive(id: string, _path: string, tar: Buffer) {
        const container = created.find((c) => c.id === id);
        for (const [name, body] of readTar(tar, 1e9)) container?.copiedIn.set(name, body);
      },
      async start(id: string) {
        const container = created.find((c) => c.id === id);
        if (container !== undefined)
          written.set(id, behave(container.copiedIn, container.spec.env));
      },
      async wait() {
        return 0;
      },
      async logs() {
        return "";
      },
      async getArchive(id: string) {
        const files = written.get(id) ?? {};
        return writeTar(
          Object.entries(files).map(([name, body]) => ({
            name: `io/${name}`,
            body: Buffer.from(body),
            mode: 0o600,
            uid: 10001,
            gid: 10001,
          })),
        );
      },
      async remove(id: string) {
        const container = created.find((c) => c.id === id);
        if (container !== undefined) container.removed = true;
      },
    },
  };
}

const keys = runKeys(RUN);
const name = (key: string) => encodeURIComponent(key);

function output(overrides: Partial<BatchOutput>): string {
  return JSON.stringify({ version: 1, index: 0, transcriptKeys: [], ...overrides });
}

const secrets = (values: Record<string, string>): CredentialSecrets => ({
  async describe(secretId) {
    const value = values[secretId];
    return {
      exists: value !== undefined,
      deleting: false,
      currentVersion: value === undefined ? undefined : `v-${value.length}`,
      currentSince: new Date(0),
      // A personal provider's secret carries its auth method as a tag.
      ...(/^lgtmoose\/person\/\d+\/./.test(secretId) ? { auth: "oauth-token" } : {}),
    };
  },
  async read(secretId) {
    const value = values[secretId];
    if (value === undefined) throw new Error("missing");
    return value;
  },
  async write() {
    return "v2";
  },
});

const claude: SandboxProvider = {
  id: "claude",
  harness: "claude-code",
  auth: "oauth-token",
  model: "default",
  fastModel: "default",
  credential: { secretId: "lgtmoose/providers/claude", limit: 2 },
};
const codex: SandboxProvider = {
  id: "codex",
  harness: "codex",
  auth: "api-key",
  model: "default",
  fastModel: "default",
  credential: { secretId: "lgtmoose/providers/codex", limit: 2 },
};

async function setup(
  providers: SandboxProvider[],
  behave: Parameters<typeof fakeDocker>[0],
  options?: { input?: string; verifierProviders?: SandboxProvider[] },
) {
  const store = memoryStore();
  await store.putText(keys.batchInput(0), options?.input ?? '{"input":true}');
  await store.putText(keys.checkout, "tarball");
  // Another run's objects, which no container may see.
  await store.putText(runKeys(OTHER).batchInput(0), "other run");
  const fake = fakeDocker(behave);
  const logs: string[] = [];
  const runner = dockerBatchRunner({
    docker: fake.docker,
    store,
    secrets: secrets({
      "lgtmoose/providers/claude": "claude-token",
      "lgtmoose/providers/codex": "codex-key",
    }),
    broker: {
      store,
      executionRunning: async () => true,
      leaseTtlMs: 60_000,
      now: Date.now,
      newToken: () => "token-0123456789abcdef",
      random: () => 0,
      audit: () => undefined,
      problem: () => undefined,
    },
    providers,
    ...(options?.verifierProviders === undefined
      ? {}
      : { verifierProviders: options.verifierProviders }),
    image: "lgtmoose-sandbox:test",
    network: "lgtmoose-sandbox",
    runnerId: "runner-test",
    proxyUrl: "http://egress-proxy:3128",
    timeoutMs: 60_000,
    memoryBytes: 1 << 30,
    cpus: 1,
    leaseWaitMs: 0,
    sleep: async () => undefined,
    log: (message) => logs.push(message),
  });
  return { store, fake, logs, run: () => runner({ runId: RUN, index: 0, executionArn: "arn" }) };
}

describe("the docker batch runner", () => {
  it("copies in only its batch, gives only its provider's credential, and stores the output", async () => {
    const t = await setup([claude], () => ({
      [name(keys.batchOutput(0))]: output({ findings: [] }),
      // Not something the sandbox may write: dropped.
      [name(keys.batchInput(0))]: "tampered",
      [name(runKeys(OTHER).batchInput(0))]: "tampered",
    }));
    await t.run();

    const [container] = t.fake.created;
    expect([...(container?.copiedIn.keys() ?? [])].sort()).toEqual(
      [keys.batchUrls(0), keys.batchInput(0), keys.checkout].map((key) => `io/${name(key)}`).sort(),
    );
    expect(container?.spec).toMatchObject({
      network: "lgtmoose-sandbox",
      batchPath: "/batch",
      labels: { "lgtmoose.sandbox": "1", "lgtmoose.runner": "runner-test", "lgtmoose.run": RUN },
    });
    expect(container?.spec.env).toMatchObject({
      LGTMOOSE_PROVIDER: "claude",
      LGTMOOSE_PROVIDER_CREDENTIAL: "claude-token",
      LGTMOOSE_BATCH_DIR: "/batch/io",
      LGTMOOSE_BATCH_URLS: `${LOCAL_BATCH_ORIGIN}/${name(keys.batchUrls(0))}`,
      HTTPS_PROXY: "http://egress-proxy:3128",
    });
    expect(Object.values(container?.spec.env ?? {}).join(" ")).not.toContain("codex-key");
    expect(Object.keys(container?.spec.env ?? {}).some((key) => /GITHUB/.test(key))).toBe(false);
    // The URL set names only this batch's objects, by local URL.
    const urls = JSON.parse((await t.store.getText(keys.batchUrls(0))) ?? "{}") as Record<
      string,
      string
    >;
    expect(urls.input).toBe(`${LOCAL_BATCH_ORIGIN}/${name(keys.batchInput(0))}`);

    expect(JSON.parse((await t.store.getText(keys.batchOutput(0))) ?? "{}")).toMatchObject({
      findings: [],
    });
    expect(await t.store.getText(keys.batchInput(0))).toBe('{"input":true}');
    expect(await t.store.getText(runKeys(OTHER).batchInput(0))).toBe("other run");
    expect(container?.removed).toBe(true);
    // The lease was given back.
    expect([...t.store.objects.keys()].some((key) => key.startsWith("credentials/leases/"))).toBe(
      false,
    );
  });

  it("falls back to the next provider on a limit, and stops when one reviews", async () => {
    const t = await setup([claude, codex], (_files, env) =>
      env.LGTMOOSE_PROVIDER === "claude"
        ? { [name(keys.batchOutput(0))]: output({ error: "rate_limit: slow down" }) }
        : { [name(keys.batchOutput(0))]: output({ findings: [] }) },
    );
    await t.run();
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual(["claude", "codex"]);
    expect(t.fake.created.every((c) => c.removed)).toBe(true);
    expect(JSON.parse((await t.store.getText(keys.batchOutput(0))) ?? "{}")).toMatchObject({
      findings: [],
    });
  });

  it("doesn't fall back on a failure another provider would have too", async () => {
    const t = await setup([claude, codex], () => ({
      [name(keys.batchOutput(0))]: output({ error: "timeout: the model ran out of time" }),
    }));
    await t.run();
    expect(t.fake.created).toHaveLength(1);
  });

  it("runs a verifier batch on the verifier chain's deep model", async () => {
    const t = await setup(
      [{ ...claude, model: "sonnet" }],
      () => ({ [name(keys.batchOutput(0))]: output({ verdicts: [] }) }),
      {
        input: JSON.stringify({ role: "verifier" }),
        verifierProviders: [{ ...claude, model: "opus" }],
      },
    );
    await t.run();
    expect(t.fake.created).toHaveLength(1);
    expect(t.fake.created[0]?.spec.env).toMatchObject({
      LGTMOOSE_PROVIDER: "claude",
      LGTMOOSE_MODEL: "opus",
    });
  });

  it("moves on when no output comes back, and removes the container", async () => {
    const t = await setup([claude, codex], (_files, env) =>
      env.LGTMOOSE_PROVIDER === "claude"
        ? {}
        : { [name(keys.batchOutput(0))]: output({ findings: [] }) },
    );
    await t.run();
    expect(t.fake.created).toHaveLength(2);
    expect(t.fake.created.every((c) => c.removed)).toBe(true);
  });
});

describe("removeStrandedSandboxes", () => {
  it("removes this runner's and stopped runners' sandboxes, never a live runner's", async () => {
    const containers = [
      { id: "mine", labels: { "lgtmoose.sandbox": "1", "lgtmoose.runner": "runner-a" } },
      { id: "live", labels: { "lgtmoose.sandbox": "1", "lgtmoose.runner": "runner-b" } },
      { id: "stale", labels: { "lgtmoose.sandbox": "1", "lgtmoose.runner": "runner-c" } },
      // Started before sandboxes were labelled with their runner.
      { id: "unlabelled", labels: { "lgtmoose.sandbox": "1" } },
    ];
    const removed: string[] = [];
    const docker = {
      listByLabel: async (label: string) => (label === "lgtmoose.sandbox=1" ? containers : []),
      remove: async (id: string) => {
        removed.push(id);
      },
    };
    const live = new Set(["runner-a", "runner-b"]);
    expect(await removeStrandedSandboxes(docker, "runner-a", live)).toBe(3);
    expect(removed.sort()).toEqual(["mine", "stale", "unlabelled"]);
  });
});

describe("a PR author's own token under docker compose (NIC-1230)", () => {
  const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";
  const USER = 583231;

  function failingDescribe<T extends { describe: (id: string) => Promise<unknown> }>(
    inner: T,
    failing: string | undefined,
  ): T {
    if (failing === undefined) return inner;
    return {
      ...inner,
      describe: async (id: string) => {
        if (id === failing) throw Object.assign(new Error("no answer"), { name: "EIO" });
        return inner.describe(id);
      },
    };
  }

  async function personSetup(
    stored: boolean,
    behave: (files: Map<string, Buffer>, env: Record<string, string>) => Record<string, string>,
    options: {
      second?: boolean;
      person?: Record<string, unknown>;
      slept?: number[];
      refresh?: boolean;
      /** A secret whose describe fails, as a passing error would. */
      describeFails?: string;
      /** A lease object that can't be written: the acquire throws. */
      leaseFails?: string;
      /** How many wait rounds; 2 by default. */
      rounds?: number;
    } = {},
  ) {
    const store = Object.assign(memoryStore(), {
      async delete(key: string) {
        store.objects.delete(key);
      },
    });
    const create = store.createText.bind(store);
    store.createText = async (key: string, body: string) => {
      if (key === options.leaseFails) throw Object.assign(new Error("S3 down"), { name: "EIO" });
      return create(key, body);
    };
    for (let index = 0; index < 8; index += 1) {
      await store.putText(keys.batchInput(index), '{"input":true}');
    }
    await store.putText(keys.checkout, "tarball");
    const fake = fakeDocker(behave);
    const audit: string[] = [];
    const runner = dockerBatchRunner({
      docker: fake.docker,
      store,
      secrets: failingDescribe(
        secrets({
          "lgtmoose/providers/codex": "codex-key",
          ...(stored ? { [`lgtmoose/person/${USER}`]: TOKEN } : {}),
          ...(options.second === true ? { [`lgtmoose/person/${USER}/claude-two`]: TOKEN } : {}),
        }),
        options.describeFails,
      ),
      broker: {
        store,
        executionRunning: async () => true,
        leaseTtlMs: 60_000,
        now: Date.now,
        newToken: () => "token-0123456789abcdef",
        random: () => 0,
        audit: (event, fields) => audit.push(`${event} ${JSON.stringify(fields)}`),
        problem: () => undefined,
        personal: {
          providers: {
            "claude-personal": {
              harness: "claude-code",
              authMethods: ["oauth-token"],
              concurrency: 1,
            },
            "claude-two": { harness: "claude-code", authMethods: ["oauth-token"], concurrency: 1 },
          },
          problem: () => undefined,
          seal: sealWithFreshKey,
        },
      },
      providers: [codex],
      personal: {
        providers: [
          {
            id: "claude-personal",
            harness: "claude-code",
            auth: "oauth-token",
            model: "sonnet",
            fastModel: "haiku",
            ...(options.refresh === true ? { refresh: true } : {}),
          },
          ...(options.second === true
            ? [
                {
                  id: "claude-two",
                  harness: "claude-code" as const,
                  auth: "oauth-token" as const,
                  model: "opus",
                  fastModel: "haiku",
                },
              ]
            : []),
        ],
        leaseWaitMs: 0,
        limitedRounds: options.rounds ?? 2,
      },
      image: "lgtmoose-sandbox:test",
      network: "lgtmoose-sandbox",
      runnerId: "runner-test",
      proxyUrl: "http://egress-proxy:3128",
      timeoutMs: 60_000,
      memoryBytes: 1 << 30,
      cpus: 1,
      leaseWaitMs: 0,
      sleep: async (ms: number) => {
        options.slept?.push(ms);
      },
      log: () => undefined,
    });
    const run = (index = 0) =>
      runner({
        runId: RUN,
        index,
        executionArn: "arn",
        person: { userId: USER, ...options.person },
      });
    return { store, fake, audit, run };
  }

  it("tries an exhausted token on the first batch only: the next batches go straight to the providers", async () => {
    const t = await personSetup(true, (_files, env) => ({
      [name(keys.batchOutput(0))]:
        env.LGTMOOSE_HARNESS === "claude-code"
          ? output({ error: "plan_limit: usage limit reached" })
          : output({ findings: [] }),
    }));
    await t.run(0);
    await t.run(1);
    await t.run(2);
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual([
      "claude-code",
      "codex",
      "codex",
      "codex",
    ]);
    expect(
      t.audit.filter((line) => line.startsWith("personal credential lease taken")),
    ).toHaveLength(1);
  });

  it("reviews on the author's token, handed over sealed, never in the container's environment", async () => {
    const t = await personSetup(true, () => ({
      [name(keys.batchOutput(0))]: output({ findings: [] }),
    }));
    await t.run();
    expect(t.fake.created).toHaveLength(1);
    const [container] = t.fake.created;
    expect(container?.spec.env).toMatchObject({
      // The sandbox opens a handoff only for the provider it names.
      LGTMOOSE_PROVIDER: "claude-personal",
      LGTMOOSE_HARNESS: "claude-code",
      LGTMOOSE_AUTH: "oauth-token",
      LGTMOOSE_CREDENTIAL_SOURCE: "handoff",
      LGTMOOSE_MODEL: "sonnet",
    });
    expect(container?.spec.env).not.toHaveProperty("LGTMOOSE_PROVIDER_CREDENTIAL");
    expect(JSON.stringify(container?.spec)).not.toContain(TOKEN);
    // The sealed handoff is copied in with the batch, and gone from the store after.
    const sealed = [...(container?.copiedIn.entries() ?? [])].find(([file]) =>
      file.includes(encodeURIComponent("credentials/handoffs/")),
    );
    expect(sealed?.[1].toString()).not.toContain(TOKEN);
    expect([...t.store.objects.keys()].some((key) => key.startsWith("credentials/handoffs/"))).toBe(
      false,
    );
    // The broker log and the batch's record show it ran on the person's token.
    expect(t.audit.some((line) => line.startsWith("personal credential lease taken"))).toBe(true);
    expect(t.audit.join("\n")).not.toContain(TOKEN);
    expect(await t.store.getText(keys.batchAttempt(0, 0))).toContain('"outcome":"reviewed"');
  });

  it("takes a person's refresh under their provider's own key, never the shared one", async () => {
    const personKey = personRefreshKey(RUN, 0, "claude-personal");
    const t = await personSetup(
      true,
      () => ({
        [name(keys.batchOutput(0))]: output({ findings: [] }),
        [name(personKey)]: "handed back",
        // The shared providers' key: not one this attempt may write.
        [name(keys.batchCredential(0))]: "tampered",
      }),
      { refresh: true },
    );
    await t.run();
    const urls = JSON.parse((await t.store.getText(keys.batchUrls(0))) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(urls.credential).toBe(`${LOCAL_BATCH_ORIGIN}/${name(personKey)}`);
    expect(await t.store.getText(personKey)).toBe("handed back");
    expect(await t.store.getText(keys.batchCredential(0))).toBeUndefined();
  });

  it("falls back to the providers after a plan limit, and when the author stored no token", async () => {
    let calls = 0;
    const t = await personSetup(true, () => {
      calls += 1;
      return {
        [name(keys.batchOutput(0))]:
          calls === 1
            ? output({ error: "plan_limit: usage limit reached" })
            : output({ findings: [] }),
      };
    });
    await t.run();
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual([
      "claude-code",
      "codex",
    ]);
    expect(await t.store.getText(keys.batchAttempt(0, 0))).toContain('"reason":"plan_limit"');
    expect(await t.store.getText(keys.batchAttempt(0, 1))).toContain('"outcome":"reviewed"');

    const none = await personSetup(false, () => ({
      [name(keys.batchOutput(0))]: output({ findings: [] }),
    }));
    await none.run();
    expect(none.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["codex"]);
  });

  it("moves a limit or refusal straight to the shared providers, with whenLimited shared", async () => {
    const person = { providers: ["claude-personal", "claude-two"], moveOnWhenLimited: true };
    for (const error of ["plan_limit: usage limit reached", "auth: the token was refused"]) {
      const slept: number[] = [];
      const t = await personSetup(
        true,
        (_files, env) => ({
          [name(keys.batchOutput(0))]:
            env.LGTMOOSE_PROVIDER === "claude-personal"
              ? output({ error })
              : output({ findings: [] }),
        }),
        { second: true, person, slept },
      );
      await t.run();
      // The first personal credential, then the shared provider: never the second, no wait.
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual([
        "claude-personal",
        "codex",
      ]);
      expect(slept).toEqual([]);
    }
    // Refused for auth, the first cools down: the run's next batch finds it stored but not
    // usable, and goes to the shared providers too, not the second personal one.
    const refused = await personSetup(
      true,
      (_files, env) => ({
        [name(keys.batchOutput(0))]:
          env.LGTMOOSE_PROVIDER === "claude-personal"
            ? output({ error: "auth: token revoked" })
            : output({ findings: [] }),
      }),
      { second: true, person },
    );
    await refused.run(0);
    const before = refused.fake.created.length;
    await refused.run(1);
    expect(refused.fake.created.slice(before).map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual([
      "codex",
    ]);
  });

  it("waits on the first credential the author has when it's limited, with whenLimited wait", async () => {
    const limitedFirst = () => ({
      [name(keys.batchOutput(0))]: output({ error: "plan_limit: usage limit reached" }),
    });
    const person = {
      providers: ["claude-personal", "claude-two"],
      waitWhenLimited: true,
      stayWhenLimited: true,
    };
    // The author stored only the second: the first is skipped, and the second is the one used.
    const second = await personSetup(
      false,
      () => ({
        [name(keys.batchOutput(0))]: output({ findings: [] }),
      }),
      { second: true, person },
    );
    await second.run();
    expect(second.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).toEqual(["opus"]);

    // Both stored, the first limited: each round waits on it, never the second, then shared.
    const slept: number[] = [];
    const stay = await personSetup(true, limitedFirst, { second: true, person, slept });
    await stay.run();
    expect(stay.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).not.toContain("opus");
    expect(slept).toContain(PERSON_LIMITED_WAIT_MS);

    // Both stored, the first gives no usable output (not a limit): on to the shared providers,
    // never the second personal one.
    const unusable = await personSetup(true, () => ({}), { second: true, person });
    await unusable.run();
    const models = unusable.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL);
    expect(models[0]).toBe("sonnet");
    expect(models).not.toContain("opus");
    expect(unusable.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toContain("codex");

    // Both stored, the first refused for auth: it cools down, and the next batch finds it
    // stored but not usable. That ends the personal chain too: the shared providers, not the
    // second personal one.
    const refused = await personSetup(
      true,
      (_files, env) => ({
        [name(keys.batchOutput(0))]:
          env.LGTMOOSE_HARNESS === "codex"
            ? output({ findings: [] })
            : output({ error: "auth: token revoked" }),
      }),
      { second: true, person },
    );
    await refused.run(0);
    const before = refused.fake.created.length;
    await refused.run(1);
    const later = refused.fake.created.slice(before).map((c) => c.spec.env.LGTMOOSE_HARNESS);
    expect(later).toEqual(["codex"]);
    expect(refused.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).not.toContain("opus");

    // Both stored, the first's secret can't be described for now: it may be stored, so the
    // personal chain ends there, never the second personal one.
    const undescribed = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      { second: true, person, describeFails: `lgtmoose/person/${USER}/claude-personal` },
    );
    await undescribed.run();
    expect(undescribed.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["codex"]);

    // Both stored, the first's lease can't be taken (the broker threw): nothing was used, but
    // "wait" uses only the first, so the shared providers, never the second.
    const leaseThrew = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      { second: true, person, leaseFails: personLeaseKey(USER, 0, "claude-personal") },
    );
    await leaseThrew.run();
    expect(leaseThrew.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["codex"]);
    // Without "wait", the next personal provider.
    const nextAfterThrow = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      {
        second: true,
        person: { providers: person.providers, waitWhenLimited: true },
        leaseFails: personLeaseKey(USER, 0, "claude-personal"),
      },
    );
    await nextAfterThrow.run();
    expect(nextAfterThrow.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).toEqual(["opus"]);

    // next-personal: the second is tried after the first's limit.
    const next = await personSetup(true, limitedFirst, {
      second: true,
      person: { providers: person.providers, waitWhenLimited: true },
    });
    await next.run();
    expect(next.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).toContain("opus");
  });

  it("waits about one wait period for a whole run, not once per batch, one batch at a time", async () => {
    const slept: number[] = [];
    const t = await personSetup(
      true,
      (_files, env) => ({
        [name(keys.batchOutput(0))]:
          env.LGTMOOSE_HARNESS === "claude-code"
            ? output({ error: "plan_limit: usage limit reached" })
            : output({ findings: [] }),
      }),
      {
        person: { providers: ["claude-personal"], waitWhenLimited: true },
        slept,
        rounds: PERSON_LIMITED_ROUNDS,
      },
    );
    // Eight waiting batches, one at a time (a map concurrency of 1).
    for (let index = 0; index < 8; index += 1) await t.run(index);
    const waited =
      slept.filter((ms) => ms === PERSON_LIMITED_WAIT_MS).length * PERSON_LIMITED_WAIT_MS;
    // The first batch spends its rounds (about 65 minutes); the others don't wait again.
    expect(waited).toBe((PERSON_LIMITED_ROUNDS - 1) * PERSON_LIMITED_WAIT_MS);
    expect(waited).toBeLessThanOrEqual(70 * 60_000);
    // Each batch still tried the person's credential, then the shared provider reviewed it.
    expect(t.fake.created.filter((c) => c.spec.env.LGTMOOSE_HARNESS === "codex")).toHaveLength(8);
    expect(t.audit.some((line) => line.startsWith("personal credentials waited out"))).toBe(true);
  });

  it("tries a release that throws again, while the lease is held, before falling back", async () => {
    const slept: number[] = [];
    const t = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      { slept },
    );
    // Giving the lease back fails once.
    const deleteIfMatch = t.store.deleteIfMatch.bind(t.store);
    let failures = 0;
    t.store.deleteIfMatch = async (key, etag) => {
      if (key.includes(`/${USER}`) && failures++ === 0) throw new Error("no answer");
      return deleteIfMatch(key, etag);
    };
    await t.run(0);
    // Reviewed on the author's credential: the shared provider never ran.
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["claude-code"]);
    expect(slept).toEqual([5_000]);
    expect(failures).toBeGreaterThan(1);
  });

  it("waits for a limited credential past one stored but not usable now, under next-personal", async () => {
    // The first is refused for auth (batch 0), so it cools down; the second hits a limit each
    // time. Batch 0 doesn't wait: the first ran and fell back. Batch 1 finds the first stored
    // but not usable, which doesn't count as a run that fell back, so it waits for the second.
    const slept: number[] = [];
    const s = await personSetup(
      true,
      (_files, env) => {
        if (env.LGTMOOSE_HARNESS === "codex") {
          return { [name(keys.batchOutput(0))]: output({ findings: [] }) };
        }
        if (env.LGTMOOSE_MODEL === "opus") {
          return { [name(keys.batchOutput(0))]: output({ error: "rate_limit: slow down" }) };
        }
        return { [name(keys.batchOutput(0))]: output({ error: "auth: token revoked" }) };
      },
      {
        second: true,
        person: { providers: ["claude-personal", "claude-two"], waitWhenLimited: true },
        slept,
      },
    );
    await s.run(0);
    expect(slept).not.toContain(PERSON_LIMITED_WAIT_MS);
    const before = s.fake.created.length;
    await s.run(1);
    expect(slept).toContain(PERSON_LIMITED_WAIT_MS);
    // The first was never run again, and the shared provider reviewed it in the end.
    const later = s.fake.created.slice(before).map((c) => c.spec.env.LGTMOOSE_MODEL);
    expect(later).not.toContain("sonnet");
    expect(s.fake.created.at(-1)?.spec.env.LGTMOOSE_HARNESS).toBe("codex");
  });

  it("waits only when every credential tried was limited, and not after the last round", async () => {
    const person = { providers: ["claude-personal", "claude-two"], waitWhenLimited: true };
    // The first gives no usable output, the second hits a limit: no wait, and the first isn't
    // run again; the shared providers review it.
    const slept: number[] = [];
    const mixed = await personSetup(
      true,
      (_files, env) => {
        if (env.LGTMOOSE_MODEL === "opus") {
          return {
            [name(keys.batchOutput(0))]: output({ error: "plan_limit: usage limit reached" }),
          };
        }
        if (env.LGTMOOSE_HARNESS === "codex") {
          return { [name(keys.batchOutput(0))]: output({ findings: [] }) };
        }
        return {};
      },
      { second: true, person, slept },
    );
    await mixed.run();
    expect(mixed.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).toEqual([
      "sonnet",
      "opus",
      "default",
    ]);
    expect(slept).not.toContain(PERSON_LIMITED_WAIT_MS);

    // Both limited, two rounds: one wait between them, none after the last.
    const both: number[] = [];
    const limited = await personSetup(
      true,
      (_files, env) =>
        env.LGTMOOSE_HARNESS === "codex"
          ? { [name(keys.batchOutput(0))]: output({ findings: [] }) }
          : { [name(keys.batchOutput(0))]: output({ error: "rate_limit: slow down" }) },
      { second: true, person, slept: both },
    );
    await limited.run();
    expect(both.filter((ms) => ms === PERSON_LIMITED_WAIT_MS)).toHaveLength(1);
  });
});
