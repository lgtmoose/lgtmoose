import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetsSchema, type VerifyRunSetup } from "@lgtmoose/config";
import { headKeys } from "@lgtmoose/pipeline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCommand } from "./env.js";
import type { ControlDeps, VerifyVariableSources } from "./ports.js";
import { automaticRequestKey } from "./verify-auto.js";
import { verifyRunUrls, verifySetupUrls } from "./presign.js";
import type { SpendStore } from "./spend.js";
import type { VerifyCompute } from "./verify-compute.js";
import type { VerifyFindingStore } from "./verify-findings.js";
import {
  RESULT_UNVERIFIED,
  RUNNER_POLL_SECONDS,
  SETUP_COMMAND_FAILED,
  SETUP_DEADLINE_MS,
  VERIFY_BUDGET_REACHED,
  finishVerifyRun,
  prepareVerifyRun,
  noScenariosReason,
  runnerInput,
  storedScenarios,
  verifyRunKeys,
  type VerifyRunRow,
  type VerifyRunStore,
} from "./verify-run-task.js";

const ID = "11111111-2222-4333-8444-555555555555";
const HEAD = "c".repeat(40);
const SETUP: VerifyRunSetup = {
  image: "node24",
  start: { commands: ["pnpm install --frozen-lockfile", "pnpm dev"] },
  ready: { url: "http://localhost:3000/health" },
  readyTimeoutMinutes: 10,
  environment: "staging",
  hosts: [],
};
const DOCUMENT = {
  version: 1 as const,
  scenarios: [{ id: "home", title: "Home loads", steps: [{ action: "navigate", url: "/" }] }],
};
const PLAN = JSON.stringify({
  version: 1,
  plan: {},
  scenarios: { document: DOCUMENT, reasons: { home: "the change is on the home page" }, notes: [] },
});

/** Why a run whose environment has nothing stored is blocked (NIC-2524). */
const NOTHING_STORED =
  "ResourceNotFoundException. Nothing is stored for environment `staging` of `acme/web`. " +
  "Environments are stored by the repository's name, so one that was renamed or moved needs its " +
  "environment set up again. Whoever runs this deployment does that with " +
  "`lgtmoose verify env set acme/web staging`";

describe("storedScenarios: the run's app's scenarios from the head's plan (NIC-1873)", () => {
  const screened = (id: string) => ({
    document: { ...DOCUMENT, scenarios: [{ ...DOCUMENT.scenarios[0], id }] },
    reasons: { [id]: "r" },
    notes: [],
  });

  it('takes the plan\'s scenarios for app "", as before verify.apps', () => {
    expect(storedScenarios(PLAN)).toEqual(DOCUMENT);
    expect(storedScenarios(PLAN, "")).toEqual(DOCUMENT);
    expect(storedScenarios(PLAN, "web")).toBeUndefined();
  });

  it("takes a named app's own scenarios, and none for an app without any", () => {
    const text = JSON.stringify({
      version: 1,
      plan: {},
      scenariosByApp: { web: screened("web-home"), api: { reasons: {}, notes: ["Dropped"] } },
    });
    expect(storedScenarios(text, "web")?.scenarios.map((s) => s.id)).toEqual(["web-home"]);
    expect(storedScenarios(text, "api")).toBeUndefined();
    expect(storedScenarios(text, "admin")).toBeUndefined();
    expect(storedScenarios(text, "constructor")).toBeUndefined();
    expect(storedScenarios(text)).toBeUndefined();
    // A stored name that isn't an app name doesn't validate: none for any app.
    const bad = JSON.stringify({ version: 1, plan: {}, scenariosByApp: { Web: screened("x") } });
    expect(storedScenarios(bad, "web")).toBeUndefined();
  });

  it("takes an app's scenarios that sign in, in format 2, as they were kept (NIC-1885)", () => {
    const signIn = {
      version: 2,
      scenarios: [
        {
          id: "sign-in",
          title: "Signs in",
          steps: [{ action: "fill", target: { label: "Email" }, fromEnv: "VERIFY_LOGIN_EMAIL" }],
        },
      ],
    };
    const text = JSON.stringify({
      version: 1,
      plan: {},
      scenariosByApp: {
        web: { document: signIn, reasons: { "sign-in": "r" }, notes: [] },
        api: screened("api-home"),
      },
    });
    expect(storedScenarios(text, "web")).toEqual(signIn);
    expect(storedScenarios(text, "api")?.version).toBe(1);
  });
});

describe("runnerInput: a run's setup as the runner's input", () => {
  it("runs the last start command, the others first, with an empty environment", () => {
    const made = runnerInput(SETUP, DOCUMENT as never);
    expect(made).toEqual({
      totalTimeoutMs: 20 * 60_000,
      input: {
        version: 1,
        checkoutDir: "/work/checkout",
        app: {
          setup: ["pnpm install --frozen-lockfile"],
          start: "pnpm dev",
          baseUrl: "http://localhost:3000",
        },
        ready: { url: "http://localhost:3000/health", timeoutMs: 10 * 60_000 },
        env: {},
        scenarios: DOCUMENT,
        limits: { totalTimeoutMs: 20 * 60_000 },
      },
    });
  });

  it("waits on a port on loopback, and keeps the run within its longest limit", () => {
    const made = runnerInput(
      { ...SETUP, ready: { port: 8080 }, readyTimeoutMinutes: 60 },
      DOCUMENT as never,
    );
    expect(made).toMatchObject({
      totalTimeoutMs: 40 * 60_000,
      input: {
        app: { baseUrl: "http://127.0.0.1:8080" },
        ready: { port: 8080, timeoutMs: 30 * 60_000 },
      },
    });
  });

  it("blocks a run recorded before base images, and a ready URL off loopback", () => {
    // As `verify_runs` holds a run recorded with the earlier `start: { image }` or no `image`.
    const recorded = "the run was recorded before `verify.image` named a base image";
    expect(runnerInput({ ...SETUP, image: undefined } as never, DOCUMENT as never)).toEqual({
      blocked: recorded,
    });
    expect(
      runnerInput({ start: { image: "ghcr.io/acme/web:1" } } as never, DOCUMENT as never),
    ).toEqual({ blocked: recorded });
    for (const url of ["https://localhost:3000/health", "http://api.staging.example.com/health"]) {
      expect(runnerInput({ ...SETUP, ready: { url } }, DOCUMENT as never)).toEqual({
        blocked: "the runner checks only an http ready URL on localhost for now",
      });
    }
  });
});

function fakeStore(row: VerifyRunRow | undefined) {
  const settled: { status: string; reason?: string }[] = [];
  const begun: string[] = [];
  let status = row?.status;
  let nonce = row?.nonce;
  const store: VerifyRunStore = {
    get: async (id) =>
      id === row?.id && status !== undefined
        ? { ...row, status, ...(nonce === undefined ? {} : { nonce }) }
        : undefined,
    settle: async (_id, next, reason) => {
      settled.push({ status: next, ...(reason === undefined ? {} : { reason }) });
      const changed = status === "queued" || status === "running";
      if (changed) status = next;
      return changed;
    },
    begin: async (_id, next) => {
      begun.push(next);
      if (status === "queued" || status === "running") {
        status = "running";
        nonce = next;
      }
    },
  };
  return { store, settled, begun };
}

/** No spend ledger in these deps, so nothing asks for a price or a task's times. */
const NO_COMPUTE: VerifyCompute = {
  hourlyUsd: async () => {
    throw new Error("not priced");
  },
  taskTimes: async () => {
    throw new Error("no task");
  },
};

let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "verify-run-task-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const SECRET = "lgtmoose/verify/acme/web/staging";
const VALUES = { API_KEY: "test-key-123", BASE: "https://api.staging.example.com" };

