import {
  firstSharedPosition,
  openHandoff,
  paidByPerson,
  personRefreshKey,
  readAttempts,
  replacedAttempts,
  runKeys,
  type BatchOutput,
} from "@lgtmoose/pipeline";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  leaseKey,
  personLeaseKey,
  sealWithFreshKey,
  type CredentialSecrets,
} from "../credentials.js";
import type { SandboxContainer } from "./docker.js";
import {
  cleanUpStopped,
  PERSON_LIMITED_ROUNDS,
  PERSON_LIMITED_WAIT_MS,
  dockerBatchRunner,
  LOCAL_BATCH_ORIGIN,
  killSandboxes,
  type SandboxProvider,
} from "./sandbox.js";
import { readTar, writeTar } from "./tar.js";

const RUN = "0f0f0f0f-1111-4222-8333-444455556666";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeffff0000";

/** An in-memory `postgresArtifactStore`: a failed condition passes when the same body is there. */
function memoryStore() {
  const objects = new Map<string, { body: Buffer; etag: string }>();
  let n = 0;
  const etag = () => `e${(n += 1)}`;
  const ifSame = (key: string, body: string) => {
    const object = objects.get(key);
    return object?.body.toString("utf8") === body ? object.etag : undefined;
  };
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
      if (objects.has(key)) return ifSame(key, body);
      const tag = etag();
      objects.set(key, { body: Buffer.from(body), etag: tag });
      return tag;
    },
    async replaceText(key: string, body: string, current: string) {
      if (objects.get(key)?.etag !== current) return ifSame(key, body);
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
      async kill() {},
      async logs() {
        return "";
      },
      async getArchive(id: string, path: string) {
        const files = written.get(id) ?? {};
        // One file, as Docker sends it: named by the last part of its path.
        if (path !== "/batch/io") {
          const file = path.slice("/batch/io/".length);
          const body = files[file];
          if (body === undefined) return undefined;
          return writeTar([{ name: file, body: Buffer.from(body), mode: 0o600, uid: 1, gid: 1 }]);
        }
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

/** A Grok Build batch's error once its plan is used up, as its adapter words it (NIC-2616). */
const WEEKLY_LIMIT =
  "plan_limit: agent stopped: ActionRequiredError: Weekly usage limit reached. It resets in 5 days. Buy credits to keep going now.";

let tokens = 0;
/** A new one each time, so the store never takes one lease for another's. */
const newToken = () => `token-0123456789abcdef-${(tokens += 1)}`;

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
      ...(/^lgtmoose\/person\/\d+\/./.test(secretId)
        ? { auth: value?.startsWith("key_") === true ? "api-key" : "oauth-token" }
        : {}),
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
  options?: {
    input?: string;
    verifierProviders?: SandboxProvider[];
    running?: (executionArn: string) => Promise<boolean>;
    leaseWaitMs?: number;
    stopping?: AbortSignal;
    wait?: () => Promise<number>;
    slept?: (ms: number) => void;
    random?: () => number;
    problem?: (providerId: string, value: 0 | 1, reason?: string) => void;
  },
) {
  const store = memoryStore();
  await store.putText(keys.batchInput(0), options?.input ?? '{"input":true}');
  await store.putText(keys.checkout, "tarball");
  // Another run's objects, which no container may see.
  await store.putText(runKeys(OTHER).batchInput(0), "other run");
  const fake = fakeDocker(behave);
  if (options?.wait !== undefined) Object.assign(fake.docker, { wait: options.wait });
  const logs: string[] = [];
  const lines: string[] = [];
  const sleeps: number[] = [];
  const runner = dockerBatchRunner({
    ...(options?.stopping === undefined ? {} : { stopping: options.stopping }),
    docker: fake.docker,
    store,
    secrets: secrets({
      "lgtmoose/providers/claude": "claude-token",
      "lgtmoose/providers/codex": "codex-key",
    }),
    broker: {
      store,
      executionRunning: options?.running ?? (async () => true),
      leaseTtlMs: 60_000,
      now: Date.now,
      newToken,
      random: options?.random ?? (() => 0),
      audit: () => undefined,
      problem: options?.problem ?? (() => undefined),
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
    leaseWaitMs: options?.leaseWaitMs ?? 0,
    sleep: async (ms) => {
      sleeps.push(ms);
      options?.slept?.(ms);
    },
    log: (message, fields) => {
      logs.push(message);
      lines.push(JSON.stringify(fields));
    },
  });
  return {
    store,
    fake,
    logs,
    lines,
    sleeps,
    run: () => runner({ runId: RUN, index: 0, executionArn: "arn" }),
  };
}

/** The batch's execution, as `run` names it, and one that keeps running in another review. */
const ARN = "arn";
const HOLDER = "arn-of-another-review";

/** Status reads of the batch's execution, in order: `throw` is a database error; then the last. */
function reads(...results: ("throw" | boolean)[]) {
  let read = 0;
  return async (executionArn: string) => {
    if (executionArn !== ARN) return true;
    const result = results[Math.min(read, results.length - 1)];
    read += 1;
    if (result === "throw") throw new Error("the database went away");
    return result === true;
  };
}

/** A slot another review holds. */
const heldLease = () =>
  JSON.stringify({
    holder: "another-holder-0123456789",
    runId: OTHER,
    index: 0,
    executionArn: HOLDER,
    versionId: "v1",
    takenAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  });

const leasesIn = (store: ReturnType<typeof memoryStore>) =>
  [...store.objects.keys()].filter((key) => key.includes("leases/"));

/**
 * The first `times` writes of a key that `matches` fail: `lost` ones land and then throw. A write
 * is looked at before it's made, so `matches` sees each one.
 */
function failWrites(
  store: { putText(key: string, body: string): Promise<void> },
  fault: string,
  times: number,
  matches: (key: string) => boolean,
) {
  const putText = store.putText.bind(store);
  let left = times;
  store.putText = async (key, body) => {
    const fails = matches(key) && (left -= 1) >= 0;
    if (!fails || fault === "lost") await putText(key, body);
    // A failed query's message ends with its parameters.
    if (fails) throw new Error(`Failed query: insert into artifacts\nparams: ${key},${body}`);
  };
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
      LGTMOOSE_REQUEST_FIGURES: "1",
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

  it.each(["before", "as"])(
    "starts no container when its execution ends %s it writes its URLs (NIC-2486)",
    async (when) => {
      let running = when === "as";
      const t = await setup([claude, codex], () => ({}), { running: async () => running });
      const putText = t.store.putText.bind(t.store);
      t.store.putText = async (key, body) => {
        await putText(key, body);
        if (key === keys.batchUrls(0)) running = false;
      };
      await t.run();
      expect(t.fake.created).toEqual([]);
      // Written first, so a runner that ended the execution never takes the batch for unstarted.
      expect(await t.store.getText(keys.batchUrls(0))).toBeDefined();
      expect(await readAttempts((key) => t.store.getText(key), RUN, 0)).toEqual([]);
      const leases = [...t.store.objects.keys()].filter((key) => key.includes("leases/"));
      expect(leases).toEqual([]);
    },
  );

  describe("when it can't read whether its execution runs (NIC-2500)", () => {
    const review = () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) });

    it("starts the container on the same provider once a read succeeds", async () => {
      const t = await setup([claude, codex], review, { running: reads("throw", "throw", true) });
      await t.run();
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual(["claude"]);
      expect(t.sleeps).toEqual([10_000, 20_000]);
      const attempts = await readAttempts((key) => t.store.getText(key), RUN, 0);
      expect(attempts.map((attempt) => attempt.reason)).toEqual(["reviewed"]);
      expect(leasesIn(t.store)).toEqual([]);
    });

    it("starts no container when every read fails, and gives its slots back", async () => {
      const t = await setup([claude, codex], review, { running: reads("throw") });
      await expect(t.run()).rejects.toThrow("the database went away");
      expect(t.fake.created).toEqual([]);
      expect(t.sleeps).toEqual([10_000, 20_000, 10_000, 20_000]);
      expect(leasesIn(t.store)).toEqual([]);
      // It counts as started, as before.
      expect(await t.store.getText(keys.batchUrls(0))).toBeDefined();
    });

    it("starts no container when its execution ends between two reads", async () => {
      const running = reads("throw", false);
      const linked: boolean[] = [];
      const t: Awaited<ReturnType<typeof setup>> = await setup([claude, codex], review, {
        running: async (arn) => {
          linked.push((await t.store.getText(keys.batchUrls(0))) !== undefined);
          return running(arn);
        },
      });
      await t.run();
      expect(t.fake.created).toEqual([]);
      // Every read comes after the links.
      expect(linked).toEqual([true, true]);
      expect(await readAttempts((key) => t.store.getText(key), RUN, 0)).toEqual([]);
      expect(leasesIn(t.store)).toEqual([]);
    });

    it("goes on waiting for a slot, then to the next provider", async () => {
      const t = await setup(
        [{ ...claude, credential: { secretId: "lgtmoose/providers/claude", limit: 1 } }, codex],
        review,
        {
          running: reads("throw", true),
        },
      );
      await t.store.putText(leaseKey("claude", 0), heldLease());
      await t.run();
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual(["codex"]);
      expect(t.sleeps).toEqual([10_000]);
      expect(leasesIn(t.store)).toEqual([leaseKey("claude", 0)]);
    });

    it("stops waiting for a slot once its execution has ended", async () => {
      const t = await setup(
        [{ ...claude, credential: { secretId: "lgtmoose/providers/claude", limit: 1 } }, codex],
        review,
        {
          running: reads("throw", false),
          leaseWaitMs: 3_600_000,
        },
      );
      await t.store.putText(leaseKey("claude", 0), heldLease());
      await t.run();
      expect(t.fake.created).toEqual([]);
      expect(t.sleeps).toEqual([10_000]);
      expect(leasesIn(t.store)).toEqual([leaseKey("claude", 0)]);
    });
  });

  describe("a sandbox cut short (NIC-2521)", () => {
    const signedIn: SandboxProvider = { ...codex, auth: "chatgpt-login" };
    const refreshed = { [name(keys.batchCredential(0))]: "new sign-in" };
    /** The refreshes stored, each with whether the batch still held its lease. */
    const watchRefreshes = (t: Awaited<ReturnType<typeof setup>>) => {
      const stored: [string, boolean][] = [];
      const putText = t.store.putText.bind(t.store);
      t.store.putText = async (key, body) => {
        if (key === keys.batchCredential(0)) stored.push([body, leasesIn(t.store).length > 0]);
        await putText(key, body);
      };
      return stored;
    };

    it("keeps its refreshed sign-in when waiting for it fails", async () => {
      const t = await setup([signedIn], () => refreshed, {
        wait: async () => {
          throw new Error("timed out");
        },
      });
      const stored = watchRefreshes(t);
      await expect(t.run()).rejects.toThrow("timed out");
      expect(stored).toEqual([["new sign-in", true]]);
      expect(t.fake.created[0]?.spec.labels["lgtmoose.refresh"]).toBe(keys.batchCredential(0));
      expect(t.fake.created[0]?.removed).toBe(true);
      expect(leasesIn(t.store)).toEqual([]);
    });

    it("goes to no other provider, and records nothing, as the runner stops", async () => {
      const stop = new AbortController();
      const t = await setup([signedIn, claude], () => refreshed, {
        stopping: stop.signal,
        wait: async () => {
          stop.abort();
          return 137;
        },
      });
      const stored = watchRefreshes(t);
      await t.run();
      expect(stored).toEqual([["new sign-in", true]]);
      expect(t.fake.created.map(({ removed }) => removed)).toEqual([true]);
      expect(leasesIn(t.store)).toEqual([]);
      // As when the runner was killed: the batch counts at the estimate.
      expect(await readAttempts((key) => t.store.getText(key), RUN, 0)).toEqual([]);
    });

    it("keeps an output it wrote just before", async () => {
      const stop = new AbortController();
      const t = await setup(
        [claude],
        () => {
          stop.abort();
          return { [name(keys.batchOutput(0))]: output({ findings: [] }) };
        },
        { stopping: stop.signal },
      );
      await t.run();
      expect(await t.store.getText(keys.batchOutput(0))).toBeDefined();
      expect(await readAttempts((key) => t.store.getText(key), RUN, 0)).toHaveLength(1);
    });

    it("takes no slot once the runner is stopping, even one whose holder's review ended", async () => {
      const t = await setup([claude], () => ({}), {
        stopping: AbortSignal.abort(),
        running: async (arn) => arn !== HOLDER,
      });
      for (const slot of [0, 1]) await t.store.putText(leaseKey("claude", slot), heldLease());
      await t.run();
      for (const slot of [0, 1]) {
        expect(await t.store.getText(leaseKey("claude", slot))).toContain(HOLDER);
      }
      // So it never started, and counts at nothing.
      expect(await t.store.getText(keys.batchUrls(0))).toBeUndefined();
    });

    it("starts nothing once the runner is stopping, even one just made", async () => {
      const early = await setup([claude, codex], () => ({}), { stopping: AbortSignal.abort() });
      await early.run();
      expect(early.fake.created).toEqual([]);
      expect(leasesIn(early.store)).toEqual([]);

      const stop = new AbortController();
      let started = 0;
      const t = await setup(
        [claude, codex],
        () => {
          started += 1;
          return {};
        },
        { stopping: stop.signal },
      );
      const create = t.fake.docker.createSandbox.bind(t.fake.docker);
      t.fake.docker.createSandbox = async (spec) => {
        stop.abort();
        return create(spec);
      };
      await t.run();
      expect(started).toBe(0);
      expect(t.fake.created.map(({ removed }) => removed)).toEqual([true]);
    });
  });

  describe("when the database fails as a batch ends (NIC-2528)", () => {
    const usage = { inputTokens: 900, outputTokens: 80, costUsd: 0.04 };
    const reviewed = output({ findings: [], usage });
    const signedIn: SandboxProvider = { ...codex, auth: "chatgpt-login" };
    const refreshKey = keys.batchCredential(0);
    const attempts = (t: Awaited<ReturnType<typeof setup>>) =>
      readAttempts((key) => t.store.getText(key), RUN, 0);
    /** Each body that `key` was given: the release takes a refresh away again. */
    const landed = (t: Awaited<ReturnType<typeof setup>>, wanted: string) => {
      const bodies = new Set<string>();
      const putText = t.store.putText.bind(t.store);
      t.store.putText = async (key, body) => {
        await putText(key, body);
        if (key === wanted) bodies.add(body);
      };
      return () => [...bodies];
    };

    it.each(["refused", "lost"])(
      "keeps the output and its usage when storing it is %s, with its container and slot kept",
      async (fault) => {
        const t = await setup([signedIn, claude], () => ({
          [name(keys.batchOutput(0))]: reviewed,
          [name(refreshKey)]: "new sign-in",
        }));
        const refreshes = landed(t, refreshKey);
        const during: unknown[] = [];
        failWrites(t.store, fault, 2, (key) => {
          if (key !== keys.batchOutput(0) && key !== refreshKey) return false;
          during.push([t.fake.created[0]?.removed, leasesIn(t.store).length]);
          return true;
        });
        await t.run();
        expect(t.fake.created).toHaveLength(1);
        expect(t.sleeps).toEqual([10_000, 20_000]);
        expect(during.length).toBeGreaterThan(2);
        expect(new Set(during.map((at) => JSON.stringify(at)))).toEqual(new Set(["[false,1]"]));
        expect(await t.store.getText(keys.batchOutput(0))).toBe(reviewed);
        expect(refreshes()).toEqual(["new sign-in"]);
        expect(t.lines.join("\n")).not.toContain("new sign-in");
        expect(await attempts(t)).toMatchObject([
          { outcome: "reviewed", usage, credential: { providerId: "codex" } },
        ]);
        expect(t.fake.created[0]?.removed).toBe(true);
        expect(leasesIn(t.store)).toEqual([]);
      },
    );

    it("moves on after 30 seconds of waits, however much it wrote, and leaves nothing behind", async () => {
      const t = await setup([signedIn, claude], (_files, env) =>
        env.LGTMOOSE_HARNESS === "codex"
          ? { [name(keys.batchOutput(0))]: reviewed, [name(refreshKey)]: "new sign-in" }
          : { [name(keys.batchOutput(0))]: output({ findings: [] }) },
      );
      const refreshes = landed(t, refreshKey);
      // The output's write fails twice, then the refresh's: one count of tries for them all.
      failWrites(t.store, "refused", 2, (key) => key === keys.batchOutput(0));
      failWrites(t.store, "refused", 1, (key) => key === refreshKey);
      await t.run();
      expect(t.sleeps).toEqual([10_000, 20_000]);
      expect(t.fake.created.map(({ removed }) => removed)).toEqual([true, true]);
      // The last copy, as before.
      expect(refreshes()).toEqual(["new sign-in"]);
      expect(leasesIn(t.store)).toEqual([]);
    });

    it.each(["refused", "lost"])(
      "records an attempt's usage when that is %s, once its slot is given back",
      async (fault) => {
        const t = await setup([codex, claude], (_files, env) => ({
          [name(keys.batchOutput(0))]:
            env.LGTMOOSE_HARNESS === "codex"
              ? output({ error: "shallow: no read", usage })
              : output({ findings: [] }),
        }));
        const held: number[] = [];
        failWrites(t.store, fault, 2, (key) => {
          if (key !== keys.batchAttempt(0, firstSharedPosition(0))) return false;
          held.push(leasesIn(t.store).length);
          return true;
        });
        await t.run();
        expect(t.sleeps).toEqual([10_000, 20_000]);
        expect(held).toEqual([0, 0, 0]);
        expect(await attempts(t)).toMatchObject([
          { outcome: "fell_back", reason: "shallow", usage },
          { outcome: "reviewed" },
        ]);
      },
    );

    it("goes on with the review when its record can't be stored at all", async () => {
      const t = await setup([codex], () => ({ [name(keys.batchOutput(0))]: reviewed }));
      failWrites(t.store, "refused", Infinity, (key) => key.includes("attempt"));
      await t.run();
      expect(t.sleeps).toEqual([10_000, 20_000]);
      expect(t.logs).toContain("batch attempt not recorded");
    });

    it("starts nothing more when its execution is stopped meanwhile, and keeps its output", async () => {
      let running = true;
      const limited = output({ error: "plan_limit: usage limit reached", usage });
      const t = await setup([codex, claude], () => ({ [name(keys.batchOutput(0))]: limited }), {
        running: async () => running,
        slept: () => void (running = false),
      });
      failWrites(t.store, "refused", 1, (key) => key === keys.batchOutput(0));
      await t.run();
      expect(t.fake.created.map(({ removed }) => removed)).toEqual([true]);
      expect(await t.store.getText(keys.batchOutput(0))).toBe(limited);
      expect(await attempts(t)).toMatchObject([{ reason: "plan_limit", usage }]);
      expect(leasesIn(t.store)).toEqual([]);
    });

    it("is over at once when the runner stops meanwhile, with nothing left behind", async () => {
      const stop = new AbortController();
      const t = await setup([codex, claude], () => ({ [name(keys.batchOutput(0))]: reviewed }), {
        stopping: stop.signal,
        slept: () => stop.abort(),
      });
      failWrites(t.store, "refused", Infinity, (key) => key === keys.batchOutput(0));
      await t.run();
      // Each wait ends at once in a runner that stops (`waitUnlessStopping`).
      expect(t.sleeps).toEqual([10_000, 20_000]);
      expect(t.fake.created.map(({ removed }) => removed)).toEqual([true]);
      expect(leasesIn(t.store)).toEqual([]);
    });
  });

  it("moves each batch off a shared Grok Build plan that's used up to the next provider (NIC-2616)", async () => {
    const grok: SandboxProvider = { ...claude, harness: "grok-build", auth: "api-key" };
    const t = await setup([grok, codex], (_files, env) => ({
      [name(keys.batchOutput(0))]:
        env.LGTMOOSE_HARNESS === "grok-build"
          ? output({ error: WEEKLY_LIMIT })
          : output({ findings: [] }),
    }));
    await t.run();
    expect(await readAttempts((key) => t.store.getText(key), RUN, 0)).toMatchObject([
      { outcome: "fell_back", reason: "plan_limit" },
      { outcome: "reviewed" },
    ]);
    // Nothing is stored for a shared provider: the next review tries it again, and moves on again.
    await t.run();
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual([
      "grok-build",
      "codex",
      "grok-build",
      "codex",
    ]);
  });

  it("asks for a busy slot about every 20 seconds, spread out, for as long as before (NIC-2529)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const randoms = [0, 0.5, 0.999];
      const t = await setup([codex], () => ({}), {
        leaseWaitMs: 10 * 60_000,
        random: () => {
          const next = randoms.shift() ?? 0;
          randoms.push(next);
          return next;
        },
        slept: (ms) => void vi.setSystemTime(Date.now() + ms),
      });
      for (const slot of [0, 1]) await t.store.putText(leaseKey("codex", slot), heldLease());
      await expect(t.run()).rejects.toThrow("No credential slot for codex.");
      expect(Math.min(...t.sleeps)).toBeGreaterThanOrEqual(20_000);
      expect(Math.max(...t.sleeps)).toBeLessThanOrEqual(25_000);
      expect(new Set(t.sleeps).size).toBeGreaterThan(1);
      const waited = t.sleeps.reduce((sum, ms) => sum + ms, 0);
      expect(waited).toBeGreaterThanOrEqual(10 * 60_000);
      expect(waited).toBeLessThan(10 * 60_000 + 25_000);
    } finally {
      vi.useRealTimers();
    }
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

  it("counts a shallow answer once when the next container writes no output (NIC-1467)", async () => {
    const third: SandboxProvider = { ...codex, id: "bedrock" };
    const u1 = { inputTokens: 900, outputTokens: 80, costUsd: 0.04 };
    const t = await setup([claude, codex, third], (_files, env) => {
      if (env.LGTMOOSE_PROVIDER === "claude") {
        return { [name(keys.batchOutput(0))]: output({ error: "shallow: no read", usage: u1 }) };
      }
      // Killed before it wrote anything: the shallow output is still the stored one.
      if (env.LGTMOOSE_PROVIDER === "codex") return {};
      return { [name(keys.batchOutput(0))]: output({ findings: [], usage: { inputTokens: 5 } }) };
    });
    await t.run();
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual([
      "claude",
      "codex",
      "bedrock",
    ]);
    const attempts = await readAttempts((key) => t.store.getText(key), RUN, 0);
    expect(attempts.map((a) => [a.reason, a.usage])).toEqual([
      ["shallow", u1],
      ["no output", undefined],
      ["reviewed", { inputTokens: 5 }],
    ]);
    expect(replacedAttempts(attempts).map((a) => a.usage)).toEqual([u1]);
  });

  it("flags a shared credential that's refused for auth", async () => {
    const problem = vi.fn();
    const refused = output({ error: "auth: 401" });
    const t = await setup([codex], () => ({ [name(keys.batchOutput(0))]: refused }), { problem });
    await t.run();
    expect(problem.mock.calls).toEqual([["codex", 1, "a review run was refused for auth"]]);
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

  it("sets the provider's effort per tier on the sandbox, and none when it has none", async () => {
    const outputs = () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) });
    const t = await setup([{ ...claude, effort: { standard: "max", fast: "medium" } }], outputs);
    await t.run();
    const plain = await setup([claude], outputs);
    await plain.run();
    const efforts = (env: Record<string, string>) =>
      Object.fromEntries(Object.entries(env).filter(([key]) => key.endsWith("_EFFORT")));
    expect(efforts(t.fake.created[0]!.spec.env)).toEqual({
      LGTMOOSE_EFFORT: "max",
      LGTMOOSE_FAST_EFFORT: "medium",
    });
    expect(efforts(plain.fake.created[0]!.spec.env)).toEqual({});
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

/**
 * A batch on one provider, shared or its author's own, whose slot take meets database errors
 * (NIC-2502). `fault` says what a call does: `lost` lands and then throws, `refused` only throws.
 */
describe("when the database fails while a batch takes a slot (NIC-2502)", () => {
  const USER = 583231;
  const OLD_RUN = OTHER;
  const signIn = (refresh: string) =>
    JSON.stringify({
      tokens: { access_token: `access-${refresh}`, refresh_token: refresh, account_id: "acct" },
    });
  type Fault = "lost" | "refused" | undefined;

  async function taking(options: {
    person: boolean;
    limit?: number;
    auth?: "api-key" | "chatgpt-login";
    stored?: boolean;
    message?: string;
    fault?: (call: string, key: string) => Fault;
    slept?: () => void | Promise<void>;
  }) {
    const { person, limit = 2, auth = "api-key", stored = true, fault } = options;
    const store = Object.assign(memoryStore(), {
      async delete(key: string) {
        store.objects.delete(key);
      },
    });
    await store.putText(keys.batchInput(0), '{"input":true}');
    await store.putText(keys.checkout, "tarball");
    const slot = (n: number) => (person ? personLeaseKey(USER, n, "p") : leaseKey("p", n));
    const calls: string[] = [];
    const failing =
      <A extends [string, ...string[]], T>(call: string, inner: (...args: A) => Promise<T>) =>
      async (...args: A): Promise<T> => {
        calls.push(call);
        const now = fault?.(call, args[0]);
        if (now === "lost") await inner(...args);
        if (now !== undefined) throw new Error(options.message ?? "the database went away");
        return inner(...args);
      };
    const secret = { value: auth === "chatgpt-login" ? signIn("old") : "sk-key-0123456789" };
    const version = () => `v-${secret.value.length}-${secret.value.includes('"old"')}`;
    const written: string[] = [];
    const provider = {
      id: "p",
      harness: "codex" as const,
      auth,
      model: "default",
      fastModel: "default",
    };
    // While the container runs: the leases held, and the credential the secret holds.
    const during: { leases: string[]; versions: unknown[]; secret: string }[] = [];
    const fake = fakeDocker(() => {
      const leases = leasesIn(store).filter((key) => /\/\d+\.json$/.test(key));
      during.push({
        leases,
        versions: leases.map(
          (key) =>
            (JSON.parse(String(store.objects.get(key)?.body)) as { versionId: unknown }).versionId,
        ),
        secret: secret.value,
      });
      return { [name(keys.batchOutput(0))]: output({ findings: [] }) };
    });
    const logs: { message: string; fields: Record<string, unknown> }[] = [];
    const sleeps: number[] = [];
    const runner = dockerBatchRunner({
      docker: fake.docker,
      store,
      secrets: {
        describe: async (id) => ({
          exists: stored && !/\/[2-5]$/.test(id),
          deleting: false,
          currentVersion: stored ? version() : undefined,
          currentSince: new Date(0),
          auth,
        }),
        read: async () => secret.value,
        write: async (_id, value) => {
          written.push(value);
          secret.value = value;
          return version();
        },
      },
      broker: {
        store: {
          getTagged: failing("getTagged", (key) => store.getTagged(key)),
          createText: failing("createText", (key: string, body: string) =>
            store.createText(key, body),
          ),
          replaceText: failing("replaceText", (key: string, body: string, etag: string) =>
            store.replaceText(key, body, etag),
          ),
          deleteIfMatch: failing("deleteIfMatch", (key: string, etag: string) =>
            store.deleteIfMatch(key, etag),
          ),
          putText: failing("putText", (key: string, body: string) => store.putText(key, body)),
          delete: failing("delete", (key) => store.delete(key)),
        },
        executionRunning: failing("executionRunning", async (arn) => arn !== "stopped"),
        leaseTtlMs: 3_600_000,
        now: Date.now,
        newToken,
        random: () => 0,
        audit: () => undefined,
        problem: () => undefined,
        personal: {
          providers: { p: { harness: "codex", authMethods: [auth], concurrency: limit } },
          problem: () => undefined,
          seal: sealWithFreshKey,
        },
      },
      providers: person ? [] : [{ ...provider, credential: { secretId: "p-secret", limit } }],
      personal: { providers: [provider], leaseWaitMs: 0 },
      image: "lgtmoose-sandbox:test",
      network: "lgtmoose-sandbox",
      runnerId: "runner-test",
      proxyUrl: "http://egress-proxy:3128",
      timeoutMs: 60_000,
      memoryBytes: 1 << 30,
      cpus: 1,
      leaseWaitMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        await options.slept?.();
      },
      log: (event, fields = {}) => void logs.push({ message: event, fields }),
    });
    return {
      store,
      fake,
      slot,
      during,
      written,
      calls,
      sleeps,
      logs,
      version,
      retries: () => logs.filter((line) => line.message === "credential slot call failed"),
      /** A slot held by a batch of a review that stopped, or still runs. */
      hold: (n: number, executionArn: string) =>
        store.putText(
          slot(n),
          JSON.stringify({ ...JSON.parse(heldLease()), executionArn, versionId: version(), auth }),
        ),
      run: (index = 0) =>
        runner({
          runId: RUN,
          index,
          executionArn: ARN,
          ...(person ? { person: { userId: USER, providers: ["p"] } } : {}),
        }),
    };
  }

  /** The first `times` calls that match do `what`. */
  const first = (call: string, what: Fault, times = 1) => {
    let left = times;
    return (now: string, key: string): Fault => {
      if (now !== call || (call !== "executionRunning" && !/\/\d+\.json$/.test(key))) {
        return undefined;
      }
      left -= 1;
      return left >= 0 ? what : undefined;
    };
  };

  for (const person of [false, true]) {
    describe(person ? "on the author's own credential" : "on a shared credential", () => {
      it("holds exactly one slot when its write landed and the answer was lost", async () => {
        const t = await taking({ person, limit: 3, fault: first("createText", "lost") });
        await t.run();
        expect(t.during.map((at) => at.leases)).toEqual([[t.slot(0)]]);
        expect(t.sleeps).toEqual([10_000]);
        expect(leasesIn(t.store)).toEqual([]);
      });

      it("leaves the slot to another batch that took it before the write is repeated", async () => {
        let creates = 0;
        const t: Awaited<ReturnType<typeof taking>> = await taking({
          person,
          fault: (call, key) => {
            if (call !== "createText" || key !== t.slot(0)) return undefined;
            creates += 1;
            if (creates === 1) return "lost";
            t.store.objects.set(key, { body: Buffer.from(heldLease()), etag: "theirs" });
            return undefined;
          },
        });
        await t.run();
        expect(creates).toBe(2);
        expect(t.during.map((at) => at.leases)).toEqual([[t.slot(0), t.slot(1)]]);
        expect(leasesIn(t.store)).toEqual([t.slot(0)]);
        expect(t.store.objects.get(t.slot(0))?.etag).toBe("theirs");
      });

      for (const what of ["lost", "refused"] as const) {
        it(`stores a stopped batch's refresh and starts on it when the take-over is ${what}`, async () => {
          const t = await taking({
            person,
            limit: 1,
            auth: "chatgpt-login",
            fault: first("replaceText", what, 2),
          });
          await t.hold(0, "stopped");
          const refresh = person
            ? personRefreshKey(OLD_RUN, 0, "p")
            : runKeys(OLD_RUN).batchCredential(0);
          await t.store.putText(refresh, signIn("new"));
          await t.run();
          expect(t.written).toEqual([signIn("new")]);
          expect(t.during).toEqual([
            { leases: [t.slot(0)], versions: [t.version()], secret: signIn("new") },
          ]);
          expect(t.store.objects.has(refresh)).toBe(false);
          expect(t.sleeps).toEqual([10_000, 20_000]);
          expect(leasesIn(t.store)).toEqual([]);
        });
      }

      it("takes a stopped batch's slot when reading whether it still runs fails once", async () => {
        const t = await taking({
          person,
          limit: 1,
          fault: first("executionRunning", "refused"),
        });
        await t.hold(0, "stopped");
        await t.run();
        expect(t.during.map((at) => at.leases)).toEqual([[t.slot(0)]]);
        expect(t.retries().map((line) => line.fields.call)).toEqual(["executionRunning"]);
      });

      it("ends as before, with no slot held, when the database stays down", async () => {
        const t = await taking({ person, fault: first("createText", "refused", 99) });
        await t.run().catch(() => undefined);
        expect(t.fake.created).toEqual([]);
        expect(t.sleeps).toEqual([10_000, 20_000]);
        expect(leasesIn(t.store)).toEqual([]);
      });

      it("doesn't try a busy credential or a missing one again as a failure", async () => {
        const busy = await taking({ person, limit: 1 });
        await busy.hold(0, HOLDER);
        await busy.run().catch(() => undefined);
        const missing = await taking({ person, stored: false });
        await missing.run().catch(() => undefined);
        for (const t of [busy, missing]) {
          expect(t.fake.created).toEqual([]);
          expect(t.sleeps).toEqual([]);
          expect(t.retries()).toEqual([]);
        }
        expect(leasesIn(busy.store)).toEqual([busy.slot(0)]);
      });

      it("stops trying again once many errors have used up the take's wait", async () => {
        let call = 0;
        // Every call fails twice, then works: 16 held slots would wait for 8 minutes and more.
        const t = await taking({
          person,
          limit: 16,
          fault: () => ((call += 1) % 3 === 0 ? undefined : "refused"),
        });
        for (let n = 0; n < 16; n += 1) await t.hold(n, HOLDER);
        await t.run().catch(() => undefined);
        expect(t.fake.created).toEqual([]);
        expect(t.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(120_000);
      });

      it("never logs what a failed query carried", async () => {
        const t = await taking({
          person,
          message: "Failed query: insert into artifacts\nparams: SEALED",
          fault: first("createText", "refused"),
        });
        await t.run();
        expect(t.retries().map((line) => line.fields.error)).toEqual([
          "Failed query: insert into artifacts",
        ]);
        expect(JSON.stringify(t.logs)).not.toContain("SEALED");
      });
    });
  }

  it("reviews on the author's credential when the handoff's write landed and its answer was lost", async () => {
    let lost = false;
    const t = await taking({
      person: true,
      fault: (call) => {
        if (call !== "putText" || lost) return undefined;
        lost = true;
        return "lost";
      },
    });
    await t.run();
    const [container] = t.fake.created;
    const [, sealed] =
      [...(container?.copiedIn ?? [])].find(([file]) => file.includes("handoffs")) ?? [];
    const key = container?.spec.env.LGTMOOSE_HANDOFF_KEY ?? "";
    expect(openHandoff(String(sealed), key, { runId: RUN, index: 0, providerId: "p" })).toContain(
      "sk-key-0123456789",
    );
    expect(leasesIn(t.store)).toEqual([]);
  });

  it("gives the slot back when that fails once, and never deletes a newer lease", async () => {
    for (const newer of [false, true]) {
      let deletes = 0;
      const t: Awaited<ReturnType<typeof taking>> = await taking({
        person: true,
        // The handoff can't be written, so the take gives its slot back.
        fault: (call, key) => {
          if (call === "putText") return "refused";
          if (call !== "deleteIfMatch") return undefined;
          deletes += 1;
          if (deletes === 1) return newer ? "lost" : "refused";
          if (newer) t.store.objects.set(key, { body: Buffer.from(heldLease()), etag: "theirs" });
          return undefined;
        },
      });
      await t.run();
      expect(deletes).toBe(2);
      expect(t.fake.created).toEqual([]);
      expect(t.sleeps).toEqual([10_000, 20_000, 10_000]);
      expect(leasesIn(t.store)).toEqual(newer ? [t.slot(0)] : []);
    }
  });

  it("tries deleting a stopped batch's handoff once: it may be a newer one by then", async () => {
    const t = await taking({
      person: true,
      limit: 1,
      fault: (call, key) => (call === "delete" && key.includes(OLD_RUN) ? "refused" : undefined),
    });
    await t.hold(0, "stopped");
    await t.run();
    expect(t.fake.created).toHaveLength(1);
    expect(t.sleeps).toEqual([]);
  });

  describe("when giving a shared slot back fails (NIC-2544)", () => {
    const released = (t: Awaited<ReturnType<typeof taking>>) =>
      t.logs.filter((line) => line.message === "credential slot release failed");

    it.each([
      ["getTagged", "refused"],
      ["deleteIfMatch", "refused"],
      ["deleteIfMatch", "lost"],
    ] as const)("tries it again when its %s is %s", async (failing, fault) => {
      let failures = 0;
      const t: Awaited<ReturnType<typeof taking>> = await taking({
        person: false,
        limit: 1,
        auth: "chatgpt-login",
        fault: (call, key) => {
          const release = call === failing && key === t.slot(0) && t.during.length > 0;
          return release && (failures += 1) <= 2 ? fault : undefined;
        },
      });
      await t.run();
      expect(leasesIn(t.store)).toEqual([]);
      expect(t.fake.created).toHaveLength(1);
      expect(t.sleeps).toEqual(fault === "lost" ? [10_000] : [10_000, 20_000]);
      expect(released(t)).toHaveLength(t.sleeps.length);
    });

    it("never gives back a slot another batch has taken by then", async () => {
      let theirs: string | undefined;
      const t: Awaited<ReturnType<typeof taking>> = await taking({
        person: false,
        limit: 1,
        fault: (call, key) =>
          call === "deleteIfMatch" && key === t.slot(0) && theirs === undefined
            ? "lost"
            : undefined,
        slept: () => {
          expect(leasesIn(t.store)).toEqual([]);
          theirs = heldLease();
          t.store.objects.set(t.slot(0), { body: Buffer.from(theirs), etag: "theirs" });
        },
      });
      await t.run();
      expect(t.sleeps).toEqual([10_000]);
      expect(await t.store.getText(t.slot(0))).toBe(theirs);
    });

    it("gives up after 30 seconds, with the batch done and the failure logged", async () => {
      const t = await taking({
        person: false,
        message: "Failed query: delete from artifacts\nparams: SEALED",
        fault: (call) => (call === "deleteIfMatch" ? "refused" : undefined),
      });
      await t.run();
      expect(t.sleeps).toEqual([10_000, 20_000]);
      expect(t.logs.map((line) => line.message)).toContain("credential lease not given back");
      expect(JSON.stringify(released(t))).not.toContain("SEALED");
      expect(await t.store.getText(keys.batchAttempt(0, firstSharedPosition(1)))).toContain(
        '"outcome":"reviewed"',
      );
    });

    it("holds no other batch up meanwhile", async () => {
      let resume = () => undefined as void;
      let waiting = () => undefined as void;
      const wait = new Promise<void>((resolve) => (resume = resolve));
      const asleep = new Promise<void>((resolve) => (waiting = resolve));
      let failed = false;
      const t: Awaited<ReturnType<typeof taking>> = await taking({
        person: false,
        limit: 2,
        fault: (call) =>
          call === "deleteIfMatch" && !failed ? ((failed = true), "refused") : undefined,
        slept: () => {
          waiting();
          return wait;
        },
      });
      await t.store.putText(keys.batchInput(1), '{"input":true}');
      const first = t.run();
      await asleep;
      // The next batch takes the other slot and gives it back.
      await t.run(1);
      expect(t.fake.created).toHaveLength(2);
      expect(leasesIn(t.store)).toEqual([t.slot(0)]);
      resume();
      await first;
      expect(leasesIn(t.store)).toEqual([]);
    });
  });
});

describe("cleanUpStopped", () => {
  const label = (runner?: string, refresh?: string) => ({
    "lgtmoose.sandbox": "1",
    ...(runner === undefined ? {} : { "lgtmoose.runner": runner }),
    ...(refresh === undefined ? {} : { "lgtmoose.refresh": refresh }),
  });
  const REFRESH = keys.batchCredential(0);

  /** Cleans up as `runner-a`, and says what happened, in order. */
  async function cleanUp(
    containers: { id: string; labels: Record<string, string> }[],
    options: {
      live?: string[];
      archive?: (
        id: string,
        path: string,
        limits?: { maxBytes?: number; signal?: AbortSignal },
      ) => Promise<Buffer | undefined>;
      kill?: (id: string, signal?: AbortSignal) => Promise<void>;
      remove?: (id: string) => Promise<void>;
      list?: () => Promise<never>;
    } = {},
  ) {
    const events: string[] = [];
    const logs: string[] = [];
    await cleanUpStopped(
      {
        docker: {
          listByLabel:
            options.list ?? (async (by) => (by === "lgtmoose.sandbox=1" ? containers : [])),
          kill: async (id, signal) => {
            await options.kill?.(id, signal);
            events.push(`killed ${id}`);
          },
          getArchive: async (id, path, limits) => options.archive?.(id, path, limits),
          remove: async (id) => {
            await options.remove?.(id);
            events.push(`removed ${id}`);
          },
        },
        store: { putText: async (key, body) => void events.push(`stored ${key} ${body}`) },
        log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields)}`),
      },
      "runner-a",
      new Set(options.live ?? ["runner-a", "runner-b"]),
      async () => void events.push("recovered"),
    );
    return { events, logs };
  }

  /** What Docker answers for one path: a tar of what's there, named after its last part. */
  const tarOf = (entry: string, body: string) =>
    writeTar([{ name: entry, body: Buffer.from(body), mode: 0o600, uid: 1, gid: 1 }]);

  it.each([
    ["listed as live", ["runner-a", "runner-b"]],
    // Its heartbeat is late, or the database lost its row.
    ["not listed as live", ["runner-b"]],
  ])("removes stopped runners' sandboxes, never its own while %s", async (_, live) => {
    const { events } = await cleanUp(
      [
        { id: "mine", labels: label("runner-a") },
        { id: "live", labels: label("runner-b") },
        { id: "stale", labels: label("runner-c") },
        // Started before sandboxes were labelled with their runner.
        { id: "unlabelled", labels: label() },
      ],
      { live },
    );
    expect(events).toEqual([
      "killed stale",
      "killed unlabelled",
      "recovered",
      "removed stale",
      "removed unlabelled",
    ]);
  });

  it("kills a sandbox, then copies its refreshed sign-in out, before recovery frees its slot", async () => {
    const paths: string[] = [];
    const { events } = await cleanUp(
      [
        { id: "live", labels: label("runner-b", "not-this-one") },
        { id: "stale", labels: label("runner-c", REFRESH) },
      ],
      {
        archive: async (id, path) => {
          paths.push(`${id} ${path}`);
          return tarOf(name(REFRESH), "new sign-in");
        },
      },
    );
    expect(paths).toEqual([`stale /batch/io/${name(REFRESH)}`]);
    expect(events).toEqual([
      "killed stale",
      `stored ${REFRESH} new sign-in`,
      "recovered",
      "removed stale",
    ]);
  });

  it("limits the copies' size, and the time they and the kills take in all", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const seen: unknown[] = [];
    await cleanUp(
      ["one", "two"].map((id) => ({ id, labels: label("runner-c", REFRESH) })),
      {
        kill: async (_, signal) => void seen.push(signal),
        archive: async (_id, _path, limits) => void seen.push(limits),
      },
    );
    expect(timeout.mock.calls).toEqual([[5_000]]);
    timeout.mockRestore();
    const limits = { maxBytes: 64 * 1024, signal: limit.signal };
    expect(seen).toHaveLength(4);
    expect(seen.filter((given) => given === limit.signal)).toHaveLength(2);
    expect(seen.filter((given) => given !== limit.signal)).toEqual([limits, limits]);
  });

  it.each([
    ["there's none", async () => undefined],
    // A directory in its place comes back as the files inside it.
    ["it's a directory", async () => tarOf(`${name(REFRESH)}/x`, "no")],
    [
      "the copy fails",
      async () => {
        throw Object.assign(new Error("sk-secret-in-a-message"), { name: "TimeoutError" });
      },
    ],
    ["it's too large", async () => tarOf(name(REFRESH), "x".repeat(65 * 1024))],
  ])("recovers and removes all the same when %s", async (_, archive) => {
    const { events, logs } = await cleanUp([{ id: "stale", labels: label("runner-c", REFRESH) }], {
      archive,
    });
    expect(events).toEqual(["killed stale", "recovered", "removed stale"]);
    expect(logs.join()).not.toContain("secret");
  });

  it("recovers, and goes on with the others, when Docker refuses", async () => {
    const failed = async () => {
      throw new Error("removal already in progress");
    };
    expect((await cleanUp([], { list: failed })).events).toEqual(["recovered"]);
    const { events, logs } = await cleanUp(
      ["one", "two"].map((id) => ({ id, labels: label("runner-c") })),
      { kill: failed, remove: (id) => (id === "one" ? failed() : Promise.resolve()) },
    );
    expect(events).toEqual(["recovered", "removed two"]);
    expect(logs).toHaveLength(1);
  });
});

describe("killSandboxes", () => {
  it("kills only the runner's own", async () => {
    const killed: string[] = [];
    await killSandboxes(
      {
        listByLabel: async (by) =>
          by === "lgtmoose.runner=runner-a" ? [{ id: "a", labels: {} }] : [],
        kill: async (id) => void killed.push(id),
      },
      "runner-a",
    );
    expect(killed).toEqual(["a"]);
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
      /** The batch's person past its user ID: providers, waitWhenLimited, stayWhenLimited. */
      person?: Record<string, unknown>;
      slept?: number[];
      /** Rounds a waiting batch tries, and the wait between them. */
      rounds?: number;
      waitMs?: number;
      /** The broker's lease step fails for these personal providers (its store, say). */
      leaseFails?: readonly string[];
      refresh?: boolean;
      /** A secret whose describe fails, as a passing error would. */
      describeFails?: string;
      /** The first personal provider is a Grok Build one, with a stored API key. */
      grokBuild?: boolean;
      /** Tokens stored as the author's accounts past the first for `claude-personal` (NIC-2618). */
      further?: Record<number, string>;
      running?: (executionArn: string) => Promise<boolean>;
      stopping?: AbortSignal;
      noShared?: boolean;
    } = {},
  ) {
    const logs: string[] = [];
    const sleeps: number[] = [];
    const store = Object.assign(memoryStore(), {
      async delete(key: string) {
        store.objects.delete(key);
      },
    });
    for (let index = 0; index < 8; index += 1) {
      await store.putText(keys.batchInput(index), '{"input":true}');
    }
    // A verifier batch (NIC-1239).
    await store.putText(keys.batchInput(3), JSON.stringify({ role: "verifier" }));
    await store.putText(keys.checkout, "tarball");
    const fake = fakeDocker(behave);
    const audit: string[] = [];
    // A lease slot of one of `leaseFails`: `<prefix><slot>.json`, as `personLeaseKey` names it.
    const leaseFails = (key: string) =>
      (options.leaseFails ?? []).some((id) => {
        const slot = personLeaseKey(USER, 0, id);
        const prefix = slot.slice(0, slot.lastIndexOf("/") + 1);
        return key.startsWith(prefix) && /^\d+\.json$/.test(key.slice(prefix.length));
      });
    const runner = dockerBatchRunner({
      docker: fake.docker,
      store,
      secrets: failingDescribe(
        secrets({
          "lgtmoose/providers/codex": "codex-key",
          ...(stored ? { [`lgtmoose/person/${USER}`]: TOKEN } : {}),
          ...(options.grokBuild === true
            ? {
                [`lgtmoose/person/${USER}/claude-personal`]: "key_0123456789abcdef0123456789abcdef",
              }
            : {}),
          ...(options.second === true ? { [`lgtmoose/person/${USER}/claude-two`]: TOKEN } : {}),
          ...Object.fromEntries(
            Object.entries(options.further ?? {}).map(([account, token]) => [
              `lgtmoose/person/${USER}/claude-personal/${account}`,
              token,
            ]),
          ),
        }),
        options.describeFails,
      ),
      broker: {
        // Slots are taken with `createText` and `getTagged`: failing them fails the lease step.
        // Read from `store` on each call, so a test may still replace its methods.
        store:
          options.leaseFails === undefined
            ? store
            : {
                ...store,
                delete: (key: string) => store.delete(key),
                deleteIfMatch: (key: string, etag: string) => store.deleteIfMatch(key, etag),
                createText: async (key: string, body: string) => {
                  if (leaseFails(key)) throw new Error("S3 500");
                  return store.createText(key, body);
                },
                getTagged: async (key: string) => {
                  if (leaseFails(key)) throw new Error("S3 500");
                  return store.getTagged(key);
                },
              },
        executionRunning: options.running ?? (async () => true),
        leaseTtlMs: 60_000,
        now: Date.now,
        newToken,
        random: () => 0,
        audit: (event, fields) => audit.push(`${event} ${JSON.stringify(fields)}`),
        problem: () => undefined,
        personal: {
          providers: {
            "claude-personal": {
              harness: options.grokBuild === true ? "grok-build" : "claude-code",
              authMethods: [options.grokBuild === true ? "api-key" : "oauth-token"],
              concurrency: 1,
            },
            "claude-two": { harness: "claude-code", authMethods: ["oauth-token"], concurrency: 1 },
          },
          problem: () => undefined,
          seal: sealWithFreshKey,
        },
      },
      providers: options.noShared === true ? [] : [codex],
      ...(options.stopping === undefined ? {} : { stopping: options.stopping }),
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
        // The verifier's personal chain: the same provider, on its deep-tier model.
        verifierProviders: [
          {
            id: "claude-personal",
            harness: "claude-code",
            auth: "oauth-token",
            model: "opus",
            fastModel: "haiku",
          },
        ],
        leaseWaitMs: 0,
        limitedRounds: options.rounds ?? 2,
        ...(options.waitMs === undefined ? {} : { limitedWaitMs: options.waitMs }),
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
        sleeps.push(ms);
        options.slept?.push(ms);
      },
      log: (event: string) => void logs.push(event),
    });
    const run = (index = 0) =>
      runner({
        runId: RUN,
        index,
        executionArn: "arn",
        person: { userId: USER, ...options.person },
      });
    return { store, fake, audit, run, logs, sleeps };
  }

  it("starts no container, and tries no other provider, once its execution ended (NIC-2486)", async () => {
    const t = await personSetup(true, () => ({}), { second: true, running: async () => false });
    await t.run();
    expect(t.fake.created).toEqual([]);
    expect(await t.store.getText(keys.batchUrls(0))).toBeDefined();
    expect(t.logs).toEqual(["sandbox attempt failed"]);
    expect([...t.store.objects.keys()].filter((key) => key.includes("leases/"))).toEqual([]);
  });

  describe("with several accounts for a provider (NIC-2618)", () => {
    const further = { 2: `${TOKEN}-two`, 3: `${TOKEN}-three` };
    /** The account each of its attempts ran on: the audit names one past the first. */
    const used = (t: Awaited<ReturnType<typeof personSetup>>) => {
      expect(t.fake.created.every((c) => c.spec.env.LGTMOOSE_PROVIDER === "claude-personal")).toBe(
        true,
      );
      return t.audit
        .filter((line) => line.startsWith("personal credential lease taken"))
        .map((line) => Number(/"account":(\d)/.exec(line)?.[1] ?? 1));
    };
    const limitedFirst = (times: number) => {
      let left = times;
      return () => ({
        [name(keys.batchOutput(0))]: output(
          (left -= 1) >= 0 ? { error: "plan_limit: usage limit reached" } : { findings: [] },
        ),
      });
    };

    it("tries the next account at a limit, before a wait or the shared provider", async () => {
      for (const waitWhenLimited of [true, false]) {
        const person = { providers: ["claude-personal"], waitWhenLimited, extraTries: 2 };
        const t = await personSetup(true, limitedFirst(2), { person, further });
        await t.run();
        expect(used(t)).toEqual([1, 2, 3]);
        expect(t.sleeps).toEqual([]);
        expect(leasesIn(t.store).filter((key) => !key.includes("cooldown"))).toEqual([]);
      }
    });

    it("tries no more often than prepare allowed: the wait's next round takes the next one", async () => {
      const one = { providers: ["claude-personal"], waitWhenLimited: true, extraTries: 1 };
      const t = await personSetup(true, limitedFirst(2), {
        person: one,
        further,
        waitMs: 1_000,
      });
      await t.run();
      expect(used(t)).toEqual([1, 2, 3]);
      expect(t.sleeps.filter((ms) => ms === 1_000)).toHaveLength(1);
      // Without extra tries (they couldn't be counted): as for one account, then the next round's.
      const none = { providers: ["claude-personal"], waitWhenLimited: true };
      const u = await personSetup(true, limitedFirst(1), { person: none, further, waitMs: 1_000 });
      await u.run();
      expect(used(u)).toEqual([1, 2]);
      expect(u.sleeps.filter((ms) => ms === 1_000)).toHaveLength(1);
    });
  });

  it("goes on when a status read fails while the author's slot is busy (NIC-2500)", async () => {
    const t = await personSetup(true, () => ({ [name(keys.batchOutput(0))]: output({}) }), {
      running: reads("throw", true),
    });
    await t.store.putText(personLeaseKey(USER, 0), heldLease());
    await t.run();
    // Busy past the wait, so on to the shared provider.
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual(["codex"]);
    expect(t.sleeps).toEqual([10_000]);
  });

  it("goes on when a status read fails between rounds on the author's limit (NIC-2500)", async () => {
    let runs = 0;
    const t = await personSetup(
      true,
      () => {
        runs += 1;
        const limited = { error: "plan_limit: usage limit reached" };
        return { [name(keys.batchOutput(0))]: output(runs === 1 ? limited : { findings: [] }) };
      },
      // Before the container, then between the rounds.
      { running: reads(true, "throw", true), person: { waitWhenLimited: true }, waitMs: 1 },
    );
    await t.run();
    expect(t.sleeps).toEqual([10_000, 1]);
    // It waits on the author, never the shared provider.
    expect(t.logs).toContain("batch not reviewed: waiting on the author's credentials");
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_PROVIDER)).toEqual(["claude-personal"]);
  });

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

  it("takes no slot on the author's credential once the runner is stopping", async () => {
    const t = await personSetup(true, () => ({}), {
      stopping: AbortSignal.abort(),
      running: async (arn) => arn !== HOLDER,
    });
    await t.store.putText(personLeaseKey(USER, 0), heldLease());
    await t.run();
    expect(await t.store.getText(personLeaseKey(USER, 0))).toContain(HOLDER);
    expect(await t.store.getText(keys.batchUrls(0))).toBeUndefined();
  });

  it.each([false, true])(
    "ends as the runner stops, and still counts as the deployment's (no shared provider: %s)",
    async (noShared) => {
      const stop = new AbortController();
      const personKey = personRefreshKey(RUN, 0, "claude-personal");
      const t = await personSetup(
        true,
        () => {
          stop.abort();
          return { [name(personKey)]: "handed back" };
        },
        { refresh: true, second: true, noShared, stopping: stop.signal },
      );
      await t.run();
      expect(t.fake.created).toHaveLength(1);
      expect(t.fake.created[0]?.spec.labels["lgtmoose.refresh"]).toBe(personKey);
      expect(await t.store.getText(personKey)).toBe("handed back");
      const attempts = await readAttempts((key) => t.store.getText(key), RUN, 0);
      expect(paidByPerson(attempts)).toBe(false);
    },
  );

  it("keeps a shallow answer's usage on its record when the next provider reviews (NIC-1467)", async () => {
    let calls = 0;
    const usage = { inputTokens: 900, outputTokens: 80, costUsd: 0.04 };
    const t = await personSetup(true, () => {
      calls += 1;
      return {
        [name(keys.batchOutput(0))]:
          calls === 1 ? output({ error: "shallow: no read", usage }) : output({ findings: [] }),
      };
    });
    await t.run();
    expect(JSON.parse((await t.store.getText(keys.batchAttempt(0, 0))) ?? "{}")).toMatchObject({
      outcome: "fell_back",
      reason: "shallow",
      usage,
    });
  });

  it("records the author's attempt when that fails at first, once the slot is given back (NIC-2528)", async () => {
    const usage = { inputTokens: 900, outputTokens: 80, costUsd: 0.04 };
    let calls = 0;
    const t = await personSetup(true, () => {
      calls += 1;
      return {
        [name(keys.batchOutput(0))]:
          calls === 1 ? output({ error: "shallow: no read", usage }) : output({ findings: [] }),
      };
    });
    const held: number[] = [];
    failWrites(t.store, "refused", 2, (key) => {
      if (key !== keys.batchAttempt(0, 0)) return false;
      held.push(leasesIn(t.store).length);
      return true;
    });
    await t.run();
    expect(t.sleeps).toEqual([10_000, 20_000]);
    expect(held).toEqual([0, 0, 0]);
    expect(JSON.parse((await t.store.getText(keys.batchAttempt(0, 0))) ?? "{}")).toMatchObject({
      reason: "shallow",
      usage,
    });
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

  it("ends a failure with no fallback on the author's token there, never re-running it on the providers", async () => {
    // As on AWS: the release says no fallback, so the batch is done (`BatchDone`).
    const t = await personSetup(true, () => ({
      [name(keys.batchOutput(0))]: output({ error: "model refused the prompt" }),
    }));
    await t.run();
    expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["claude-code"]);
    expect(await t.store.getText(keys.batchAttempt(0, 0))).toContain('"outcome":"failed"');
    expect(await t.store.getText(keys.batchAttempt(0, 1))).toBeUndefined();
  });

  describe("a batch that waits on its author (access.whenLimited next-personal or wait)", () => {
    const strict = {
      person: { providers: ["claude-personal"], waitWhenLimited: true },
      rounds: 3,
      waitMs: 1_000,
    };

    it("waits for their credential a bounded number of rounds, then ends unreviewed, never on the providers", async () => {
      const t = await personSetup(
        true,
        (_files, env) => ({
          [name(keys.batchOutput(0))]:
            env.LGTMOOSE_HARNESS === "claude-code"
              ? output({ error: "rate_limit: too many requests" })
              : output({ findings: [] }),
        }),
        strict,
      );
      await t.run();
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");
      expect(t.fake.created.length).toBeGreaterThan(0);
      // Waits between rounds, not after the last.
      // Three rounds: a wait between each, none after the last.
      expect(t.sleeps.filter((ms) => ms === 1_000)).toHaveLength(2);
      expect(
        t.logs.filter(
          (event) => event === "every personal credential is limited; waiting for a slot",
        ),
      ).toHaveLength(2);
      expect(t.logs).toContain("batch not reviewed: waiting on the author's credentials");
      // Recorded for the post step, which says the batch waits on its author.
      expect(await t.store.getText(keys.batchWaitedOnAuthor(0))).toContain('"waitedOnAuthor":true');
      // Nothing recorded at the providers' positions.
      expect(await t.store.getText(keys.batchAttempt(0, 1))).toBeUndefined();
    });

    it("tries once past the wait cap, then ends waiting on the author, never on the providers", async () => {
      const t = await personSetup(
        true,
        (_files, env) => ({
          [name(keys.batchOutput(0))]:
            env.LGTMOOSE_HARNESS === "claude-code"
              ? output({ error: "rate_limit: too many requests" })
              : output({ findings: [] }),
        }),
        { ...strict, person: { ...strict.person, onePass: true } },
      );
      await t.run();
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["claude-code"]);
      expect(t.sleeps.filter((ms) => ms === 1_000)).toEqual([]);
      expect(t.logs).toContain("batch not reviewed: waiting on the author's credentials");
      expect(await t.store.getText(keys.batchWaitedOnAuthor(0))).toContain('"waitedOnAuthor":true');
    });

    it("ends waiting on the author without trying past the cap on personal chains, never on the providers", async () => {
      const t = await personSetup(
        true,
        () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
        {
          ...strict,
          person: { ...strict.person, exhausted: true },
        },
      );
      await t.run();
      expect(t.fake.created).toEqual([]);
      expect(t.logs).toContain("batch not reviewed: waiting on the author's credentials");
      expect(await t.store.getText(keys.batchWaitedOnAuthor(0))).toContain('"waitedOnAuthor":true');
    });

    it("ends failed, not on the providers nor waiting, when their credential falls back for another reason", async () => {
      // No usable output is a fallback that isn't a limit: never the shared providers, with
      // whenLimited wait (`stayWhenLimited`) as with next-personal, and the batch is reported
      // failed, not as waiting on the author (no record).
      for (const person of [strict.person, { ...strict.person, stayWhenLimited: true }]) {
        const t = await personSetup(
          true,
          (_files, env) => ({
            [name(keys.batchOutput(0))]:
              env.LGTMOOSE_HARNESS === "claude-code" ? "not json" : output({ findings: [] }),
          }),
          { ...strict, person },
        );
        await t.run();
        expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["claude-code"]);
        expect(t.logs).toContain("batch failed on the author's credentials");
        expect(t.logs).not.toContain("batch not reviewed: waiting on the author's credentials");
        expect(await t.store.getText(keys.batchWaitedOnAuthor(0))).toBeUndefined();
      }
    });

    it("ends failed, not waiting, when every lease step of theirs fails, and never on the providers", async () => {
      const behave = (_files: Map<string, Buffer>, env: Record<string, string>) => ({
        [name(keys.batchOutput(0))]:
          env.LGTMOOSE_MODEL === "opus"
            ? output({ error: "plan_limit: usage limit reached" })
            : output({ findings: [] }),
      });
      const person = { providers: ["claude-personal", "claude-two"], waitWhenLimited: true };
      for (const stay of [{}, { stayWhenLimited: true }]) {
        const t = await personSetup(true, behave, {
          ...strict,
          second: true,
          person: { ...person, ...stay },
          leaseFails: ["claude-personal", "claude-two"],
        });
        await t.run();
        expect(t.fake.created).toEqual([]);
        expect(t.logs).toContain("batch failed on the author's credentials");
        expect(t.logs).not.toContain("batch not reviewed: waiting on the author's credentials");
        expect(await t.store.getText(keys.batchWaitedOnAuthor(0))).toBeUndefined();
      }
      // One lease step fails and the other credential is limited: the wait, as for a limit,
      // then waiting on the author once the rounds are spent.
      const limited = await personSetup(true, behave, {
        ...strict,
        second: true,
        person,
        leaseFails: ["claude-personal"],
      });
      await limited.run();
      expect(limited.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");
      expect(limited.logs).toContain("every personal credential is limited; waiting for a slot");
      expect(limited.logs).toContain("batch not reviewed: waiting on the author's credentials");
      // The author stored nothing for one, and the other's lease step fails: waiting on them.
      const unstored = await personSetup(false, behave, {
        ...strict,
        second: true,
        person,
        leaseFails: ["claude-two"],
      });
      await unstored.run();
      expect(unstored.fake.created).toEqual([]);
      expect(unstored.logs).toContain("batch not reviewed: waiting on the author's credentials");
    });

    it("ends unreviewed when the author's credential can't be used, rather than use the providers", async () => {
      const t = await personSetup(
        false,
        () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
        strict,
      );
      await t.run();
      expect(t.fake.created).toEqual([]);
      expect(t.logs).toContain("batch not reviewed: waiting on the author's credentials");
    });

    it("still falls back to the providers when the batch doesn't wait (whenLimited shared)", async () => {
      const t = await personSetup(
        true,
        (_files, env) => ({
          [name(keys.batchOutput(0))]:
            env.LGTMOOSE_HARNESS === "claude-code"
              ? output({ error: "plan_limit: usage limit reached" })
              : output({ findings: [] }),
        }),
        { person: { providers: ["claude-personal"], waitWhenLimited: false } },
      );
      await t.run();
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual([
        "claude-code",
        "codex",
      ]);
      expect(t.logs).not.toContain("batch not reviewed: waiting on the author's credentials");
      expect(await t.store.getText(keys.batchWaitedOnAuthor(0))).toBeUndefined();
    });

    it("verifies on the author's credential, on its deep-tier model, never on the providers", async () => {
      const t = await personSetup(
        true,
        () => ({ [name(keys.batchOutput(3))]: output({ findings: [] }) }),
        strict,
      );
      await t.run(3);
      expect(t.fake.created.map((c) => c.spec.env)).toEqual([
        expect.objectContaining({
          LGTMOOSE_HARNESS: "claude-code",
          LGTMOOSE_CREDENTIAL_SOURCE: "handoff",
          LGTMOOSE_MODEL: "opus",
        }),
      ]);
      expect(await t.store.getText(keys.batchAttempt(3, 0))).toContain('"outcome":"reviewed"');
    });

    it("skips verification when none of the author's credentials comes free, without the providers", async () => {
      const t = await personSetup(
        true,
        (_files, env) => ({
          [name(keys.batchOutput(3))]:
            env.LGTMOOSE_HARNESS === "claude-code"
              ? output({ error: "rate_limit: too many requests" })
              : output({ findings: [] }),
        }),
        strict,
      );
      await t.run(3);
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");
      expect(t.logs).toContain("verification skipped: waiting on the author's credentials");
      expect(await t.store.getText(keys.batchWaitedOnAuthor(3))).toBeDefined();
      expect(await t.store.getText(keys.batchAttempt(3, 1))).toBeUndefined();
    });

    it("keeps a verifier batch that doesn't wait on its author off their credentials, as before", async () => {
      const t = await personSetup(
        true,
        () => ({ [name(keys.batchOutput(3))]: output({ findings: [] }) }),
        { person: { providers: ["claude-personal"], waitWhenLimited: false } },
      );
      await t.run(3);
      expect(t.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).toEqual(["codex"]);
      expect(t.audit.some((line) => line.startsWith("personal credential lease taken"))).toBe(
        false,
      );
    });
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

  it("waits for the author's used-up Grok Build plan, and starts nothing on it days later (NIC-2616)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const t = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ error: WEEKLY_LIMIT }) }),
      { grokBuild: true, person: { waitWhenLimited: true } },
    );
    await t.run(0);
    expect(t.fake.created).toHaveLength(1);
    vi.setSystemTime(Date.now() + 4 * 24 * 60 * 60_000);
    await t.run(1);
    // No container, on the plan or a shared provider: both end waiting on the author.
    expect(t.fake.created).toHaveLength(1);
    expect(
      t.logs.filter((line) => line === "batch not reviewed: waiting on the author's credentials"),
    ).toHaveLength(2);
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

    // Both stored, the first limited: each round waits on it, never the second, and the batch
    // ends unreviewed rather than use the shared providers (it waits on its author).
    const slept: number[] = [];
    const stay = await personSetup(true, limitedFirst, { second: true, person, slept });
    await stay.run();
    expect(stay.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).not.toContain("opus");
    expect(slept).toContain(PERSON_LIMITED_WAIT_MS);
    expect(stay.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");

    // Both stored, the first gives no usable output (not a limit): never the second personal
    // one, nor the shared providers (the batch waits on its author): it ends failed.
    const unusable = await personSetup(true, () => ({}), { second: true, person });
    await unusable.run();
    const models = unusable.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL);
    expect(models).toEqual(["sonnet"]);
    expect(unusable.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");
    expect(unusable.logs).toContain("batch failed on the author's credentials");

    // Both stored, the first refused for auth: it cools down, and the next batch finds it
    // stored but not usable. That ends the personal chain too, unreviewed: neither the second
    // personal one nor the shared providers.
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
    expect(refused.fake.created.slice(before)).toEqual([]);
    expect(refused.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");
    expect(refused.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).not.toContain("opus");
    // Refused on this batch: it failed there. The next found it unusable: it waits on them.
    expect(await refused.store.getText(keys.batchWaitedOnAuthor(0))).toBeUndefined();
    expect(await refused.store.getText(keys.batchWaitedOnAuthor(1))).toBeDefined();

    // Both stored, the first's secret can't be described for now: it may be stored, so the
    // personal chain ends there, never the second personal one, nor the shared providers: the
    // batch waits on the author.
    const undescribed = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      { second: true, person, describeFails: `lgtmoose/person/${USER}/claude-personal` },
    );
    await undescribed.run();
    expect(undescribed.fake.created).toEqual([]);
    expect(await undescribed.store.getText(keys.batchWaitedOnAuthor(0))).toBeDefined();

    // Both stored, the first's lease can't be taken (the broker threw): nothing was used, but
    // "wait" uses only the first, so the round ends there: failed, never the second nor the
    // shared providers.
    const leaseThrew = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      { second: true, person, leaseFails: ["claude-personal"] },
    );
    await leaseThrew.run();
    expect(leaseThrew.fake.created).toEqual([]);
    expect(leaseThrew.logs).toContain("batch failed on the author's credentials");
    // Without "wait", the next personal provider.
    const nextAfterThrow = await personSetup(
      true,
      () => ({ [name(keys.batchOutput(0))]: output({ findings: [] }) }),
      {
        second: true,
        person: { providers: person.providers, waitWhenLimited: true },
        leaseFails: ["claude-personal"],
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
    // Each batch still tried the person's credential, then ended waiting on the author, never on
    // the shared provider.
    expect(t.fake.created.filter((c) => c.spec.env.LGTMOOSE_HARNESS === "codex")).toHaveLength(0);
    for (let index = 0; index < 8; index += 1) {
      expect(await t.store.getText(keys.batchWaitedOnAuthor(index))).toBeDefined();
    }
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
    // The first was never run again. The batch waits on its author, so once the rounds are
    // spent it ends waiting on them, never on the shared provider.
    const later = s.fake.created.slice(before).map((c) => c.spec.env.LGTMOOSE_MODEL);
    expect(later).not.toContain("sonnet");
    expect(s.fake.created.map((c) => c.spec.env.LGTMOOSE_HARNESS)).not.toContain("codex");
    expect(s.logs).toContain("batch not reviewed: waiting on the author's credentials");
    expect(await s.store.getText(keys.batchWaitedOnAuthor(1))).toContain('"waitedOnAuthor":true');
  });

  it("waits only when every credential tried was limited, and not after the last round", async () => {
    const person = { providers: ["claude-personal", "claude-two"], waitWhenLimited: true };
    // The first gives no usable output, the second hits a limit: no wait, and the first isn't
    // run again. The batch waits on its author, so it never goes to the shared providers: it
    // ends failed, since one of theirs failed for something other than a limit.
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
    expect(mixed.fake.created.map((c) => c.spec.env.LGTMOOSE_MODEL)).toEqual(["sonnet", "opus"]);
    expect(slept).not.toContain(PERSON_LIMITED_WAIT_MS);
    expect(mixed.logs).toContain("batch failed on the author's credentials");
    expect(await mixed.store.getText(keys.batchWaitedOnAuthor(0))).toBeUndefined();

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
