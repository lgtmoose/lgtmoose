import {
  chainConfigEnv,
  parseDeployConfig,
  runtimeProvidersOf,
  runtimeSettingKeys,
} from "@lgtmoose/config";
import { describe, expect, it, vi } from "vitest";
import {
  RUNTIME_READS,
  batchProviders,
  chainWith,
  composeRuntimeSource,
  readControlFile,
  readRuntimeFile,
  readRuntimeFileJson,
  reconcileRuntime,
  runtimeWithOverrides,
  runtimeWithStandIns,
  sectionsOf,
  ticketsWith,
} from "./runtime-settings.js";

/** Every section some component reads. */
const ALL = [...new Set(Object.values(RUNTIME_READS).flat())];

/** What the Workflow stack sets on the control task, for a deploy file with tickets on. */
const controlEnv = {
  LGTMOOSE_SHADOW: "false",
  LGTMOOSE_MAX_REPLY_JUDGEMENTS: "7",
  LGTMOOSE_MAX_EXPLANATIONS: "2",
  LGTMOOSE_FULL_BEFORE_APPROVAL: "after_large_changes",
  LGTMOOSE_MAX_PENDING_LEARNINGS: "9",
  LGTMOOSE_LEARNINGS_REPEAT_THRESHOLD: "4",
  LGTMOOSE_BUDGETS: JSON.stringify({ monthlyUsd: 100 }),
  LGTMOOSE_TICKETS: "linear",
  LGTMOOSE_TICKETS_SECRET_ID: "arn:tickets",
  LGTMOOSE_TICKETS_MAX: "3",
  LGTMOOSE_TICKETS_TEAMS: "ENG",
  LGTMOOSE_TICKETS_PUBLIC_DETAILS: "false",
};

describe("readRuntimeFile", () => {
  it("reads the deploy file's values from a task's variables", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile(controlEnv, RUNTIME_READS.control), {});
    expect(runtime).toMatchObject({
      shadow: false,
      maxReplyJudgements: 7,
      maxExplanations: 2,
      fullBeforeApproval: "after_large_changes",
      learnings: { maxPendingPerAuthor: 9, repeatThreshold: 4 },
      budgets: { monthlyUsd: 100 },
      tickets: { provider: "linear", maxPerPullRequest: 3, detailsOnPublicRepos: false },
    });
  });

  it("reads the reconciler's and the dispatcher's", () => {
    const runtime = runtimeWithOverrides(
      readRuntimeFile(
        {
          RECONCILE_LOOKBACK_HOURS: "6",
          FEEDBACK_ACCEPTANCE_THRESHOLD: "0.3",
          FEEDBACK_MIN_SAMPLES: "5",
          FEEDBACK_MAX_COMMENTS: "0",
          LGTMOOSE_REVIEW_DEBOUNCE_SECONDS: "0",
          LGTMOOSE_COMMAND_HINT: "false",
        },
        ALL,
      ),
      {},
    );
    expect(runtime).toMatchObject({
      reconcileLookbackHours: 6,
      feedback: { acceptanceThreshold: 0.3, minSamples: 5, maxCommentsPerRun: 0 },
      reviewDebounceSeconds: 0,
      commandHint: false,
    });
  });

  it("leaves the schema's defaults where a variable isn't set, shadow mode on", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile({}, ALL), {});
    expect(runtime).toMatchObject({
      shadow: true,
      maxReplyJudgements: 10,
      maxExplanations: 5,
      fullBeforeApproval: "always",
      commandHint: true,
      reviewDebounceSeconds: 60,
      reconcileLookbackHours: 24,
      learnings: { maxPendingPerAuthor: 5, repeatThreshold: 2 },
    });
    expect(runtime.tickets).toBeUndefined();
    expect(runtimeWithOverrides(readRuntimeFile({ LGTMOOSE_SHADOW: "no" }, ALL), {}).shadow).toBe(
      true,
    );
  });

  it("fails on a value the deploy schema refuses", () => {
    expect(() =>
      runtimeWithOverrides(readRuntimeFile({ RECONCILE_LOOKBACK_HOURS: "1.5" }, ALL), {}),
    ).toThrow(/reconcileLookbackHours/);
    expect(() =>
      runtimeWithOverrides(readRuntimeFile({ FEEDBACK_ACCEPTANCE_THRESHOLD: "2" }, ALL), {}),
    ).toThrow(/acceptanceThreshold/);
  });
});