function fakeDeps(
  objects: Map<string, string>,
  secret: () => Promise<string> = async () => JSON.stringify(VALUES),
) {
  const comments: { installationId: number; target: unknown; body: string }[] = [];
  const logged: string[] = [];
  const cloned: unknown[] = [];
  const archived: string[][] = [];
  const files: string[] = [];
  const deleted: string[] = [];
  const secretsRead: string[] = [];
  const deps = {
    store: {
      getText: async (key: string) => objects.get(key),
      putText: async (key: string, body: string) => {
        objects.set(key, body);
      },
      putFile: async (key: string) => {
        files.push(key);
      },
      delete: async (key: string) => {
        deleted.push(key);
        objects.delete(key);
      },
    },
    readVerifyEnvironment: async (name: string) => {
      secretsRead.push(name);
      return secret();
    },
    github: async (installationId: number) => ({
      token: async () => `token-${installationId}`,
      conversation: {
        comment: async (target: unknown, body: string) => {
          comments.push({ installationId, target, body });
        },
      },
    }),
    cloneUrl: (owner: string, repo: string) => `https://github.com/${owner}/${repo}.git`,
    clone: async (options: { dir: string }) => {
      cloned.push(options);
      await mkdir(join(options.dir, ".git"), { recursive: true });
      await writeFile(join(options.dir, "package.json"), "{}");
    },
    archive: async (dir: string) => {
      archived.push(await readdir(dir));
    },
    workDir: async () => ({ dir: work, remove: async () => undefined }),
    log: (message: string) => {
      logged.push(message);
    },
    verifyCompute: NO_COMPUTE,
  } as unknown as ControlDeps & {
    verifyCompute: VerifyCompute;
    readVerifyEnvironment: (name: string) => Promise<string>;
  };
  return { deps, cloned, archived, files, comments, logged, deleted, secretsRead };
}

/** What finish deletes: the input, and the setup input and packed /work (NIC-1382). */
const RUN_OBJECTS = [verifyRunKeys(ID).input, verifyRunKeys(ID).setup, verifyRunKeys(ID).work];

const ROW: VerifyRunRow = {
  id: ID,
  repo: "acme/web",
  prNumber: 12,
  headSha: HEAD,
  app: "",
  setup: SETUP,
  status: "queued",
  blocking: false,
  requestKey: "900",
  installationId: 7,
};

