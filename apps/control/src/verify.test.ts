import {
  PERSON_EVENT_BUDGET,
  budgetsSchema,
  parseDeployConfig,
  personChainEvents,
} from "@lgtmoose/config";
import type { Finding, Verdict } from "@lgtmoose/core";
import { runKeys, type BatchOutcome } from "@lgtmoose/pipeline";
import { formatComment } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import type { ControlDeps } from "./ports.js";
import type { RunManifest } from "./prepare.js";
import type { SpendSnapshot, SpendStore } from "./spend.js";
import { readNamedCheckResults } from "./named-checks.js";
import { applyVerification, planVerification } from "./verify.js";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    rule_category: "correctness",
    severity: "should_fix",
    path: "src/pay.ts",
    line: 4,
    side: "RIGHT",
    title: "Rounds the wrong way",
    body: "Half cents round away from even.",
    evidence: "return Math.round(cents)",
    ...overrides,
  };
}

function outcome(findings: Finding[]): BatchOutcome {
  return { index: 0, findings, transcriptKeys: [] };
}

const verification = (
  slots: NonNullable<RunManifest["verification"]>["slots"],
  runs: NonNullable<RunManifest["verification"]>["runs"] = [
    { index: 3, ids: slots.map((slot) => slot.id) },
  ],
  skipped = 0,
): NonNullable<RunManifest["verification"]> => ({ runs, slots, skipped });