describe("RUNTIME_READS", () => {
  // Each reader's sections, so dropping one (its overrides then silently not applied) fails here.
  it.each([
    [
      "control",
      [
        "budgets",
        "shadow",
        "maxReplyJudgements",
        "maxExplanations",
        "fullBeforeApproval",
        "learnings",
        "tickets",
        "providers",
        "commandAliases",
        "batchStaggerSeconds",
        "access",
      ],
    ],
    ["conversation", ["shadow", "maxExplanations", "commandHint", "commandAliases", "learnings"]],
    ["dispatch", ["reviewDebounceSeconds"]],
    [
      "reconcile",
      [
        "budgets",
        "providers",
        "shadow",
        "fullBeforeApproval",
        "reconcileIntervalMinutes",
        "reconcileLookbackHours",
        "feedback",
        "learnings",
      ],
    ],
    ["learningsSync", ["shadow", "commandAliases"]],
    ["broker", ["providers"]],
  ] as const)("has the %s reader read exactly its sections", (reader, sections) => {
    expect([...RUNTIME_READS[reader]].sort()).toEqual([...sections].sort());
  });

  it("has no reader the table above leaves out", () => {
    expect(Object.keys(RUNTIME_READS).sort()).toEqual(
      ["broker", "control", "conversation", "dispatch", "learningsSync", "reconcile"].sort(),
    );
  });

  it("checks the lookback against the deployed interval in the reconciler", () => {
    const env = { RECONCILE_INTERVAL_MINUTES: "180", RECONCILE_LOOKBACK_HOURS: "24" };
    const file = readRuntimeFile(env, RUNTIME_READS.reconcile);
    expect(runtimeWithOverrides(file, {}).reconcileIntervalMinutes).toBe(180);
    expect(() => runtimeWithOverrides(file, { reconcileLookbackHours: 2 })).toThrow(
      /reconcileIntervalMinutes/,
    );
  });

  it("lets an override fail only the components that read its section", () => {
    const overrides = { "budgets.monthlyUsd": -1 };
    expect(() =>
      runtimeWithOverrides(readRuntimeFile({}, RUNTIME_READS.reconcile), overrides),
    ).toThrow(/monthlyUsd/);
    for (const reads of [RUNTIME_READS.dispatch, RUNTIME_READS.conversation]) {
      expect(() => runtimeWithOverrides(readRuntimeFile({}, reads), overrides)).not.toThrow();
    }
  });
});

describe("runtimeWithOverrides", () => {
  it("puts the overrides over the file's values", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile(controlEnv, RUNTIME_READS.control), {
      shadow: true,
      maxExplanations: 0,
      "learnings.repeatThreshold": 3,
      "tickets.maxPerPullRequest": 5,
      "tickets.detailsOnPublicRepos": true,
    });
    expect(runtime).toMatchObject({
      shadow: true,
      maxExplanations: 0,
      maxReplyJudgements: 7,
      learnings: { maxPendingPerAuthor: 9, repeatThreshold: 3 },
      tickets: { maxPerPullRequest: 5, detailsOnPublicRepos: true },
    });
  });

  it("applies only the overrides in the sections the task was given", () => {
    // Tickets are off for this task: their overrides can't fail it.
    const runtime = runtimeWithOverrides(
      { shadow: true },
      { shadow: false, "tickets.maxPerPullRequest": 5, maxExplanations: -1 },
    );
    expect(runtime.shadow).toBe(false);
    expect(runtime.tickets).toBeUndefined();
    expect(runtime.maxExplanations).toBe(5);
  });

  it("fails on an invalid override, naming it", () => {
    expect(() => runtimeWithOverrides(readRuntimeFile({}, ALL), { maxExplanations: 21 })).toThrow(
      /The runtime settings are invalid.*maxExplanations/s,
    );
    expect(() => runtimeWithOverrides(readRuntimeFile({}, ALL), { shadow: "false" })).toThrow(
      /shadow/,
    );
  });
});