describe("prepareVerifyRun: the checkout and the input, in the run's own objects", () => {
  it("clones the head, packs it without .git, writes the input and says how long to wait", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const runs = fakeStore(ROW);
    const prepared = await prepareVerifyRun(
      { ...f.deps, verifyRuns: runs.store },
      { verifyRunId: ID, installationId: 7 },
    );
    // The run's own limit (20 minutes) and the start-up allowance (10), then it's stopped. The
    // workflow picks the run task by `image`.
    expect(prepared).toEqual({
      run: true,
      image: "node24",
      polls: (30 * 60) / RUNNER_POLL_SECONDS,
      setup: false,
      setupPolls: 0,
    });
    // No setup input without `verify.setup`.
    expect(objects.has(verifyRunKeys(ID).setup)).toBe(false);
    expect(f.cloned).toEqual([
      expect.objectContaining({
        url: "https://github.com/acme/web.git",
        headSha: HEAD,
        token: "token-7",
      }),
    ]);
    expect(f.archived).toEqual([["package.json"]]);
    expect(f.files).toEqual([`runs/${ID}/checkout.tar.gz`]);
    // The input holds the environment's values, read here, and the nonce it recorded.
    expect(f.secretsRead).toEqual([SECRET]);
    const input = JSON.parse(objects.get(verifyRunKeys(ID).input) ?? "{}");
    expect(input.env).toEqual(VALUES);
    expect(input.scenarios).toEqual(DOCUMENT);
    expect(runs.begun).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(input.nonce).toBe(runs.begun[0]);
    expect(runs.settled).toEqual([]);
  });

  it("writes the setup input, with no environment value, and runs the setup task first (NIC-1382)", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const runs = fakeStore({
      ...ROW,
      setup: { ...SETUP, setup: { commands: ["make deps-only"] } },
    });
    const prepared = await prepareVerifyRun(
      { ...f.deps, verifyRuns: runs.store },
      { verifyRunId: ID, installationId: 7 },
    );
    // The setup task's 20 minutes and its start-up allowance, looked at every 30 seconds.
    expect(SETUP_DEADLINE_MS).toBe(30 * 60_000);
    expect(prepared).toEqual({
      run: true,
      image: "node24",
      polls: (30 * 60) / RUNNER_POLL_SECONDS,
      setup: true,
      setupPolls: SETUP_DEADLINE_MS / 1000 / RUNNER_POLL_SECONDS,
    });
    const text = objects.get(verifyRunKeys(ID).setup) ?? "";
    expect(JSON.parse(text)).toEqual({ version: 1, commands: ["make deps-only"] });
    for (const value of Object.values(VALUES)) expect(text).not.toContain(value);
    // The run's input is as before: the setup commands aren't among its start commands.
    const input = JSON.parse(objects.get(verifyRunKeys(ID).input) ?? "{}");
    expect(JSON.stringify(input)).not.toContain("deps-only");
  });

  it("gives each run a nonce of its own", async () => {
    const nonces: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
      const runs = fakeStore(ROW);
      await prepareVerifyRun(
        { ...fakeDeps(objects).deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      );
      nonces.push(...runs.begun);
    }
    expect(new Set(nonces).size).toBe(2);
  });

  it("reads the secret by the repository lowercased, as the stacks name it", async () => {
    const objects = new Map([[headKeys("Acme/Web", 12, HEAD).verifyPlan, PLAN]]);
    const runs = fakeStore({ ...ROW, repo: "Acme/Web" });
    const f = fakeDeps(objects);
    await prepareVerifyRun(
      { ...f.deps, verifyRuns: runs.store },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(f.secretsRead).toEqual([SECRET]);
  });

  it("blocks the run as env_unreadable, naming only the AWS error, when the secret doesn't exist", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const missing = Object.assign(new Error(`no secret ${SECRET}`), {
      name: "ResourceNotFoundException",
    });
    const f = fakeDeps(objects, () => Promise.reject(missing));
    const runs = fakeStore(ROW);
    await expect(
      prepareVerifyRun(
        { ...f.deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toEqual({ run: false });
    expect(runs.settled).toEqual([
      {
        status: "blocked",
        reason: `the environment's secret couldn't be read (env_unreadable): ${NOTHING_STORED}`,
      },
    ]);
    // Nothing is cloned or written, and the run never starts.
    expect(f.cloned).toEqual([]);
    expect(objects.has(verifyRunKeys(ID).input)).toBe(false);
    expect(runs.begun).toEqual([]);
    expect(f.comments).toEqual([
      expect.objectContaining({ body: expect.stringContaining(`${NOTHING_STORED}.`) }),
    ]);
  });

  it("blocks a secret that isn't a JSON object of strings, and never quotes it", async () => {
    for (const value of ["not json test-key-123", '["test-key-123"]', '{"API_KEY":123456}']) {
      const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
      const f = fakeDeps(objects, async () => value);
      const runs = fakeStore(ROW);
      await expect(
        prepareVerifyRun(
          { ...f.deps, verifyRuns: runs.store },
          { verifyRunId: ID, installationId: 7 },
        ),
      ).resolves.toEqual({ run: false });
      const [settled] = runs.settled;
      expect(settled?.reason).toMatch(
        /^the environment's secret couldn't be read \(env_unreadable\): /,
      );
      expect(settled?.reason).not.toContain("test-key-123");
      expect(settled?.reason).not.toContain("123456");
      expect(f.cloned).toEqual([]);
    }
  });

  it("blocks a run with no scenarios for its head, and clones nothing", async () => {
    const f = fakeDeps(new Map());
    const runs = fakeStore(ROW);
    await expect(
      prepareVerifyRun(
        { ...f.deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toEqual({ run: false });
    expect(runs.settled).toEqual([
      {
        status: "blocked",
        reason: "no scenarios for this head: the verification planner wrote none",
      },
    ]);
    expect(f.cloned).toEqual([]);
    // It ended, so it says so on the PR.
    expect(f.comments).toEqual([
      {
        installationId: 7,
        target: { owner: "acme", repo: "web", number: 12 },
        body: expect.stringContaining("the verification planner wrote none"),
      },
    ]);
  });

  it("blocks a run whose app has no scenarios at its head, naming the app (NIC-1873)", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    // The app is the run row's, recorded when the request was accepted.
    const runs = fakeStore({ ...ROW, app: "api" });
    await expect(
      prepareVerifyRun(
        { ...f.deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toEqual({ run: false });
    const reason =
      "no scenarios for app api at this head (no_app_scenarios): the verification planner wrote none for it";
    expect(noScenariosReason("api")).toBe(reason);
    expect(runs.settled).toEqual([{ status: "blocked", reason }]);
    expect(f.cloned).toEqual([]);
    expect(f.comments).toEqual([
      expect.objectContaining({ body: expect.stringContaining(`Why: ${reason}.`) }),
    ]);
  });

  it("runs an app's own scenarios from the head's plan (NIC-1873)", async () => {
    const api = { ...DOCUMENT, scenarios: [{ ...DOCUMENT.scenarios[0], id: "api-home" }] };
    const plan = JSON.stringify({
      version: 1,
      plan: {},
      scenariosByApp: { api: { document: api, reasons: { "api-home": "r" }, notes: [] } },
    });
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, plan]]);
    const f = fakeDeps(objects);
    const runs = fakeStore({ ...ROW, app: "api" });
    const prepared = await prepareVerifyRun(
      { ...f.deps, verifyRuns: runs.store },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(prepared).toMatchObject({ run: true });
    expect(JSON.parse(objects.get(verifyRunKeys(ID).input) ?? "{}").scenarios).toEqual(api);
  });

  it("gives an app's run its own setup, environment and scenarios, from its row (NIC-1873)", async () => {
    const web = { ...DOCUMENT, scenarios: [{ ...DOCUMENT.scenarios[0], id: "web-home" }] };
    const api = { ...DOCUMENT, scenarios: [{ ...DOCUMENT.scenarios[0], id: "api-home" }] };
    const plan = JSON.stringify({
      version: 1,
      plan: {},
      scenarios: { document: DOCUMENT, reasons: { home: "r" }, notes: [] },
      scenariosByApp: {
        web: { document: web, reasons: { "web-home": "r" }, notes: [] },
        api: { document: api, reasons: { "api-home": "r" }, notes: [] },
      },
    });
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, plan]]);
    const f = fakeDeps(objects);
    const runs = fakeStore({
      ...ROW,
      app: "api",
      setup: {
        image: "python312",
        setup: { commands: ["pip install -r apps/api/requirements.txt"] },
        start: { commands: ["python -m api"] },
        ready: { port: 8080 },
        readyTimeoutMinutes: 5,
        environment: "qa",
        hosts: ["api.qa.example.com"],
      },
    });
    const prepared = await prepareVerifyRun(
      { ...f.deps, verifyRuns: runs.store },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(prepared).toMatchObject({ run: true, image: "python312", setup: true });
    // The app's environment's secret, not another app's.
    expect(f.secretsRead).toEqual(["lgtmoose/verify/acme/web/qa"]);
    const input = JSON.parse(objects.get(verifyRunKeys(ID).input) ?? "{}");
    expect(input.app).toEqual({
      setup: [],
      start: "python -m api",
      baseUrl: "http://127.0.0.1:8080",
    });
    expect(input.ready).toEqual({ port: 8080, timeoutMs: 5 * 60_000 });
    expect(input.scenarios).toEqual(api);
    expect(JSON.parse(objects.get(verifyRunKeys(ID).setup) ?? "{}")).toEqual({
      version: 1,
      commands: ["pip install -r apps/api/requirements.txt"],
    });
  });

  it("starts nothing for a run that's already settled", async () => {
    const f = fakeDeps(new Map());
    const runs = fakeStore({ ...ROW, status: "blocked" });
    await expect(
      prepareVerifyRun(
        { ...f.deps, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      ),
    ).resolves.toEqual({ run: false });
    expect(runs.settled).toEqual([]);
    expect(f.comments).toEqual([]);
  });
});

/** A spend ledger that records the verify reservations and settlements it's asked for. */
function fakeSpend(reserved: boolean, capUsd = 20) {
  const calls: unknown[][] = [];
  const store = {
    reserveVerify: async (...args: unknown[]) => {
      calls.push(["reserve", ...args.slice(0, 4)]);
      return { reserved, repoMonthUsd: 0 };
    },
    settle: async (runId: string, costUsd: number) => {
      calls.push(["settle", runId, costUsd]);
      return undefined;
    },
  } as unknown as SpendStore;
  return {
    calls,
    spend: { store, budgets: budgetsSchema.parse({ verifyPerRepoMonthlyUsd: capUsd }) },
  };
}

describe("prepareVerifyRun: the run's runner compute against its repository's verify cap", () => {
  const compute = (hourlyUsd: number): VerifyCompute => ({
    hourlyUsd: async () => hourlyUsd,
    taskTimes: async () => undefined,
  });

  it("reserves the run task's limit and start-up allowance at its price before the clone", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const ledger = fakeSpend(true, 5);
    const prepared = await prepareVerifyRun(
      {
        ...f.deps,
        spend: ledger.spend,
        verifyCompute: compute(0.6),
        verifyRuns: fakeStore(ROW).store,
      },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(prepared).toMatchObject({ run: true });
    // 20 minutes of the run's own limit and 10 of start-up, at 0.60 USD an hour.
    expect(ledger.calls).toEqual([
      ["reserve", ID, { repo: "acme/web", prNumber: 12 }, expect.closeTo(0.3, 6), 5],
    ]);
    expect(f.cloned).toHaveLength(1);
  });

  it("reserves the setup task's longest time too, with verify.setup (NIC-1382)", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const ledger = fakeSpend(true, 5);
    await prepareVerifyRun(
      {
        ...f.deps,
        spend: ledger.spend,
        verifyCompute: compute(0.6),
        verifyRuns: fakeStore({ ...ROW, setup: { ...SETUP, setup: { commands: ["make deps"] } } })
          .store,
      },
      { verifyRunId: ID, installationId: 7 },
    );
    // The run's 30 minutes and the setup task's 30, at 0.60 USD an hour.
    expect(ledger.calls).toEqual([
      ["reserve", ID, { repo: "acme/web", prNumber: 12 }, expect.closeTo(0.6, 6), 5],
    ]);
  });

  it("with setup: auto, picks the head's command, or blocks and gives the reservation back (NIC-1384)", async () => {
    const prepare = async (...lockfiles: string[]) => {
      const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
      const f = fakeDeps(objects);
      const ledger = fakeSpend(true, 5);
      const runs = fakeStore({ ...ROW, setup: { ...SETUP, setup: { commands: "auto" } } });
      const clone = async (options: { dir: string }) => {
        await mkdir(options.dir, { recursive: true });
        for (const name of lockfiles) await writeFile(join(options.dir, name), "");
      };
      const prepared = await prepareVerifyRun(
        {
          ...f.deps,
          clone: clone as never,
          log: (message, fields) => f.logged.push(`${message} ${JSON.stringify(fields)}`),
          spend: ledger.spend,
          verifyCompute: compute(0.6),
          verifyRuns: runs.store,
        },
        { verifyRunId: ID, installationId: 7 },
      );
      await rm(join(work, "checkout"), { recursive: true, force: true });
      return { ...f, objects, prepared, runs, calls: ledger.calls };
    };
    // Reserved with the setup task's 30 minutes, before the clone says which command.
    const reserve = ["reserve", ID, { repo: "acme/web", prNumber: 12 }, expect.closeTo(0.6, 6), 5];

    const one = await prepare("package-lock.json");
    expect(one.prepared).toMatchObject({ run: true, setup: true, setupPolls: 60 });
    expect(JSON.parse(one.objects.get(verifyRunKeys(ID).setup) ?? "")).toEqual({
      version: 1,
      commands: ["npm ci"],
    });
    expect(one.logged.join("\n")).toContain('"command":"npm ci"');
    expect(one.calls).toEqual([reserve]);

    for (const lockfiles of [[], ["package-lock.json", "go.sum"]]) {
      const none = await prepare(...lockfiles);
      expect(none.prepared).toEqual({ run: false });
      expect(none.runs.settled).toEqual([
        { status: "blocked", reason: expect.stringContaining("write the") },
      ]);
      expect(none.comments).toEqual([
        expect.objectContaining({ body: expect.stringContaining("Why: `setup: auto` found") }),
      ]);
      // No finish runs, so prepare settles the reservation. Nothing is stored.
      expect(none.calls).toEqual([reserve, ["settle", ID, 0]]);
      expect(none.files).toEqual([]);
      expect(none.objects.has(verifyRunKeys(ID).input)).toBe(false);
    }
  });

  it("blocks a run that would pass the cap, says so on the PR, and clones nothing", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const runs = fakeStore(ROW);
    const prepared = await prepareVerifyRun(
      {
        ...f.deps,
        spend: fakeSpend(false).spend,
        verifyCompute: compute(0.6),
        verifyRuns: runs.store,
      },
      { verifyRunId: ID, installationId: 7 },
    );
    expect(prepared).toEqual({ run: false });
    expect(runs.settled).toEqual([{ status: "blocked", reason: VERIFY_BUDGET_REACHED }]);
    expect(f.cloned).toEqual([]);
    expect(f.comments).toEqual([
      expect.objectContaining({
        body: expect.stringContaining("Why: verify budget reached for this repository."),
      }),
    ]);
  });
});

describe("prepareVerifyRun: settings and secret variables beside the environment's secret (NIC-1910)", () => {
  const named = (name: string, message = `about ${SECRET}`) =>
    Object.assign(new Error(message), { name });
  const notFound = () => Promise.reject(named("ResourceNotFoundException"));

  /** A prepare whose secrets are read by name from `stored`, with these settings and secret variables. */
  async function prepare(
    stored: Record<string, string | Error>,
    sources: Partial<VerifyVariableSources> & { settingsList?: { name: string; value: string }[] },
  ) {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const f = fakeDeps(objects);
    const read: string[] = [];
    const runs = fakeStore(ROW);
    const verifyVariables: VerifyVariableSources = {
      settings: sources.settings ?? (async () => sources.settingsList ?? []),
      secretNames: sources.secretNames ?? (async () => []),
    };
    const prepared = prepareVerifyRun(
      {
        ...f.deps,
        verifyRuns: runs.store,
        verifyVariables,
        readVerifyEnvironment: async (name: string) => {
          read.push(name);
          const value = Object.hasOwn(stored, name) ? stored[name] : undefined;
          if (value === undefined) return notFound();
          if (value instanceof Error) throw value;
          return value;
        },
      },
      { verifyRunId: ID, installationId: 7 },
    );
    return { prepared, objects, runs, read, f };
  }
  const input = (objects: Map<string, string>) =>
    JSON.parse(objects.get(verifyRunKeys(ID).input) ?? "{}") as { env?: Record<string, string> };

  it("merges the environment's secret, its settings and its secret variables, read by their own names", async () => {
    const p = await prepare(
      {
        [SECRET]: JSON.stringify(VALUES),
        [`${SECRET}/DB_PASSWORD`]: "hunter2-db",
      },
      {
        settingsList: [{ name: "FLAG", value: "on" }],
        secretNames: async (repo, environment) => {
          expect([repo, environment]).toEqual(["acme/web", "staging"]);
          return ["DB_PASSWORD"];
        },
      },
    );
    await expect(p.prepared).resolves.toMatchObject({ run: true });
    expect(input(p.objects).env).toEqual({ ...VALUES, FLAG: "on", DB_PASSWORD: "hunter2-db" });
    expect(p.read).toEqual([SECRET, `${SECRET}/DB_PASSWORD`]);
  });

  it("runs an environment that has only settings and secret variables", async () => {
    const p = await prepare(
      { [`${SECRET}/TOKEN`]: "t" },
      { settingsList: [{ name: "FLAG", value: "on" }], secretNames: async () => ["TOKEN"] },
    );
    await expect(p.prepared).resolves.toMatchObject({ run: true });
    expect(input(p.objects).env).toEqual({ FLAG: "on", TOKEN: "t" });
  });

  it("blocks as env_unreadable, as before, when nothing is stored at all", async () => {
    const p = await prepare({}, {});
    await expect(p.prepared).resolves.toEqual({ run: false });
    expect(p.runs.settled).toEqual([
      {
        status: "blocked",
        reason: `the environment's secret couldn't be read (env_unreadable): ${NOTHING_STORED}`,
      },
    ]);
  });

  it("blocks a variable stored in two places, naming the variable and never a value", async () => {
    const p = await prepare(
      { [SECRET]: JSON.stringify(VALUES), [`${SECRET}/FLAG`]: "secret-flag-value" },
      {
        settingsList: [{ name: "API_KEY", value: "setting-key-value" }],
        secretNames: async () => ["FLAG"],
      },
    );
    await expect(p.prepared).resolves.toEqual({ run: false });
    const reason = p.runs.settled[0]?.reason ?? "";
    expect(reason).toBe(
      "the environment's secret couldn't be read (env_unreadable): the variable API_KEY is stored in more than one place",
    );
    for (const value of ["test-key-123", "setting-key-value", "secret-flag-value"]) {
      expect(reason).not.toContain(value);
    }
    expect(p.f.cloned).toEqual([]);
  });

  it("holds the merged variables to the limits, and leaves an environment with only its own secret as it was", async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ name: `S${i}`, value: "x" }));
    const count = await prepare({}, { settingsList: many });
    await expect(count.prepared).resolves.toEqual({ run: false });
    expect(count.runs.settled[0]?.reason).toBe(
      "the environment's secret couldn't be read (env_unreadable): An environment holds at most 100 variables.",
    );
    const big = await prepare(
      { [SECRET]: JSON.stringify({ A: "x".repeat(30 * 1024) }) },
      { settingsList: [{ name: "B", value: "y".repeat(4000) }] },
    );
    await expect(big.prepared).resolves.toEqual({ run: false });
    expect(big.runs.settled[0]?.reason).toBe(
      "the environment's secret couldn't be read (env_unreadable): The values take more than 32 KB.",
    );
    const legacy = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`L${i}`, "x"]));
    const old = await prepare({ [SECRET]: JSON.stringify(legacy) }, {});
    await expect(old.prepared).resolves.toMatchObject({ run: true });
    expect(input(old.objects).env).toEqual(legacy);
  });

  it("fails the step, blocking nothing, when a listed secret variable or a list can't be read", async () => {
    for (const p of [
      await prepare({}, { secretNames: async () => ["GONE"] }),
      await prepare(
        { [`${SECRET}/SLOW`]: named("ThrottlingException") },
        { secretNames: async () => ["SLOW"] },
      ),
    ]) {
      await expect(p.prepared).rejects.toThrow(
        /^The environment's secret variable (GONE|SLOW) couldn't be read: (ResourceNotFoundException|ThrottlingException)$/,
      );
      expect(p.runs.settled).toEqual([]);
    }
    const listing = await prepare(
      {},
      {
        settings: async () => {
          throw new Error(`AWS failed on ${SECRET}`, { cause: named("AccessDeniedException") });
        },
      },
    );
    await expect(listing.prepared).rejects.toThrow(
      new Error(
        "The environment's settings or secret variables couldn't be listed: AccessDeniedException",
      ),
    );
    expect(listing.runs.settled).toEqual([]);
  });

  it("leaves out an environment secret scheduled for deletion only when there are settings or secret variables", async () => {
    const scheduled = named("InvalidRequestException", "It is marked for deletion.");
    const alone = await prepare({ [SECRET]: scheduled }, {});
    await expect(alone.prepared).rejects.toThrow(
      new Error("The environment's secret couldn't be read: InvalidRequestException"),
    );
    const moved = await prepare(
      { [SECRET]: scheduled },
      { settingsList: [{ name: "FLAG", value: "on" }] },
    );
    await expect(moved.prepared).resolves.toMatchObject({ run: true });
    expect(input(moved.objects).env).toEqual({ FLAG: "on" });
  });
});