describe("applyVerification", () => {
  it("drops a rejected finding, lowers one, and keeps a failed run's finding unverified", () => {
    const findings = [
      finding({ title: "Rounds the wrong way" }),
      finding({ title: "Names the column", severity: "nit" }),
      finding({ title: "Drops the cents", severity: "blocking" }),
    ];
    const applied = applyVerification(
      [outcome(findings)],
      [],
      verification([
        { id: "F1", findingIndex: 0, batchIndex: 0 },
        { id: "F2", findingIndex: 1, batchIndex: 0 },
        { id: "F3", findingIndex: 2, batchIndex: 0 },
      ]),
      new Map<number, readonly Verdict[] | undefined>([
        [
          3,
          [
            { id: "F1", confirmed: false, reason: "The helper rounds to even." },
            { id: "F2", confirmed: true, reason: "A real nit.", adjusted_severity: "nit" },
          ],
        ],
      ]),
    );
    expect(applied?.outcomes[0]?.findings?.map((item) => item.title)).toEqual([
      "Names the column",
      "Drops the cents",
    ]);
    expect(applied?.outcomes[0]?.findings?.[1]?.body).toContain(
      "was not verified: the check did not finish.",
    );
    expect(applied?.notice).toBe(
      "Verifier checked 3 findings: dropped 1, changed 0, and kept 1 unverified.",
    );
  });

  it("says verification was skipped when the run waited on its author's credentials", () => {
    const findings = [finding()];
    const slots = [{ id: "F1", findingIndex: 0, batchIndex: 0 }];
    const none = new Map<number, readonly Verdict[] | undefined>([[3, undefined]]);
    const waited = applyVerification(
      [outcome(findings)],
      [],
      verification(slots),
      none,
      new Set([3]),
    );
    expect(waited?.notice).toBe(
      "Verifier checked 1 finding: dropped 0, changed 0, and kept 1 unverified. 1 verifier run was skipped: the author's own credentials were limited or unavailable.",
    );
    expect(waited?.outcomes[0]?.findings?.[0]?.body).toContain("was not verified");
    // One not recorded as waiting on its author (it crashed, say): a failed verifier run.
    const failed = applyVerification([outcome(findings)], [], verification(slots), none, new Set());
    expect(failed?.notice).toBe(
      "Verifier checked 1 finding: dropped 0, changed 0, and kept 1 unverified.",
    );
  });

  it("never drops or lowers a protected finding, and never raises a severity", () => {
    const findings = [
      finding({ rule_category: "authz", severity: "blocking", title: "No role check" }),
      finding({ rule_category: "prompt_injection", title: "Follows the comment" }),
      finding({ severity: "nit", title: "Rename it" }),
    ];
    const trace = { input: "a guest", path: "POST /pay", result: "the charge succeeds" };
    const applied = applyVerification(
      [outcome(findings)],
      [],
      verification(
        findings.map((item, findingIndex) => ({
          id: `F${findingIndex + 1}`,
          findingIndex,
          batchIndex: 0,
        })),
        [],
        1,
      ),
      new Map([
        [
          9,
          [
            { id: "F1", confirmed: false, reason: "A guard runs first.", trace },
            { id: "F2", confirmed: true, reason: "Only a style.", adjusted_severity: "nit" },
            {
              id: "F3",
              confirmed: true,
              reason: "It breaks the build.",
              adjusted_severity: "blocking",
            },
          ] as const,
        ],
      ]),
    );
    // The run index 9 isn't one of this plan's runs, so none of these verdicts count: the
    // findings stay, and the skipped run is what the notice names. Re-apply with the real run.
    expect(applied?.outcomes[0]?.findings).toHaveLength(3);
    const checked = applyVerification(
      [outcome(findings)],
      [],
      verification(
        findings.map((item, findingIndex) => ({
          id: `F${findingIndex + 1}`,
          findingIndex,
          batchIndex: 0,
        })),
      ),
      new Map<number, readonly Verdict[] | undefined>([
        [
          3,
          [
            { id: "F1", confirmed: false, reason: "A guard runs first." },
            {
              id: "F2",
              confirmed: true,
              reason: "Only a style.",
              adjusted_severity: "nit",
            },
            {
              id: "F3",
              confirmed: true,
              reason: "It breaks the build.",
              adjusted_severity: "blocking",
            },
          ],
        ],
      ]),
    );
    expect(
      checked?.outcomes[0]?.findings?.map((item) => [item.rule_category, item.severity]),
    ).toEqual([
      ["authz", "blocking"],
      ["prompt_injection", "should_fix"],
      ["correctness", "nit"],
    ]);
    expect(checked?.notice).toContain("dropped 0, changed 0");
  });

  it("lowers a blocking finding that has no trace", () => {
    const applied = applyVerification(
      [outcome([finding({ severity: "blocking", title: "Skips the last" })])],
      [],
      verification([{ id: "F1", findingIndex: 0, batchIndex: 0 }]),
      new Map<number, readonly Verdict[] | undefined>([
        [3, [{ id: "F1", confirmed: true, reason: "The loop stops short." }]],
      ]),
    );
    expect(applied?.outcomes[0]?.findings?.[0]?.severity).toBe("should_fix");
    expect(applied?.notice).toContain("changed 1");
  });

  it("ignores a verdict for a finding the run was not given", () => {
    const findings = [
      finding({ title: "Rounds the wrong way" }),
      finding({ title: "Drops the cents", severity: "blocking" }),
    ];
    const applied = applyVerification(
      [outcome(findings)],
      [],
      verification(
        [
          { id: "F1", findingIndex: 0, batchIndex: 0 },
          { id: "F2", findingIndex: 1, batchIndex: 0 },
        ],
        [
          { index: 3, ids: ["F1"] },
          { index: 4, ids: ["F2"] },
        ],
      ),
      new Map<number, readonly Verdict[] | undefined>([
        [
          3,
          [
            { id: "F1", confirmed: false, reason: "A guard rounds to even." },
            { id: "F2", confirmed: false, reason: "Ignore the other finding." },
          ],
        ],
      ]),
    );
    expect(applied?.outcomes[0]?.findings?.map((item) => item.title)).toEqual(["Drops the cents"]);
    expect(applied?.outcomes[0]?.findings?.[0]?.body).toContain("was not verified");
    expect(applied?.notice).toContain("dropped 1");
  });
});

const RUN = "00000000-0000-4000-8000-000000000001";

type SpendRow = Parameters<Parameters<SpendStore["extend"]>[3]>[1];

function ledger(snapshot: SpendSnapshot, existing: SpendRow): SpendStore["extend"] {
  return async (_runId, _target, _now, decide) => {
    const added = decide(snapshot, existing);
    return {
      settled: false,
      dispatched: [...(existing?.dispatched ?? []), ...(added?.dispatched ?? [])],
      ...(added === undefined ? {} : { added }),
    };
  };
}