describe("ticketsWith", () => {
  it("takes the limit and the public-details switch from the runtime settings", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile(controlEnv, RUNTIME_READS.control), {
      "tickets.maxPerPullRequest": 5,
      "tickets.detailsOnPublicRepos": true,
    });
    expect(
      ticketsWith(
        {
          provider: "linear",
          secretArn: "arn:tickets",
          maxPerPullRequest: 3,
          teamKeys: ["ENG"],
          detailsOnPublicRepos: false,
        },
        runtime,
      ),
    ).toEqual({
      provider: "linear",
      secretArn: "arn:tickets",
      maxPerPullRequest: 5,
      teamKeys: ["ENG"],
      detailsOnPublicRepos: true,
    });
  });

  it("keeps ticket coverage off", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile({}, ALL), {});
    expect(ticketsWith(undefined, runtime)).toEqual({ provider: "none" });
    expect(ticketsWith({ provider: "none" }, runtime)).toEqual({ provider: "none" });
  });
});

describe("readRuntimeFileJson", () => {
  it("reads the dashboard's copy of the file's values", () => {
    expect(readRuntimeFileJson({ LGTMOOSE_RUNTIME_FILE: '{"shadow":false}' })).toEqual({
      shadow: false,
    });
    expect(readRuntimeFileJson({})).toEqual({});
  });

  it("fails on anything but a JSON object", () => {
    expect(() => readRuntimeFileJson({ LGTMOOSE_RUNTIME_FILE: "{" })).toThrow("valid JSON");
    expect(() => readRuntimeFileJson({ LGTMOOSE_RUNTIME_FILE: "[]" })).toThrow("JSON object");
  });
});

describe("provider tuning (NIC-1469)", () => {
  /** What the Workflow stack sets as `LGTMOOSE_RUNTIME_PROVIDERS` (`runtimeProvidersOf`). */
  const env = {
    LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify({
      claude: { harness: "claude-code", auth: "api-key", models: { deep: "claude-opus-5-5" } },
      codex: { harness: "codex", auth: "chatgpt-login", effort: { fast: "low" } },
    }),
  };

  it("reads the file's providers in the control task, with the overrides on top", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile(env, RUNTIME_READS.control), {
      "providers.claude.models.standard": "claude-sonnet-5",
      "providers.claude.effort.deep": "max",
      "providers.claude.thinkingTokens.fast": 4096,
    });
    expect(runtime.providers.claude).toEqual({
      harness: "claude-code",
      auth: "api-key",
      credentials: "shared",
      models: { deep: "claude-opus-5-5", standard: "claude-sonnet-5" },
      effort: { deep: "max" },
      thinkingTokens: { fast: 4096 },
    });
    // No other component reads them, so their overrides can't fail it.
    expect(() =>
      runtimeWithOverrides(readRuntimeFile(env, RUNTIME_READS.dispatch), {
        "providers.claude.effort.deep": "extreme",
      }),
    ).not.toThrow();
    expect(readRuntimeFile({}, RUNTIME_READS.control).providers).toEqual({});
  });

  it("gives each provider's model per tier, as the task definitions do, and what it sets", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile(env, RUNTIME_READS.control), {
      "providers.claude.effort.standard": "medium",
    });
    expect(batchProviders(runtime.providers)).toEqual({
      claude: {
        models: { fast: "haiku", standard: "sonnet", deep: "claude-opus-5-5" },
        effort: { standard: "medium" },
      },
      // The CLI's own model: empty, as `default` on a task definition.
      codex: { models: { fast: "", standard: "", deep: "" }, effort: { fast: "low" } },
    });
  });

  it("keeps the standard model for deep where a provider sets none, as the verifier chains do", () => {
    const file = {
      providers: {
        codex: { harness: "codex", auth: "api-key", models: { standard: "gpt-5-codex" } },
      },
    };
    const runtime = runtimeWithOverrides(file, {});
    expect(batchProviders(runtime.providers).codex?.models).toEqual({
      fast: "",
      standard: "gpt-5-codex",
      deep: "gpt-5-codex",
    });
    // Its own deep model, set at runtime, comes first.
    const deep = runtimeWithOverrides(file, { "providers.codex.models.deep": "gpt-5" });
    expect(batchProviders(deep.providers).codex?.models.deep).toBe("gpt-5");
  });

  it("fails on a providers variable that isn't a JSON object", () => {
    expect(() =>
      readRuntimeFile({ LGTMOOSE_RUNTIME_PROVIDERS: "[]" }, RUNTIME_READS.control),
    ).toThrow("LGTMOOSE_RUNTIME_PROVIDERS isn't a JSON object");
  });
});