describe("prepareVerifyRun: an automatic run is checked again (NIC-1987)", () => {
  const AUTO: VerifyRunRow = { ...ROW, requestKey: automaticRequestKey(HEAD) };
  const compute: VerifyCompute = { hourlyUsd: async () => 0.6, taskTimes: async () => undefined };
  const job = { verifyRunId: ID, installationId: 7 };
  const QUALIFIES = {
    reader: {
      pull: async () => ({
        state: "open",
        draft: false,
        fromFork: false,
        headSha: HEAD,
        headRef: "feature",
        author: "dev",
        authorAccountType: "User",
      }),
    },
    permission: async () => "write",
    latestActivity: async () => ({
      ref: "refs/heads/feature",
      type: "push",
      after: HEAD,
      actor: { login: "dev", type: "User" },
    }),
  };

  async function prepare(row: VerifyRunRow, github: object, objects = new Map<string, string>()) {
    objects.set(headKeys("acme/web", 12, HEAD).verifyPlan, PLAN);
    const f = fakeDeps(objects);
    let asked = 0;
    const deps = {
      ...f.deps,
      github: async (id: number) => {
        asked += 1;
        return { ...(await f.deps.github(id)), ...github };
      },
    };
    const runs = fakeStore(row);
    const ledger = fakeSpend(true);
    const prepared = await prepareVerifyRun(
      { ...deps, spend: ledger.spend, verifyCompute: compute, verifyRuns: runs.store },
      job,
    );
    return { ...f, runs, ledger, prepared, asked };
  }

  it("prepares one that still qualifies", async () => {
    const p = await prepare(AUTO, QUALIFIES);
    expect(p.prepared).toMatchObject({ run: true });
    expect(p.runs.settled).toEqual([]);
  });

  it.each([
    [
      "it was closed",
      {
        ...QUALIFIES,
        reader: { pull: async () => ({ ...(await QUALIFIES.reader.pull()), state: "closed" }) },
      },
      "closed",
    ],
    [
      "it became a draft",
      {
        ...QUALIFIES,
        reader: { pull: async () => ({ ...(await QUALIFIES.reader.pull()), draft: true }) },
      },
      "draft",
    ],
    [
      "its author is a bot",
      {
        ...QUALIFIES,
        reader: {
          pull: async () => ({ ...(await QUALIFIES.reader.pull()), authorAccountType: "Bot" }),
        },
      },
      "author_not_a_person",
    ],
    [
      "GitHub doesn't say what its author is",
      {
        ...QUALIFIES,
        reader: {
          pull: async () => {
            return { ...(await QUALIFIES.reader.pull()), authorAccountType: undefined };
          },
        },
      },
      "author_not_a_person",
    ],
    [
      "its head moved",
      {
        ...QUALIFIES,
        reader: { pull: async () => ({ ...(await QUALIFIES.reader.pull()), headSha: "a" }) },
      },
      "head_moved",
    ],
    [
      "the base repository isn't named",
      {
        ...QUALIFIES,
        reader: {
          pull: async () => ({ ...(await QUALIFIES.reader.pull()), fromFork: undefined }),
        },
      },
      "not_same_repository",
    ],
    [
      "the author's access is gone",
      { ...QUALIFIES, permission: async () => "read" },
      "author_without_write_access",
    ],
    [
      "access can't be read",
      { ...QUALIFIES, permission: undefined },
      "author_without_write_access",
    ],
    ["activity can't be read", { ...QUALIFIES, latestActivity: undefined }, "pusher_unread"],
    ["nothing of GitHub can be read", {}, "pull_unread"],
  ])("blocks it with no comment, clone or secret read when %s", async (_, github, reason) => {
    const p = await prepare(AUTO, github);
    expect(p.prepared).toEqual({ run: false });
    expect(p.runs.settled).toEqual([
      { status: "blocked", reason: `automatic run not started (${reason})` },
    ]);
    expect(p.comments).toEqual([]);
    expect(p.cloned).toEqual([]);
    expect(p.secretsRead).toEqual([]);
  });

  it("posts no comment either when it qualifies but can't run, and a command's run still does", async () => {
    const none = async (row: VerifyRunRow) => {
      const f = fakeDeps(new Map<string, string>());
      const deps = {
        ...f.deps,
        github: async (id: number) => ({ ...(await f.deps.github(id)), ...QUALIFIES }),
      };
      const runs = fakeStore(row);
      await prepareVerifyRun(
        { ...deps, verifyCompute: compute, verifyRuns: runs.store } as unknown as Parameters<
          typeof prepareVerifyRun
        >[0],
        job,
      );
      return { settled: runs.settled, comments: f.comments };
    };
    const automatic = await none(AUTO);
    const commanded = await none({ ...ROW, requestKey: "900" });
    expect(automatic.settled).toEqual(commanded.settled);
    expect(automatic.settled).toMatchObject([{ status: "blocked" }]);
    expect(automatic.comments).toEqual([]);
    expect(commanded.comments).toHaveLength(1);
  });

  it("leaves no input or reservation of an earlier attempt when a retry is blocked", async () => {
    const { input } = verifyRunKeys(ID);
    const objects = new Map([[input, "{}"]]);
    const p = await prepare({ ...AUTO, status: "running" }, {}, objects);
    expect(p.prepared).toEqual({ run: false });
    expect(objects.has(input)).toBe(false);
    expect(p.ledger.calls).toEqual([["settle", ID, 0]]);
  });

  it.each(["900", "review-5"])(
    "asks GitHub nothing more for a command's run (%s), whatever it would answer",
    async (requestKey) => {
      const never = () => {
        throw new Error("read for a command's run");
      };
      const p = await prepare(
        { ...ROW, requestKey },
        { reader: { pull: never }, permission: never, latestActivity: never },
      );
      expect(p.prepared).toMatchObject({ run: true });
      expect(p.runs.settled).toEqual([]);
      // Once, for the clone's token.
      expect(p.asked).toBe(1);
      expect(p.ledger.calls.map(([call]) => call)).toEqual(["reserve"]);
      expect(p.deleted).toEqual([]);
    },
  );
});