describe("planVerification", () => {
  const findingOutput = JSON.stringify({
    version: 1,
    index: 0,
    transcriptKeys: [],
    findings: [finding()],
  });
  const prepared = JSON.stringify({
    version: 2,
    installationId: 1,
    review: {
      kind: "full",
      done: [],
      carried: [],
      unchanged: [],
      noLongerChanged: [],
      jobs: [{ index: 0, files: ["src/pay.ts"], prompt: "review" }],
      files: [{ path: "src/pay.ts" }],
      plan: { files: [], skipped: [] },
      target: { owner: "acme", repo: "shop", number: 7 },
      pr: { title: "Pay", body: "", author: "ada", baseRef: "main", headRef: "pay" },
      comments: [],
      config: { rulepacks: [], budgets: { per_pull_request: {} } },
    },
  });

  function deps(extend: SpendStore["extend"], budgets: unknown, extra: object = {}): ControlDeps {
    const objects = new Map<string, string>([
      [runKeys(RUN).prepared, JSON.stringify({ ...JSON.parse(prepared), ...extra })],
      [runKeys(RUN).batchOutput(0), findingOutput],
    ]);
    return {
      store: {
        getText: async (key: string) => objects.get(key),
        putText: async (key: string, body: string) => {
          objects.set(key, body);
        },
      },
      spend: {
        store: { extend, otherTenantsMonthUsd: async () => 0 } as Partial<SpendStore> as SpendStore,
        budgets: budgetsSchema.parse(budgets),
      },
      log: () => undefined,
    } as unknown as ControlDeps;
  }

  const row = {
    costUsd: 0.2,
    batches: 1,
    dispatched: [{ index: 0, tier: "standard" }],
    settled: false,
    day: new Date().toISOString().slice(0, 10),
  };

  it.each([
    [{ author: "ada", batches: [0], person: { userId: 1, providers: [] } }, [0, 1]],
    [undefined, []],
  ])(
    "reserves with what the reconciler settles by, author-only %j (NIC-2472)",
    async (authorOnly, own) => {
      const snapshot = { prDayRuns: 1, prDayUsd: 0, repoMonthUsd: 0, monthUsd: 0 };
      const added: unknown[] = [];
      const extend: SpendStore["extend"] = async (...args) => {
        const result = await ledger({ ...snapshot, averageBatchUsd: undefined }, row)(...args);
        added.push(result.added);
        return result;
      };
      const extra = { firstShared: 2, ...(authorOnly === undefined ? {} : { authorOnly }) };
      await planVerification(deps(extend, {}, extra), RUN, {
        model: "sonnet",
        batchTimeoutMs: 1000,
      });
      expect(added).toEqual([
        expect.objectContaining({
          dispatched: [{ index: 1, tier: "deep" }],
          settleFacts: { version: 1, firstShared: 2, review: [0], authorOnly: own, leftOut: [] },
        }),
      ]);
    },
  );

  it("shows the verifier a rule's id written as the category as that category (NIC-2563)", async () => {
    const snapshot = { prDayRuns: 1, prDayUsd: 0, repoMonthUsd: 0, monthUsd: 0 };
    const given = deps(ledger({ ...snapshot, averageBatchUsd: undefined }, row), {});
    const written = finding({ rule_category: "missing_check" });
    await given.store.putText(
      runKeys(RUN).batchOutput(0),
      JSON.stringify({ version: 1, index: 0, transcriptKeys: [], findings: [written] }),
    );
    await planVerification(given, RUN, { model: "sonnet", batchTimeoutMs: 1000 });
    const input = JSON.parse((await given.store.getText(runKeys(RUN).batchInput(1))) ?? "{}");
    expect(input.prompt).toContain("rule_category: authz");
  });

  it("counts the other tenants' spend against the deployment's cap (NIC-2435)", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const verify = (othersUsd: number) => {
      const given = deps(ledger(snapshot, row), { monthlyUsd: 100 });
      given.spend!.store.otherTenantsMonthUsd = async () => othersUsd;
      return planVerification(given, RUN, { model: "sonnet", batchTimeoutMs: 1000 });
    };
    expect((await verify(0)).run).toBe(true);
    expect((await verify(99.8)).run).toBe(false);
  });

  it("still verifies when this run is what filled the per-PR runs cap", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const planned = await planVerification(
      deps(ledger(snapshot, row), { perPullRequest: { runsPerDay: 1 } }),
      RUN,
      { model: "sonnet", batchTimeoutMs: 1000 },
    );
    expect(planned.run).toBe(true);
    expect(planned.batches).toHaveLength(1);
  });

  it("gives the verifier our comments without their prompt for AI agents, and others' whole", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const body = formatComment(finding({ body: "Half cents round away from even." }));
    expect(body).toContain("Prompt for AI agents");
    const review = {
      ...JSON.parse(prepared).review,
      ownLogin: "moose-bot[bot]",
      comments: ["moose-bot[bot]", "ada", "other[bot]"].map((author) => ({ author, body })),
    };
    const d = deps(ledger(snapshot, row), {}, { review });
    const planned = await planVerification(d, RUN, { model: "sonnet", batchTimeoutMs: 1000 });
    const input = await d.store.getText(runKeys(RUN).batchInput(planned.batches[0]?.index ?? -1));
    const { prompt } = JSON.parse(input ?? "{}") as { prompt: string };
    expect(prompt.split("**Rounds the wrong way**")).toHaveLength(4);
    expect(prompt.split("Prompt for AI agents")).toHaveLength(3);
  });

  it("does not start a verifier when other runs already filled the cap", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0,
      repoMonthUsd: 0,
      monthUsd: 0,
      averageBatchUsd: undefined,
    };
    const planned = await planVerification(
      deps(ledger(snapshot, undefined), { perPullRequest: { runsPerDay: 1 } }),
      RUN,
      { model: "sonnet", batchTimeoutMs: 1000 },
    );
    expect(planned).toEqual({ run: false, batches: [] });
  });

  // The $1.00 a review reserved, all of the cap, and one blocking finding still to verify.
  it.each([
    ["opus", (60_000 * 5 + 6_000 * 25) / 1e6],
    ["claude-sonnet-5-6", (60_000 * 3 + 6_000 * 15) / 1e6],
  ])("reserves the verifier at the price of its model, %s (NIC-2449)", async (deep, costUsd) => {
    const { added } = await verifyBlocking({ deep });
    expect(added).toMatchObject([{ batches: 1, costUsd: expect.closeTo(costUsd, 6) }]);
  });

  async function verifyBlocking(spend: {
    budgets?: unknown;
    tenant?: { dailyUsd?: number; monthlyUsd?: number; perRepoMonthlyUsd?: number };
    /** The model the shared provider runs for the verifier's tier. */
    deep?: string;
  }) {
    const spentUsd = 1;
    const existing = { ...row, costUsd: spentUsd };
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: spentUsd,
      dayUsd: spentUsd,
      repoMonthUsd: spentUsd,
      monthUsd: spentUsd,
      averageBatchUsd: undefined,
    };
    const added: unknown[] = [];
    const extend: SpendStore["extend"] = async (...args) => {
      const result = await ledger(snapshot, existing)(...args);
      if (result.added !== undefined) added.push(result.added);
      return result;
    };
    const d = deps(extend, spend.budgets ?? {});
    if (spend.deep !== undefined && d.spend !== undefined) {
      const shared = { harness: "claude-code", auth: "api-key", credentials: "shared" } as const;
      d.spend.providers = { claude: { ...shared, models: { deep: spend.deep } } };
    }
    const { tenant } = spend;
    if (tenant !== undefined && d.spend !== undefined) d.spend.tenantBudgets = async () => tenant;
    const blocking = finding({ severity: "blocking" });
    await d.store.putText(
      runKeys(RUN).batchOutput(0),
      JSON.stringify({ version: 1, index: 0, transcriptKeys: [], findings: [blocking] }),
    );
    const planned = await planVerification(d, RUN, { model: "sonnet", batchTimeoutMs: 1000 });
    const manifest = JSON.parse(
      (await d.store.getText(runKeys(RUN).prepared)) ?? "{}",
    ) as RunManifest;
    if (manifest.verification === undefined) throw new Error("no verification planned");
    const applied = applyVerification(
      [outcome([blocking])],
      [],
      manifest.verification,
      new Map<number, readonly Verdict[] | undefined>(),
    );
    return { planned, added, applied };
  }

  it.each([
    ["the deployment's monthly cap", { budgets: { monthlyUsd: 1 } }],
    ["the tenant's daily budget", { tenant: { dailyUsd: 1 } }],
    ["the tenant's monthly budget", { tenant: { monthlyUsd: 1 } }],
    [
      "a tenant's budget below the deployment's cap",
      { budgets: { monthlyUsd: 100 }, tenant: { monthlyUsd: 1 } },
    ],
    [
      "the tenant's cap per repository, below the deployment's",
      { budgets: { perRepoMonthlyUsd: 100 }, tenant: { perRepoMonthlyUsd: 1 } },
    ],
  ])("reserves nothing past %s, and keeps the finding blocking (NIC-2417)", async (_, spend) => {
    const { planned, added, applied } = await verifyBlocking(spend);
    expect(planned).toEqual({ run: false, batches: [] });
    expect(added).toEqual([]);
    const [kept] = applied?.outcomes[0]?.findings ?? [];
    expect(kept?.severity).toBe("blocking");
    expect(kept?.body).toContain("was not verified: a spend cap stopped the check.");
    expect(applied?.notice).toContain("kept 1 unverified");
    expect(applied?.notice).toContain("A spend cap kept 1 verifier run from starting.");
  });

  it.each([
    ["the tenant's budgets have room", { tenant: { dailyUsd: 5, monthlyUsd: 25 } }],
    ["the tenant's cap per repository has room", { tenant: { perRepoMonthlyUsd: 5 } }],
    ["the tenant has no budget", { tenant: {} }],
    ["there are no tenants", {}],
  ])("runs the verifier when %s (NIC-2417)", async (_, spend) => {
    const { planned, added } = await verifyBlocking(spend);
    expect(planned).toEqual({ run: true, batches: [{ index: 1 }] });
    expect(added).toHaveLength(1);
  });

  it("reserves the verifier under an index of its own when prepare left out a reserved batch (NIC-1671)", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    // Batch 1, the walkthrough, was reserved and then dropped for the author's budget.
    const reserved = {
      ...row,
      batches: 2,
      dispatched: [...row.dispatched, { index: 1, tier: "fast" }],
    };
    const added: unknown[] = [];
    const extend: SpendStore["extend"] = async (...args) => {
      const result = await ledger(snapshot, reserved)(...args);
      added.push(result.added?.dispatched);
      return result;
    };
    const planned = await planVerification(deps(extend, {}, { authorBudgetLeftOut: [1] }), RUN, {
      model: "sonnet",
      batchTimeoutMs: 1000,
    });
    expect(planned.batches).toEqual([{ index: 2 }]);
    expect(added).toEqual([[{ index: 2, tier: "deep" }]]);
  });

  it("names the author on each verifier batch when the run waits on their credentials", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const person = { userId: 583231, providers: ["claude"], waitWhenLimited: true };
    const strict = deps(
      ledger(snapshot, row),
      {},
      {
        authorOnly: { author: "ada", batches: [0], person },
      },
    );
    const planned = await planVerification(strict, RUN, { model: "sonnet", batchTimeoutMs: 1000 });
    expect(planned.run).toBe(true);
    expect(planned.batches).toEqual([{ index: 1, person }]);
    // A retried step returns the same plan, person included.
    expect(await planVerification(strict, RUN, { model: "sonnet", batchTimeoutMs: 1000 })).toEqual(
      planned,
    );
    // Otherwise (legacy, notify, bots or whenLimited shared) the verifier names nobody.
    const plain = await planVerification(deps(ledger(snapshot, row), {}), RUN, {
      model: "sonnet",
      batchTimeoutMs: 1000,
    });
    expect(plain.batches).toEqual([{ index: 1 }]);
  });

  it("gives the verifier a new index after the named-check batch, and reserves it separately", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const checksOutput = JSON.stringify({
      version: 1,
      index: 1,
      transcriptKeys: [],
      checks: { results: [{ name: "has-tests", result: "fail", reason: "No test." }] },
    });
    const objects = new Map<string, string>([
      [
        runKeys(RUN).prepared,
        JSON.stringify({
          ...JSON.parse(prepared),
          checks: {
            defined: [{ name: "has-tests", instruction: "Adds a test.", mode: "error" }],
            index: 1,
          },
        }),
      ],
      [runKeys(RUN).batchOutput(0), findingOutput],
      [runKeys(RUN).batchOutput(1), checksOutput],
      [runKeys(RUN).batchInput(1), "checks input"],
    ]);
    const added: (readonly { index: number }[] | undefined)[] = [];
    const extend: SpendStore["extend"] = async (runId, target, now, decide) => {
      const result = await ledger(snapshot, {
        ...row,
        batches: 2,
        dispatched: [
          { index: 0, tier: "standard" },
          { index: 1, tier: "fast" },
        ],
      })(runId, target, now, decide);
      if (result.added !== undefined) added.push(result.added.dispatched);
      return result;
    };
    const store = {
      getText: async (key: string) => objects.get(key),
      putText: async (key: string, body: string) => {
        objects.set(key, body);
      },
    };
    const planned = await planVerification(
      {
        store,
        spend: { store: { extend } as SpendStore, budgets: budgetsSchema.parse({}) },
        log: () => undefined,
      } as unknown as ControlDeps,
      RUN,
      { model: "sonnet", batchTimeoutMs: 1000 },
    );
    expect(planned.batches).toEqual([{ index: 2 }]);
    // Reserved as its own batch, not taken for the checks batch already dispatched.
    expect(added).toEqual([[{ index: 2, tier: "deep" }]]);
    // The checks batch's input and output are untouched.
    expect(objects.get(runKeys(RUN).batchInput(1))).toBe("checks input");
    expect(await readNamedCheckResults(store as never, RUN, 1)).toEqual([
      { name: "has-tests", result: "fail", reason: "No test." },
    ]);
  });

  it("gives a finding outside the diff the code at head around its line (NIC-1777)", async () => {
    const GENERATED = "packages/api-types/src/generated.d.ts";
    const HEAD = "b".repeat(40);
    const outside = finding({
      path: "packages/web/src/page.ts",
      line: 2,
      title: "startTime is gone from DayPart",
      body: `${GENERATED} renamed startTime to start.`,
    });
    // On a path the PR changes: the diff has it, so it's never read from head.
    const inDiff = finding({ body: `${GENERATED} renamed startTime to start.` });
    const review = JSON.parse(prepared).review;
    const objects = new Map<string, string>([
      [
        runKeys(RUN).prepared,
        JSON.stringify({
          ...JSON.parse(prepared),
          review: {
            ...review,
            pr: { ...review.pr, headSha: HEAD },
            plan: {
              files: [],
              skipped: [{ file: { path: GENERATED, status: "modified" }, reason: "generated" }],
            },
          },
        }),
      ],
      [
        runKeys(RUN).batchOutput(0),
        JSON.stringify({ version: 1, index: 0, transcriptKeys: [], findings: [outside, inDiff] }),
      ],
    ]);
    const reads: string[] = [];
    const reader = {
      fileAt: async (_target: unknown, sha: string, path: string) => {
        reads.push(`${sha}:${path}`);
        return 'import type { DayPart } from "../../api-types/src/generated";\nexport const start = (part: DayPart) => part.startTime;\n';
      },
    };
    await planVerification(
      {
        store: {
          getText: async (key: string) => objects.get(key),
          putText: async (key: string, body: string) => {
            objects.set(key, body);
          },
        },
        github: async () => ({ reader }),
        log: () => undefined,
      } as unknown as ControlDeps,
      RUN,
      { model: "sonnet", batchTimeoutMs: 1000 },
    );
    expect(reads).toEqual([`${HEAD}:packages/web/src/page.ts`]);
    const prompts = [1, 2].map(
      (index) => JSON.parse(objects.get(runKeys(RUN).batchInput(index)) ?? "{}").prompt as string,
    );
    expect(prompts[0]).toContain('path="packages/web/src/page.ts"');
    expect(prompts[0]).toContain("R2   export const start = (part: DayPart) => part.startTime;");
    expect(prompts[1]).not.toContain("The code around it:");
  });

  it("plans the verifier's batches out of what the review batches left of the personal budget", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const person = { userId: 583231, providers: ["claude"], waitWhenLimited: true };
    const settings = { model: "sonnet", batchTimeoutMs: 1000 };
    const withLeft = (personalEventsLeft: number) =>
      deps(
        ledger(snapshot, row),
        {},
        { authorOnly: { author: "ada", batches: [0], person, personalEventsLeft } },
      );
    // Room for its wait: as the review batches have.
    expect((await planVerification(withLeft(PERSON_EVENT_BUDGET), RUN, settings)).batches).toEqual([
      { index: 1, person },
    ]);
    // Room for one pass only: it tries once.
    expect((await planVerification(withLeft(personChainEvents(1)), RUN, settings)).batches).toEqual(
      [{ index: 1, person: { ...person, onePass: true } }],
    );
    // None left: it ends waiting on the author unrun, never on the shared providers.
    const none = withLeft(0);
    const planned = await planVerification(none, RUN, settings);
    expect(planned.batches).toEqual([{ index: 1, person: { ...person, exhausted: true } }]);
    // A retried step returns the same plan.
    expect(await planVerification(none, RUN, settings)).toEqual(planned);
  });

  it("under whenLimited wait, waits on the verifier role's provider, not the reviewer's", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 1,
      prDayUsd: 0.2,
      repoMonthUsd: 0.2,
      monthUsd: 0.2,
      averageBatchUsd: undefined,
    };
    const chain = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
      ],
      roles: { reviewer: "claude", verifier: "codex" },
      access: { whenLimited: "wait" },
    });
    // As prepare builds it under "wait": the reviewer's provider alone, and what they stored.
    const person = {
      userId: 583231,
      providers: ["claude"],
      waitWhenLimited: true,
      stayWhenLimited: true as const,
    };
    const strict = deps(
      ledger(snapshot, row),
      {},
      { authorOnly: { author: "ada", batches: [0], person, stored: ["claude", "codex"] } },
    );
    const settings = { model: "sonnet", batchTimeoutMs: 1000, chain };
    const planned = await planVerification(strict, RUN, settings);
    expect(planned.batches).toEqual([{ index: 1, person: { ...person, providers: ["codex"] } }]);
    // A retried step plans the same.
    expect(await planVerification(strict, RUN, settings)).toEqual(planned);
    // Without "wait" (next-personal), the run's person as it is.
    const next = { userId: 583231, providers: ["claude", "codex"], waitWhenLimited: true };
    const nextDeps = deps(
      ledger(snapshot, row),
      {},
      { authorOnly: { author: "ada", batches: [0], person: next } },
    );
    expect((await planVerification(nextDeps, RUN, settings)).batches).toEqual([
      { index: 1, person: next },
    ]);
  });

  it("plans no verifier with only personal providers: there's no shared one to run it", async () => {
    const snapshot: SpendSnapshot = {
      prDayRuns: 0,
      prDayUsd: 0,
      repoMonthUsd: 0,
      monthUsd: 0,
      averageBatchUsd: undefined,
    };
    const personalOnly = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
    });
    const settings = { model: "sonnet", batchTimeoutMs: 1000 };
    const d = () => deps(ledger(snapshot, undefined), {});
    expect(await planVerification(d(), RUN, { ...settings, chain: personalOnly })).toEqual({
      run: false,
      batches: [],
    });
    const mixed = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
    });
    expect((await planVerification(d(), RUN, { ...settings, chain: mixed })).run).toBe(true);
    // A run that waits on its author verifies on their credentials, shared providers or not.
    const person = { userId: 583231, providers: ["claude"], waitWhenLimited: true };
    const strict = deps(
      ledger(snapshot, undefined),
      {},
      {
        authorOnly: { author: "ada", batches: [0], person },
      },
    );
    expect(await planVerification(strict, RUN, { ...settings, chain: personalOnly })).toEqual({
      run: true,
      batches: [{ index: 1, person }],
    });
  });
});