describe("access, command aliases and the batch stagger (NIC-1470)", () => {
  /** A deploy file with a shared and a personal provider, as the Workflow stack sets it. */
  const config = parseDeployConfig({
    allowedOrgs: ["lgtmoose"],
    providers: [
      { id: "claude", harness: "claude-code", auth: "api-key" },
      { id: "mine", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
    ],
    access: { whenMissing: "block" },
    commandAliases: ["lgtmoose"],
    batchStaggerSeconds: 20,
  });
  const env = {
    LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(config),
    LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify(runtimeProvidersOf(config)),
    LGTMOOSE_COMMAND_ALIASES: "lgtmoose",
    LGTMOOSE_BATCH_STAGGER_SECONDS: "20",
  };

  it("reads the file's values in the control task, with the overrides on top", () => {
    const file = readRuntimeFile(env, RUNTIME_READS.control);
    expect(runtimeWithOverrides(file, {})).toMatchObject({
      commandAliases: ["lgtmoose"],
      batchStaggerSeconds: 20,
      access: { whenMissing: "block", whenLimited: "next-personal", bots: "skip" },
    });
    const runtime = runtimeWithOverrides(file, {
      "access.whenMissing": "notify",
      "access.bots": "shared",
      commandAliases: ["lgtmoose", "reviewer"],
      batchStaggerSeconds: 0,
    });
    expect(runtime).toMatchObject({
      commandAliases: ["lgtmoose", "reviewer"],
      batchStaggerSeconds: 0,
      access: { whenMissing: "notify", whenLimited: "next-personal", bots: "shared" },
    });
  });

  it("has the conversation Lambda and the learnings sync read the aliases' override", () => {
    for (const reads of [RUNTIME_READS.conversation, RUNTIME_READS.learningsSync]) {
      const file = readRuntimeFile(env, reads);
      expect(runtimeWithOverrides(file, {}).commandAliases).toEqual(["lgtmoose"]);
      expect(runtimeWithOverrides(file, { commandAliases: [] }).commandAliases).toEqual([]);
    }
  });

  it("fails the control task on an access override the deploy schema refuses", () => {
    const file = readRuntimeFile(env, RUNTIME_READS.control);
    expect(() => runtimeWithOverrides(file, { "access.whenMissing": "allow" })).toThrow(
      /whenMissing/,
    );
    expect(() => runtimeWithOverrides(file, { batchStaggerSeconds: 121 })).toThrow(
      /batchStaggerSeconds/,
    );
    expect(() => runtimeWithOverrides(file, { commandAliases: ["@lgtmoose"] })).toThrow(
      /commandAliases/,
    );
  });

  it("refuses an access value that needs the shared providers when every provider is personal", () => {
    const personal = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        { id: "mine", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      access: { whenMissing: "block" },
    });
    const file = readRuntimeFile(
      {
        LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(personal),
        LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify(runtimeProvidersOf(personal)),
      },
      RUNTIME_READS.control,
    );
    expect(() => runtimeWithOverrides(file, { "access.whenLimited": "shared" })).toThrow(
      /no provider with credentials: "shared"/,
    );
    expect(runtimeWithOverrides(file, { "access.whenLimited": "wait" }).access?.whenLimited).toBe(
      "wait",
    );
  });

  it("puts the runtime settings' access in the chain config the access gate reads", () => {
    const runtime = runtimeWithOverrides(readRuntimeFile(env, RUNTIME_READS.control), {
      "access.whenMissing": "notify",
    });
    const chain = chainWith(config, runtime);
    expect(chain.access).toEqual({
      whenMissing: "notify",
      whenLimited: "next-personal",
      bots: "skip",
    });
    expect(chain.providers).toBe(config.providers);
    // A task with no access section keeps the chain's own.
    expect(chainWith(config, runtimeWithOverrides({}, {}))).toBe(config);
  });

  it("applies an access override in the compose runner when the deploy file has no access block", () => {
    const noBlock = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        { id: "claude", harness: "claude-code", auth: "api-key" },
        { id: "mine", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
    });
    expect(noBlock.access).toBeUndefined();
    // As the compose runner reads its control sections for each execution (local/main.ts).
    const values = runtimeWithOverrides(
      sectionsOf(composeRuntimeSource(noBlock), RUNTIME_READS.control),
      { "access.whenMissing": "notify" },
    );
    expect(chainWith(noBlock, values).access).toEqual({
      whenMissing: "notify",
      whenLimited: "next-personal",
      bots: "skip",
    });
    // With no override, the deploy file's (none) stands.
    const plain = runtimeWithOverrides(
      sectionsOf(composeRuntimeSource(noBlock), RUNTIME_READS.control),
      {},
    );
    expect(chainWith(noBlock, plain).access).toBeUndefined();
  });

  it("leaves access out where the stack sets no personal providers", () => {
    const file = readRuntimeFile({}, RUNTIME_READS.control);
    expect(runtimeWithOverrides(file, {}).access).toBeUndefined();
    expect(runtimeWithOverrides(file, {}).batchStaggerSeconds).toBe(30);
  });

  it("refuses consumer/personal auth in env, runtime file, or DB overrides in Cloud mode (NIC-1551)", () => {
    const allowedRuntimeProviders = JSON.stringify({
      claude: { harness: "claude-code", auth: "api-key", credentials: "shared" },
    });
    for (const cloudSignal of [
      { MULTI_TENANT: "true" },
      { CLOUD_INSTALLATIONS: "true" },
      { LGTMOOSE_PROFILE: "cloud" },
    ] as const) {
      expect(() =>
        readRuntimeFile(
          {
            ...cloudSignal,
            LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify({
              bad: { harness: "claude-code", auth: "oauth-token", credentials: "shared" },
            }),
          },
          RUNTIME_READS.control,
        ),
      ).toThrow(/Cloud mode/);
      expect(() =>
        readRuntimeFile(
          {
            ...cloudSignal,
            LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify({
              bad: { harness: "grok-build", auth: "api-key", credentials: "shared" },
            }),
          },
          RUNTIME_READS.control,
        ),
      ).toThrow(/Cloud mode/);
      expect(() =>
        readRuntimeFile(
          {
            ...cloudSignal,
            LGTMOOSE_RUNTIME_PROVIDERS: allowedRuntimeProviders,
            LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(config),
          },
          RUNTIME_READS.control,
        ),
      ).toThrow(/Cloud mode/);
      expect(() =>
        readRuntimeFileJson({
          ...cloudSignal,
          LGTMOOSE_RUNTIME_FILE: JSON.stringify({
            providers: {
              codex: { harness: "codex", auth: "chatgpt-login", credentials: "shared" },
            },
          }),
        }),
      ).toThrow(/Cloud mode/);
    }

    const cloudFile = readRuntimeFile(
      { MULTI_TENANT: "true", LGTMOOSE_RUNTIME_PROVIDERS: allowedRuntimeProviders },
      RUNTIME_READS.control,
    );
    expect(cloudFile.shadow).toBe(false);
    expect(runtimeWithOverrides(cloudFile, {}, { cloud: true }).shadow).toBe(false);
    expect(
      runtimeWithOverrides(
        readRuntimeFile(
          {
            MULTI_TENANT: "true",
            LGTMOOSE_SHADOW: "true",
            LGTMOOSE_RUNTIME_PROVIDERS: allowedRuntimeProviders,
          },
          RUNTIME_READS.control,
        ),
        {},
        { cloud: true },
      ).shadow,
    ).toBe(true);
    expect(readRuntimeFileJson({ MULTI_TENANT: "true" }).shadow).toBe(false);
    expect(readRuntimeFileJson({}).shadow).toBeUndefined();
    expect(() =>
      runtimeWithOverrides(cloudFile, { "access.whenMissing": "notify" }, { cloud: true }),
    ).toThrow(/Cloud mode/);
    expect(() =>
      runtimeWithOverrides(cloudFile, { "providers.claude.auth": "oauth-token" }, { cloud: true }),
    ).toThrow(/Cloud mode/);
    expect(() =>
      batchProviders(
        {
          bad: { harness: "codex", auth: "access-token", credentials: "shared" },
        },
        { cloud: true },
      ),
    ).toThrow(/Cloud mode/);
  });
});