describe("a retried prepare whose secret read fails for a moment (NIC-1411)", () => {
  const compute: VerifyCompute = { hourlyUsd: async () => 0.6, taskTimes: async () => undefined };

  it("throws, naming only the AWS error, and blocks, reserves and comments nothing", async () => {
    for (const name of ["ThrottlingException", "AccessDeniedException", "TimeoutError"]) {
      const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
      const failure = Object.assign(new Error(`can't reach ${SECRET}`), { name });
      const f = fakeDeps(objects, () => Promise.reject(failure));
      const ledger = fakeSpend(true);
      const runs = fakeStore(ROW);
      const prepared = prepareVerifyRun(
        { ...f.deps, spend: ledger.spend, verifyCompute: compute, verifyRuns: runs.store },
        { verifyRunId: ID, installationId: 7 },
      );
      await expect(prepared).rejects.toThrow(
        new Error(`The environment's secret couldn't be read: ${name}`),
      );
      await expect(prepared).rejects.not.toThrow(SECRET);
      expect(runs.settled).toEqual([]);
      expect(ledger.calls).toEqual([]);
      expect(f.comments).toEqual([]);
    }
  });

  it("leaves the first attempt's reservation and input to the workflow's finish, which settles at 0 and deletes it", async () => {
    const objects = new Map([[headKeys("acme/web", 12, HEAD).verifyPlan, PLAN]]);
    const ledger = fakeSpend(true);
    const runs = fakeStore(ROW);
    const job = { verifyRunId: ID, installationId: 7 };
    // Attempt 1 reserves and writes the input; its task token report then fails, so it's retried.
    const first = fakeDeps(objects);
    await prepareVerifyRun(
      { ...first.deps, spend: ledger.spend, verifyCompute: compute, verifyRuns: runs.store },
      job,
    );
    expect(objects.has(verifyRunKeys(ID).input)).toBe(true);
    // Attempt 2's secret read is throttled: the step fails rather than blocking the run.
    const throttled = Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    const second = fakeDeps(objects, () => Promise.reject(throttled));
    await expect(
      prepareVerifyRun(
        { ...second.deps, spend: ledger.spend, verifyCompute: compute, verifyRuns: runs.store },
        job,
      ),
    ).rejects.toThrow("ThrottlingException");
    expect(runs.settled).toEqual([]);
    // Its retries spent, the workflow's FinishFailed runs finish with the error and no task.
    const finishing = fakeDeps(objects);
    await finishVerifyRun(
      {
        ...finishing.deps,
        spend: ledger.spend,
        verifyCompute: compute,
        verifyRuns: runs.store,
        verifyFindings: {} as VerifyFindingStore,
      },
      ID,
      "Lgtmoose.VerifyRunPrepareFailed",
    );
    expect(finishing.deleted).toEqual(RUN_OBJECTS);
    expect(objects.has(verifyRunKeys(ID).input)).toBe(false);
    expect(ledger.calls.map(([call]) => call)).toEqual(["reserve", "settle"]);
    expect(ledger.calls.at(-1)).toEqual(["settle", ID, 0]);
    expect(runs.settled).toEqual([
      expect.objectContaining({ status: "blocked", reason: expect.stringContaining("failed") }),
    ]);
    expect(finishing.comments).toHaveLength(1);
  });
});

describe("finishVerifyRun: settles the run's runner compute at the time ECS reports", () => {
  const TASK = "arn:aws:ecs:eu-west-1:123456789012:task/lgtmoose/abc";
  const finishCompute = async (
    taskArn: string | undefined,
    compute: Partial<VerifyCompute>,
    setupTaskArn?: string,
  ) => {
    const ledger = fakeSpend(true);
    const runs = fakeStore({ ...ROW, status: "running" });
    const f = fakeDeps(new Map());
    const verifyFindings = {} as VerifyFindingStore;
    await finishVerifyRun(
      {
        ...f.deps,
        spend: ledger.spend,
        verifyRuns: runs.store,
        verifyFindings,
        verifyCompute: { ...NO_COMPUTE, hourlyUsd: async () => 0.6, ...compute },
      },
      ID,
      undefined,
      taskArn,
      undefined,
      setupTaskArn,
    );
    return { calls: ledger.calls, settled: runs.settled, logged: f.logged };
  };

  it("from the task's image pull to its stop, then records the run", async () => {
    const asked: string[] = [];
    const { calls, settled } = await finishCompute(TASK, {
      taskTimes: async (arn) => {
        asked.push(arn);
        return {
          pullStartedAt: new Date("2026-12-01T10:00:00Z"),
          startedAt: new Date("2026-12-01T10:02:00Z"),
          stoppedAt: new Date("2026-12-01T10:15:00Z"),
        };
      },
    });
    expect(asked).toEqual([TASK]);
    expect(calls).toEqual([["settle", ID, expect.closeTo(0.15, 6)]]);
    expect(settled).toEqual([{ status: "blocked", reason: "the runner left no result" }]);
  });

  it("at 0 when no task started, and at 0 for a task that stopped before it pulled", async () => {
    expect((await finishCompute(undefined, {})).calls).toEqual([["settle", ID, 0]]);
    const unpulled = await finishCompute(TASK, {
      taskTimes: async () => ({ stoppedAt: new Date("2026-12-01T10:15:00Z") }),
    });
    expect(unpulled.calls).toEqual([["settle", ID, 0]]);
  });

  it("still settles and records the run when the input's delete fails (NIC-1411)", async () => {
    const ledger = fakeSpend(true);
    const runs = fakeStore({ ...ROW, status: "running" });
    const f = fakeDeps(new Map());
    const store = {
      ...f.deps.store,
      delete: async () => {
        throw Object.assign(new Error(`can't delete ${verifyRunKeys(ID).input}`), {
          name: "ServiceUnavailable",
        });
      },
    };
    await finishVerifyRun(
      {
        ...f.deps,
        store,
        spend: ledger.spend,
        verifyRuns: runs.store,
        verifyFindings: {} as VerifyFindingStore,
        verifyCompute: NO_COMPUTE,
      },
      ID,
    );
    expect(ledger.calls).toEqual([["settle", ID, 0]]);
    expect(runs.settled).toEqual([{ status: "blocked", reason: "the runner left no result" }]);
    expect(f.comments).toHaveLength(1);
    expect(f.logged).toContain("verify run input not deleted; the lifecycle rule removes it");
  });

  it("adds the setup task's time, and leaves the reservation while either task has no stop (NIC-1382)", async () => {
    const SETUP_TASK = "arn:aws:ecs:eu-west-1:123456789012:task/lgtmoose/setup";
    const times = (minutes: number) => ({
      pullStartedAt: new Date("2026-12-01T10:00:00Z"),
      stoppedAt: new Date(Date.parse("2026-12-01T10:00:00Z") + minutes * 60_000),
    });
    const asked: string[] = [];
    const both = await finishCompute(
      TASK,
      {
        taskTimes: async (arn) => {
          asked.push(arn);
          return arn === TASK ? times(15) : times(10);
        },
      },
      SETUP_TASK,
    );
    expect(asked).toEqual([TASK, SETUP_TASK]);
    // 25 minutes at 0.60 USD an hour.
    expect(both.calls).toEqual([["settle", ID, expect.closeTo(0.25, 6)]]);
    // A setup task that failed, with no run task.
    const setupOnly = await finishCompute(
      undefined,
      { taskTimes: async () => times(10) },
      SETUP_TASK,
    );
    expect(setupOnly.calls).toEqual([["settle", ID, expect.closeTo(0.1, 6)]]);
    const running = await finishCompute(
      TASK,
      { taskTimes: async (arn) => (arn === TASK ? times(15) : { startedAt: new Date() }) },
      SETUP_TASK,
    );
    expect(running.calls).toEqual([]);
  });

  it("leaves the reservation while ECS reports no stop, doesn't know the task, or can't be asked", async () => {
    const running = await finishCompute(TASK, {
      taskTimes: async () => ({ startedAt: new Date("2026-12-01T10:00:00Z") }),
    });
    const unknown = await finishCompute(TASK, { taskTimes: async () => undefined });
    const failed = await finishCompute(TASK, {
      taskTimes: async () => {
        throw new Error("throttled");
      },
    });
    for (const { calls, settled } of [running, unknown, failed]) {
      expect(calls).toEqual([]);
      // The run is still recorded.
      expect(settled).toEqual([{ status: "blocked", reason: "the runner left no result" }]);
    }
    expect(failed.logged).toContain("verify run task times unread; its reservation stands");
  });
});