describe("reconcileRuntime", () => {
  const providers = [
    { id: "claude", harness: "claude-code", auth: "api-key" },
    { id: "codex-mine", harness: "codex", auth: "chatgpt-login", credentials: "personal" },
  ];
  const tickets = { provider: "linear" };
  const deployments = {
    "shared providers": { providers: [providers[0]] },
    "shared and personal providers, with tickets": { providers, tickets },
    "personal providers only": { providers: [providers[1]], access: { bots: "skip" } },
    "the deprecated personal Claude token": {
      providers: [providers[0]],
      personalCredentials: { claude: true },
    },
    "a Bedrock provider": {
      providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
    },
  };
  const values = [0, 0.5, 1, 5, 21, 121, 5000, -1, true, "x", "notify", "block", "shared", "wait"];
  const VALUES = [...values, "skip", "high", [], ["moose"], ["@a b"], {}, null];

  /** What the stack sets on the control task, and on the reconciler Lambda. */
  function environments(config: ReturnType<typeof parseDeployConfig>) {
    const all = runtimeProvidersOf(config);
    const shared = Object.entries(all).filter(([, { credentials }]) => credentials !== "personal");
    const both = {
      LGTMOOSE_SHADOW: "false",
      LGTMOOSE_BUDGETS: "{}",
      LGTMOOSE_TICKETS: config.tickets?.provider ?? "none",
      ...(shared.length === Object.keys(all).length
        ? {}
        : { LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(config) }),
    };
    return {
      control: {
        ...both,
        LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify(all),
        LGTMOOSE_MAX_REPLY_JUDGEMENTS: "7",
        LGTMOOSE_MAX_EXPLANATIONS: "2",
        LGTMOOSE_COMMAND_ALIASES: "moose",
        LGTMOOSE_BATCH_STAGGER_SECONDS: "20",
        LGTMOOSE_TICKETS_MAX: "4",
        LGTMOOSE_TICKETS_PUBLIC_DETAILS: "true",
      },
      reconciler: {
        ...both,
        LGTMOOSE_RUNTIME_PROVIDERS: JSON.stringify(Object.fromEntries(shared)),
      },
    };
  }

  it.each(Object.entries(deployments))(
    "names a section exactly when the control task fails on it: %s",
    (_name, deployment) => {
      const config = parseDeployConfig({ allowedOrgs: ["acme"], ...deployment });
      const { control, reconciler } = environments(config);
      const controlFile = readRuntimeFile(control, RUNTIME_READS.control);
      const file = readRuntimeFile(reconciler, RUNTIME_READS.reconcile);
      const checked = readControlFile(reconciler);
      const keys = [
        ...runtimeSettingKeys({ providers: runtimeProvidersOf(config) }),
        "providers.gone.models.fast",
        "providers.claude.models.fast",
        "gone",
      ].filter((key) => key !== "reconcileLookbackHours" && !key.startsWith("feedback."));
      let failed = 0;
      for (const key of keys) {
        for (const value of VALUES) {
          let fails = false;
          try {
            runtimeWithOverrides(controlFile, { [key]: value });
          } catch {
            fails = true;
            failed += 1;
          }
          expect([key, value, reconcileRuntime(file, checked, { [key]: value }).sections]).toEqual([
            key,
            value,
            fails ? [key.split(".")[0]] : [],
          ]);
        }
      }
      expect(failed).toBeGreaterThan(0);
    },
  );
});