describe("finishVerifyRun: settles the run from its result", () => {
  const NONCE = "f".repeat(64);
  const finishWith = async (
    row: VerifyRunRow,
    result: string | undefined,
    error?: string,
    options: { nonce?: string; setupInput?: string } = { nonce: NONCE },
  ) => {
    const objects = new Map<string, string>();
    if (options.setupInput !== undefined) {
      objects.set(verifyRunKeys(ID).setup, options.setupInput);
    }
    if (result !== undefined) objects.set(verifyRunKeys(ID).result, result);
    objects.set(verifyRunKeys(ID).input, "{}");
    const runs = fakeStore({
      ...row,
      ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    });
    const recorded: { failed: string[]; passed: string[] }[] = [];
    const verifyFindings: VerifyFindingStore = {
      openVerifyFindings: async () => ({
        pullRequestId: "pull",
        findings: [
          { id: "f-old", scenarioId: "home", fingerprint: "verify:home", verifyRunId: "earlier" },
        ],
      }),
      raiseVerifyFindings: async (_pull, _run, _head, raised) => {
        recorded.push({ failed: raised.map((finding) => finding.scenarioId), passed: [] });
      },
      closeVerifyFindings: async (ids) => {
        recorded.push({ failed: [], passed: [...ids] });
      },
      releasedBlocking: async () => false,
    };
    const f = fakeDeps(objects);
    await finishVerifyRun(
      { ...f.deps, verifyRuns: runs.store, verifyFindings },
      ID,
      ...(error === undefined ? [] : [error]),
    );
    return {
      settled: runs.settled,
      recorded,
      comments: f.comments,
      logged: f.logged,
      deleted: f.deleted,
    };
  };
  const finish = async (result: string | undefined, error?: string) =>
    (await finishWith({ ...ROW, status: "running" }, result, error)).settled;

  const ran = (id: string, verdict: "pass" | "fail") => ({
    id,
    verdict,
    steps: [],
    evidence: { consoleErrors: [], failedRequests: [] },
  });
  // As the executor uploads it: with the run's nonce.
  const signed = (result: object, nonce: string | undefined = NONCE) =>
    JSON.stringify({ ...result, ...(nonce === undefined ? {} : { nonce }) });
  const completed = (scenarios: unknown[], nonce?: string) =>
    signed(
      {
        version: 1,
        status: "completed",
        summary: { pass: 0, fail: 0, blocked: 0 },
        scenarios,
      },
      ...(nonce === undefined ? [] : [nonce]),
    );

  it("records a completed run's findings, then settles it failed when a scenario failed", async () => {
    const { settled, recorded } = await finishWith(
      { ...ROW, status: "running" },
      completed([ran("home", "pass"), ran("cart", "fail")]),
    );
    expect(recorded).toEqual([
      { failed: ["cart"], passed: [] },
      { failed: [], passed: ["f-old"] },
    ]);
    expect(settled).toEqual([{ status: "failed" }]);
  });

  it("deletes the run's input, which holds the environment's values, and the setup's objects, whatever the result", async () => {
    for (const result of [completed([ran("home", "pass")]), undefined]) {
      const { deleted } = await finishWith({ ...ROW, status: "running" }, result);
      expect(deleted).toEqual(RUN_OBJECTS);
    }
  });

  it("says what setup: auto ran when it failed, and only then (NIC-1384)", async () => {
    // `SETUP_FAILURES.failed` in the CDK app, which a test there checks.
    expect(SETUP_COMMAND_FAILED).toBe("a setup command failed");
    const reasonOf = async (commands: string[] | "auto", error: string, setupInput?: string) => {
      const row: VerifyRunRow = {
        ...ROW,
        status: "running",
        setup: { ...SETUP, setup: { commands } },
      };
      const options = { nonce: NONCE, ...(setupInput === undefined ? {} : { setupInput }) };
      const { settled, deleted } = await finishWith(row, undefined, error, options);
      expect(deleted).toEqual(RUN_OBJECTS);
      return settled[0]?.reason;
    };
    const input = JSON.stringify({ version: 1, commands: ["npm ci"] });
    const plain = "the run failed (a setup command failed) and left no result";
    expect(await reasonOf("auto", SETUP_COMMAND_FAILED, input)).toBe(
      `${plain}: \`setup: auto\` ran \`npm ci\`, and the setup task's log says why it failed; if \`npm\` wasn't found, use a base image that has it`,
    );
    expect(await reasonOf(["npm ci"], SETUP_COMMAND_FAILED, input)).toBe(plain);
    // A repeated finish has deleted the setup input already.
    expect(await reasonOf("auto", SETUP_COMMAND_FAILED)).toBe(plain);
    expect(await reasonOf("auto", "the setup task didn't start", input)).toBe(
      "the run failed (the setup task didn't start) and left no result",
    );
  });

  it("deletes the run's input when the setup input can't be read (NIC-1384)", async () => {
    const f = fakeDeps(new Map([[verifyRunKeys(ID).input, "{}"]]));
    const runs = fakeStore({
      ...ROW,
      status: "running",
      setup: { ...SETUP, setup: { commands: "auto" } },
    });
    // The setup input is read before the deletes; the result, which isn't there, after them.
    f.deps.store.getText = async (key) => {
      if (key === verifyRunKeys(ID).setup) throw new Error("denied");
      return undefined;
    };
    await finishVerifyRun(
      { ...f.deps, verifyRuns: runs.store, verifyFindings: {} as VerifyFindingStore },
      ID,
      SETUP_COMMAND_FAILED,
    );
    expect(f.deleted).toEqual(RUN_OBJECTS);
    expect(runs.settled).toHaveLength(1);
  });

  it("blocks a result with a wrong or missing nonce, and touches no findings", async () => {
    const failing = [ran("home", "pass"), ran("cart", "fail")];
    for (const [result, nonce] of [
      [completed(failing, "0".repeat(64)), NONCE],
      [JSON.stringify({ version: 1, status: "completed", scenarios: failing }), NONCE],
      // A run prepare never gave a nonce takes no result.
      [completed(failing), undefined],
    ] as const) {
      const { settled, recorded, comments } = await finishWith(
        { ...ROW, status: "running" },
        result,
        undefined,
        nonce === undefined ? {} : { nonce },
      );
      expect(settled).toEqual([{ status: "blocked", reason: RESULT_UNVERIFIED }]);
      expect(recorded).toEqual([]);
      expect(comments).toEqual([
        expect.objectContaining({ body: expect.stringContaining("result_unverified") }),
      ]);
    }
  });

  it("posts the run's comment once it's settled, as the PR's installation", async () => {
    const { comments } = await finishWith(
      { ...ROW, status: "running" },
      completed([ran("home", "pass"), ran("cart", "fail")]),
    );
    expect(comments).toEqual([
      {
        installationId: 7,
        target: { owner: "acme", repo: "web", number: 12 },
        body: expect.stringContaining("| 1 | 1 | 0 |"),
      },
    ]);
  });

  it("posts nothing for a PR with no row, and says so", async () => {
    const row: VerifyRunRow = { ...ROW, status: "running" };
    delete row.installationId;
    const { comments, logged } = await finishWith(row, completed([ran("home", "pass")]));
    expect(comments).toEqual([]);
    expect(logged).toContain("verify run comment not posted: the pull request has no row");
  });

  it("settles it passed only when every scenario passed", async () => {
    expect(await finish(completed([ran("home", "pass")]))).toEqual([{ status: "passed" }]);
    expect(
      await finish(completed([ran("home", "pass"), { id: "cart", verdict: "blocked" }])),
    ).toEqual([{ status: "blocked", reason: "1 of 2 scenarios couldn't run" }]);
    expect(await finish(completed([]))).toEqual([
      { status: "blocked", reason: "the runner ran no scenarios" },
    ]);
  });

  it("keeps the workflow's error when a workflow step also failed", async () => {
    expect(await finish(completed([ran("home", "pass")]), "States.Timeout")).toEqual([
      {
        status: "passed",
        reason: "a workflow step failed (States.Timeout)",
      },
    ]);
    expect(await finish(completed([]), "States.TaskFailed")).toEqual([
      {
        status: "blocked",
        reason: "the runner ran no scenarios; a workflow step failed (States.TaskFailed)",
      },
    ]);
  });

  it("records nothing again for a run that's already settled", async () => {
    const { settled, recorded } = await finishWith(
      { ...ROW, status: "failed" },
      completed([ran("cart", "fail")]),
    );
    expect(recorded).toEqual([]);
    expect(settled).toEqual([]);
  });

  it("posts nothing again when a finish finds the run already settled", async () => {
    const { comments } = await finishWith({ ...ROW, status: "blocked" }, undefined);
    expect(comments).toEqual([]);
  });

  it("keeps the runner's own reason for a run it blocked", async () => {
    const blocked = signed({
      version: 1,
      status: "blocked",
      blocked: { reason: "app_not_ready", message: "The app didn't answer." },
      scenarios: [{ id: "1", verdict: "blocked", reason: "app_not_ready" }],
    });
    expect(await finish(blocked)).toEqual([
      { status: "blocked", reason: "the runner blocked the run (app_not_ready)" },
    ]);
  });

  it("keeps a runner reason only as a reason code: the result is untrusted", async () => {
    const blocked = signed({
      version: 1,
      status: "blocked",
      blocked: { reason: "@team see http://x" },
      scenarios: [],
    });
    expect(await finish(blocked)).toEqual([
      {
        status: "blocked",
        reason: "the runner blocked the run (a reason that isn't a reason code)",
      },
    ]);
  });

  it("says when there's no result, with the workflow's error", async () => {
    expect(await finish(undefined, "States.Timeout")).toEqual([
      { status: "blocked", reason: "the run failed (States.Timeout) and left no result" },
    ]);
    expect(await finish("not json")).toEqual([
      { status: "blocked", reason: "the runner's result couldn't be read" },
    ]);
  });

  it("never reads a result that doesn't match the runner's result format as a pass", async () => {
    const unreadable = [
      // Only a status: no version or scenarios.
      { status: "completed" },
      { version: 2, status: "completed", scenarios: [] },
      // A scenario that ran under an ID the scenario format doesn't allow.
      {
        version: 1,
        status: "completed",
        scenarios: [{ id: "Not An ID", verdict: "pass", steps: [], evidence: {} }],
      },
      { version: 1, status: "completed", scenarios: [{ id: "a", verdict: "maybe" }] },
    ];
    for (const result of unreadable) {
      expect(await finish(signed(result))).toEqual([
        { status: "blocked", reason: "the runner's result couldn't be read" },
      ]);
    }
  });
});

describe("finishVerifyRun: asks for the PR's decision again after a blocking run (NIC-1396)", () => {
  const NONCE = "e".repeat(64);
  const failing = JSON.stringify({
    version: 1,
    nonce: NONCE,
    status: "completed",
    scenarios: [
      {
        id: "cart",
        verdict: "fail",
        steps: [],
        evidence: { consoleErrors: [], failedRequests: [] },
      },
    ],
  });
  const findings: VerifyFindingStore = {
    openVerifyFindings: async () => ({ pullRequestId: "pull", findings: [] }),
    raiseVerifyFindings: async () => undefined,
    closeVerifyFindings: async () => undefined,
    releasedBlocking: async () => false,
  };

  /** Finishes a run whose result failed a scenario, on a PR at `pr`'s head. */
  async function finishOn(
    row: VerifyRunRow,
    options: {
      pr?: { headSha: string; state: string };
      reviewed?: boolean;
      queue?: boolean;
      send?: () => Promise<void>;
      /** Whether the run closed a blocking finding, in this attempt or an earlier one. */
      releasedBlocking?: boolean;
      order?: string[];
    } = {},
  ) {
    const objects = new Map([[verifyRunKeys(ID).result, failing]]);
    const runs = fakeStore({ ...row, nonce: NONCE });
    const f = fakeDeps(objects);
    const sent: unknown[] = [];
    const reviewedAt: [string, string][] = [];
    const github = f.deps.github.bind(f.deps);
    const pr = options.pr ?? { headSha: HEAD, state: "open" };
    const deps = {
      ...f.deps,
      github: async (installationId: number) => ({
        ...(await github(installationId)),
        reader: { pull: async () => ({ ...pr, author: "dev" }) },
      }),
      verifyRuns: {
        ...runs.store,
        settle: async (...args: Parameters<typeof runs.store.settle>) => {
          options.order?.push("settle");
          return runs.store.settle(...args);
        },
      },
      verifyFindings: {
        ...findings,
        releasedBlocking: async () => options.releasedBlocking === true,
      },
      runs: {
        headReview: async (pullRequestId: string, headSha: string) => {
          reviewedAt.push([pullRequestId, headSha]);
          return options.reviewed === false ? undefined : { runId: "run-1", complete: true };
        },
      },
      ...(options.queue === false
        ? {}
        : {
            reviewQueue: {
              send: async (job: unknown) => {
                await options.send?.();
                options.order?.push("send");
                sent.push(job);
              },
            },
          }),
    } as unknown as Parameters<typeof finishVerifyRun>[0];
    await finishVerifyRun(deps, ID);
    return { sent, reviewedAt, comments: f.comments, logged: f.logged, settled: runs.settled };
  }
  const BLOCKING: VerifyRunRow = { ...ROW, status: "running", blocking: true };

  it("queues a claims-only decision for the reviewed head", async () => {
    const before = Date.now();
    const { sent, reviewedAt, comments } = await finishOn(BLOCKING);
    expect(comments).toHaveLength(1);
    expect(reviewedAt).toEqual([["pull", HEAD]]);
    expect(sent).toEqual([
      {
        kind: "pr_updated",
        requested: "review",
        claimsOnly: true,
        verifySettled: true,
        deliveryId: `verify-${ID}`,
        installationId: 7,
        repo: "acme/web",
        prNumber: 12,
        headSha: HEAD,
        actor: "dev",
        receivedAt: expect.any(String),
        eventAt: "1970-01-01T00:00:00.000Z",
      },
    ]);
    const job = sent[0] as { receivedAt: string };
    expect(Date.parse(job.receivedAt)).toBeGreaterThanOrEqual(before - 1000);
  });

  it("asks nothing for a run without verify.blocking", async () => {
    const { sent, comments } = await finishOn({ ...BLOCKING, blocking: false });
    expect(comments).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("asks for a run without verify.blocking that closed a blocking finding (NIC-1616)", async () => {
    const { sent } = await finishOn({ ...BLOCKING, blocking: false }, { releasedBlocking: true });
    expect(sent).toMatchObject([{ verifySettled: true, deliveryId: `verify-${ID}` }]);
  });

  it("asks before it settles the run, so a finish that died before asking is retried (NIC-1616)", async () => {
    const order: string[] = [];
    await finishOn(BLOCKING, { order });
    expect(order).toEqual(["send", "settle"]);
  });

  it("asks nothing when the PR moved on from the run's head, or is closed", async () => {
    const moved = await finishOn(BLOCKING, { pr: { headSha: "d".repeat(40), state: "open" } });
    expect(moved.sent).toEqual([]);
    expect(moved.logged).toContain("verify decision not asked: the run's head isn't the PR's");
    const closed = await finishOn(BLOCKING, { pr: { headSha: HEAD, state: "closed" } });
    expect(closed.sent).toEqual([]);
  });

  it("asks nothing for a head that isn't reviewed yet: its review counts the findings", async () => {
    const { sent, logged } = await finishOn(BLOCKING, { reviewed: false });
    expect(sent).toEqual([]);
    expect(logged).toContain("verify decision not asked: the head isn't reviewed yet");
  });

  it("asks nothing for a run with no PR row, or where there's no job queue", async () => {
    const row: VerifyRunRow = { ...BLOCKING };
    delete row.installationId;
    expect((await finishOn(row)).sent).toEqual([]);
    expect((await finishOn(BLOCKING, { queue: false })).sent).toEqual([]);
  });

  it("asks nothing again when a finish finds the run already settled", async () => {
    const { sent } = await finishOn({ ...BLOCKING, status: "failed" });
    expect(sent).toEqual([]);
  });

  it("only logs a send that fails: the run is settled and its comment posted", async () => {
    const { sent, settled, comments, logged } = await finishOn(BLOCKING, {
      send: async () => {
        throw new Error("throttled");
      },
    });
    expect(sent).toEqual([]);
    expect(settled).toEqual([{ status: "failed" }]);
    expect(comments).toHaveLength(1);
    expect(logged).toContain("verify decision not asked");
  });
});

describe("the run task's presigned URLs", () => {
  it("are GETs for the checkout and the input for fetch, a PUT for the result for the executor, all the run's own", async () => {
    const signed: string[] = [];
    const urls = await verifyRunUrls(
      {
        presign: async (method, key, ttl) => {
          signed.push(`${method} ${key} ${ttl}`);
          return `https://bucket/${key}?sig`;
        },
      },
      { action: "verify-run", verifyRunId: ID },
      900,
    );
    expect(signed).toEqual([
      `GET runs/${ID}/checkout.tar.gz 900`,
      `GET runs/${ID}/verify-input.json 900`,
      `PUT runs/${ID}/verify-result.json 900`,
    ]);
    expect(Object.keys(urls)).toEqual(["fetch", "executor"]);
    expect(JSON.parse(urls.fetch)).toEqual({
      checkout: `https://bucket/runs/${ID}/checkout.tar.gz?sig`,
      input: `https://bucket/runs/${ID}/verify-input.json?sig`,
    });
    expect(JSON.parse(urls.executor)).toEqual({
      result: `https://bucket/runs/${ID}/verify-result.json?sig`,
    });
    await expect(
      verifyRunUrls(
        { presign: async () => "" },
        { action: "verify-run", verifyRunId: "../x" } as never,
        900,
      ),
    ).rejects.toThrow();
  });
});

describe("the setup task's presigned URLs (NIC-1382)", () => {
  it("are GETs for the checkout and the setup input for setup-fetch, a PUT for /work for the carrier, never the run's", async () => {
    const signed: string[] = [];
    const presign = async (method: string, key: string, ttl: number) => {
      signed.push(`${method} ${key} ${ttl}`);
      return `https://bucket/${key}?sig`;
    };
    const urls = await verifySetupUrls(
      { presign },
      { action: "verify-setup", verifyRunId: ID },
      900,
    );
    expect(signed).toEqual([
      `GET runs/${ID}/checkout.tar.gz 900`,
      `GET runs/${ID}/verify-setup.json 900`,
      `PUT runs/${ID}/verify-work.tar.gz 900`,
    ]);
    expect(Object.keys(urls)).toEqual(["fetch", "carrier"]);
    expect(JSON.parse(urls.fetch)).toEqual({
      checkout: `https://bucket/runs/${ID}/checkout.tar.gz?sig`,
      setup: `https://bucket/runs/${ID}/verify-setup.json?sig`,
    });
    expect(JSON.parse(urls.carrier)).toEqual({
      work: `https://bucket/runs/${ID}/verify-work.tar.gz?sig`,
    });
    // After it, the run's fetch gets the packed /work in place of the checkout.
    signed.length = 0;
    const run = await verifyRunUrls(
      { presign },
      { action: "verify-run", verifyRunId: ID, setup: true },
      900,
    );
    expect(signed).toEqual([
      `GET runs/${ID}/verify-work.tar.gz 900`,
      `GET runs/${ID}/verify-input.json 900`,
      `PUT runs/${ID}/verify-result.json 900`,
    ]);
    expect(Object.keys(JSON.parse(run.fetch))).toEqual(["work", "input"]);
    await expect(
      verifySetupUrls(
        { presign: async () => "" },
        { action: "verify-setup", verifyRunId: ID, setup: true } as never,
        900,
      ),
    ).rejects.toThrow();
  });
});

describe("the control task's verify-run commands", () => {
  it("reads prepare's job and token, and finish's run and error", () => {
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-prepare",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_JOB: "{}",
        LGTMOOSE_TASK_TOKEN: "t",
      }),
    ).toEqual({ command: "verify-run-prepare", executionArn: "arn:x", job: "{}", taskToken: "t" });
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-finish",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_VERIFY_RUN_ID: ID,
        LGTMOOSE_ERROR: "States.Timeout",
      }),
    ).toEqual({
      command: "verify-run-finish",
      executionArn: "arn:x",
      verifyRunId: ID,
      error: "States.Timeout",
    });
    // Finish after the run task started names it, for its time.
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-finish",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_VERIFY_RUN_ID: ID,
        LGTMOOSE_VERIFY_TASK_ARN: "arn:aws:ecs:eu-west-1:1:task/c/t",
      }),
    ).toEqual({
      command: "verify-run-finish",
      executionArn: "arn:x",
      verifyRunId: ID,
      taskArn: "arn:aws:ecs:eu-west-1:1:task/c/t",
    });
    // And the setup task, once one started (NIC-1382); "" until then.
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-finish",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_VERIFY_RUN_ID: ID,
        LGTMOOSE_VERIFY_SETUP_TASK_ARN: "arn:aws:ecs:eu-west-1:1:task/c/s",
      }),
    ).toMatchObject({ setupTaskArn: "arn:aws:ecs:eu-west-1:1:task/c/s" });
    expect(
      readCommand({
        LGTMOOSE_COMMAND: "verify-run-finish",
        LGTMOOSE_EXECUTION_ARN: "arn:x",
        LGTMOOSE_VERIFY_RUN_ID: ID,
        LGTMOOSE_VERIFY_SETUP_TASK_ARN: "",
      }),
    ).not.toHaveProperty("setupTaskArn");
  });
});