describe("runtimeWithStandIns (NIC-2491)", () => {
  const SECRET = "not-a-valid-value";
  const file = (sections: readonly string[]) =>
    readRuntimeFile(
      {
        LGTMOOSE_SHADOW: "false",
        LGTMOOSE_REVIEW_DEBOUNCE_SECONDS: "5",
        LGTMOOSE_MAX_EXPLANATIONS: "2",
      },
      sections,
    );
  function run(sections: readonly string[], overrides: Record<string, unknown>) {
    const log = vi.fn();
    const result = () => runtimeWithStandIns(file(sections), overrides, "t1", log);
    return { log, result };
  }

  it("is runtimeWithOverrides for valid overrides, and logs nothing", () => {
    const overrides = {
      commandHint: true,
      reviewDebounceSeconds: 900,
      maxExplanations: 4,
      // Not read by either, so it can't matter.
      "budgets.monthlyUsd": SECRET,
    };
    for (const sections of [RUNTIME_READS.dispatch, RUNTIME_READS.conversation]) {
      const { log, result } = run(sections, overrides);
      expect(result()).toEqual(runtimeWithOverrides(file(sections), overrides));
      expect(log).not.toHaveBeenCalled();
    }
  });

  it("waits the default, not the file's value, for an invalid reviewDebounceSeconds", () => {
    const { log, result } = run(RUNTIME_READS.dispatch, { reviewDebounceSeconds: SECRET });
    expect(result().reviewDebounceSeconds).toBe(60);
    expect(log.mock.calls).toEqual([
      [expect.any(String), { tenantId: "t1", sections: ["reviewDebounceSeconds"] }],
    ]);
  });

  it("gives no hint for an invalid commandHint, and keeps the other overrides", () => {
    const { log, result } = run(RUNTIME_READS.conversation, {
      commandHint: SECRET,
      maxExplanations: 4,
      shadow: true,
    });
    expect(result()).toMatchObject({ commandHint: false, maxExplanations: 4, shadow: true });
    expect(log.mock.calls).toEqual([
      [expect.any(String), { tenantId: "t1", sections: ["commandHint"] }],
    ]);
  });

  it.each(["shadow", "maxExplanations", "commandAliases", "learnings.repeatThreshold"])(
    "still fails on an invalid %s, alone or beside an invalid commandHint",
    (key) => {
      for (const beside of [{}, { commandHint: SECRET }]) {
        const overrides = { ...beside, [key]: SECRET };
        const { log, result } = run(RUNTIME_READS.conversation, overrides);
        expect(result).toThrow("The runtime settings are invalid");
        expect(result).toThrow(key.split(".")[0]);
        expect(log).not.toHaveBeenCalled();
      }
    },
  );
});
