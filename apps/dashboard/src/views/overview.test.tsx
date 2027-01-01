// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeControls, learning, renderPage, stubApi } from "../testing.js";
import type { Me, Run } from "../types.js";
import { loadOverview, Overview, WAIT_MS, type OverviewLoads } from "./overview.js";

function finding(severity: string, id: string, overrides = {}) {
  return {
    id,
    repo: "acme/api",
    number: 7,
    severity,
    ruleCategory: "security",
    title: "Token logged",
    body: "The token is written to the log.",
    path: "src/auth.ts",
    line: 12,
    status: "open",
    source: "self",
    sourceLogin: undefined,
    canAnswer: true,
    ...overrides,
  };
}

function run(number: number, overrides: Partial<Run> = {}): Run {
  return {
    id: `run-${number}`,
    repo: "acme/api",
    number,
    headSha: "abc1234",
    kind: "review",
    status: "succeeded",
    costUsd: 0.5,
    filesDone: 3,
    filesTotal: 3,
    providers: ["bedrock"],
    startedAt: "2026-12-01T10:00:00Z",
    finishedAt: "2026-12-01T10:02:00Z",
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

const USAGE = {
  days: 30,
  providers: [],
  cooldowns: [{ providerId: "claude", until: "2026-12-10T18:00:00Z", reason: "rate limit" }],
  spend: {
    month: "2026-12",
    caps: { monthlyUsd: 100, perRepoMonthlyUsd: 20 },
    deploymentUsd: 25,
    repos: [
      { repo: "acme/web", usd: 5 },
      { repo: "acme/api", usd: 15 },
    ],
  },
};

const CONTRIBUTORS = {
  scope: "owner",
  ownerOrgs: ["acme"],
  available: true,
  enabled: true,
  canChange: true,
  lifetimeDays: 365,
  warningDays: 330,
  rows: [
    {
      login: "ada",
      you: true,
      bot: false,
      token: "stored",
      runsOn: "own",
      credentials: [{ providerId: "claude", token: "stored", runsOn: "own", expiry: "ok" }],
    },
    {
      login: "bob",
      you: false,
      bot: false,
      token: "stored",
      runsOn: "own",
      credentials: [
        {
          providerId: "claude",
          token: "stored",
          runsOn: "own",
          expiresAt: "2026-12-20T00:00:00Z",
          expiry: "soon",
        },
      ],
    },
  ],
};

const WAITING = {
  scope: "owner",
  available: true,
  pulls: [{ repo: "acme/api", number: 9, author: "carol", since: "2026-12-09T00:00:00Z" }],
};

/** Every endpoint the Overview reads, answered; `overrides` replaces some. */
function stubAll(overrides: Record<string, { status?: number; body?: unknown }> = {}) {
  return stubApi({
    "GET /api/findings": {
      body: {
        findings: [
          finding("blocking", "f1"),
          finding("blocking", "f2"),
          finding("should_fix", "f3"),
        ],
      },
    },
    "GET /api/runs": { body: { runs: [1, 2, 3, 4, 5, 6].map((n) => run(n)) } },
    "GET /api/usage": { body: USAGE },
    "GET /api/learnings?status=pending": {
      body: { learnings: [learning(), learning({ id: "l2" })] },
    },
    "GET /api/contributors": { body: CONTRIBUTORS },
    "GET /api/contributors/waiting": { body: WAITING },
    ...overrides,
  });
}

const OWNER: Me = {
  login: "ada",
  orgs: ["acme"],
  repos: 2,
  writeRepos: 2,
  ownerOrgs: ["acme"],
  expiresAt: "",
};
const MEMBER: Me = { ...OWNER, ownerOrgs: [] };

/** Renders the page for someone, with what its calls answer; an owner unless said. */
function show(me: Me = OWNER, loads: OverviewLoads = loadOverview(), controls = fakeControls()) {
  renderPage(<Overview loads={loads} me={me} owner={me.ownerOrgs.length > 0} />, controls);
  return controls;
}

const shown = () => waitFor(() => expect(document.querySelector("[aria-busy]")).toBeNull());

/** The list once the page is shown: what each line says, and where its link goes. */
async function todos(): Promise<string[]> {
  await shown();
  return [...document.querySelectorAll(".todo li")].map((item) => {
    const to =
      item.querySelector("a")?.getAttribute("href") ??
      item.querySelector("button")?.textContent ??
      "";
    return `${item.querySelector(".todo__what")?.textContent ?? ""} -> ${to}`;
  });
}

/** What each line says. */
const lines = async () => (await todos()).map((line) => line.split(" -> ")[0] ?? "");

/** The value under a number's label. */
const fact = (term: string) => screen.queryByText(term)?.closest("div")?.querySelector("dd");

/** A reply that comes when the test says. */
function later<T>() {
  let come!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    come = resolve;
  });
  return { promise, come };
}

const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

/** Nothing to do anywhere, and reviews that went through. */
const CALM = {
  "GET /api/findings": { body: { findings: [finding("nit", "f1")] } },
  "GET /api/usage": { body: { ...USAGE, cooldowns: [] } },
  "GET /api/learnings?status=pending": { body: { learnings: [] } },
  "GET /api/contributors": { body: { ...CONTRIBUTORS, rows: [] } },
  "GET /api/contributors/waiting": { body: { ...WAITING, pulls: [] } },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the Overview", () => {
  it("starts every load at once", () => {
    const sent = stubAll();
    void loadOverview();
    expect(sent.map((request) => request.path)).toEqual([
      "/api/findings",
      "/api/runs",
      "/api/usage",
      "/api/learnings?status=pending",
      "/api/contributors",
    ]);
  });

  it("lists what stops LGTMoose first, then pull requests, then what can wait", async () => {
    const person = (login: string, credential: object, you = false) => ({
      ...CONTRIBUTORS.rows[1],
      login,
      you,
      credentials: [{ ...CONTRIBUTORS.rows[1]?.credentials[0], ...credential }],
    });
    const rows = [
      person("bob", { expiry: "expired" }),
      person("cy", { expiry: "ok", lastUse: { outcome: "refused" } }),
      person("dee", { runsOn: "expired" }),
      person("eve", { expiry: "soon" }),
      person("ada", { expiry: "expired" }, true),
      person("ada", { expiry: "soon", providerId: "codex" }, true),
    ];
    const spendWarnings = [{ key: "access.whenMissing", message: "Reviews are billed." }];
    const spend = { ...USAGE.spend, deploymentUsd: 100, spendWarnings };
    stubAll({
      "GET /api/usage": { body: { ...USAGE, spend } },
      "GET /api/contributors": { body: { ...CONTRIBUTORS, rows } },
      "GET /api/runs": { body: { runs: [run(8, { status: "failed" })] } },
    });
    show();
    // No seconds.
    const DATE = /[A-Z][a-z]{2} \d+, (\d{4}|\d+:\d\d\s[AP]M [^:]+)(?=[.:])/;
    expect((await todos()).map((line) => line.replace(DATE, "DATE"))).toEqual([
      "This month's spend has reached its cap: $100.00 of $100.00. -> /settings?section=spend",
      "Your claude credentials expired. -> /contributors",
      "claude isn't used until DATE: rate limit. -> /usage",
      "bob, cy and 1 more: credentials that stopped working. Only they can store new ones. -> /contributors?view=team",
      "1 pull request waits until its author stores credentials. -> /contributors?view=team",
      "acme/api#7 has 2 blocking findings. -> /findings?repo=acme%2Fapi&pr=7",
      "acme/api#8: a run failed. -> https://github.com/acme/api/pull/8",
      "Your codex credentials expire on DATE. -> /contributors",
      "eve's claude credentials expire on DATE. Only they can store new ones. -> /contributors?view=team",
      "2 learnings wait for approval. -> /learnings",
      "Reviews are billed. -> /settings?section=access",
    ]);
    // Each link says which line it's for.
    expect(screen.getByRole("link", { name: "Fix or answer: acme/api#7" })).toBeTruthy();
  });

  it("lists a pull request once, and only when someone has something to do", async () => {
    const findings = [
      finding("blocking", "f1", { canAnswer: false }),
      finding("should_fix", "f2", { number: 2 }),
      finding("blocking", "f3", { repo: "acme/web" }),
    ];
    const turnedAway = (number: number, reason: string) =>
      run(number, { status: "turned_away", turnedAway: reason });
    const runs = [
      run(7, { status: "failed" }),
      run(3, { status: "running" }),
      turnedAway(4, "checks"),
      turnedAway(5, "bot_or_fork"),
      turnedAway(6, "credentials_required"),
    ];
    stubAll({
      ...CALM,
      "GET /api/findings": { body: { findings } },
      "GET /api/runs": { body: { runs } },
    });
    show();
    const [seven, web, four] = [
      "acme/api#7 has 1 blocking finding, and a run failed. -> /findings?repo=acme%2Fapi&pr=7",
      "acme/web#7 has 1 blocking finding. -> /findings?repo=acme%2Fweb&pr=7",
      "acme/api#4: its review waits for CI. -> https://github.com/acme/api/pull/4/checks",
    ];
    // An owner's line for credentials counts #6.
    const two =
      "1 more pull request has should-fix findings open. LGTMoose can't approve until they're fixed or declined. -> /findings?severity=should_fix";
    expect(await todos()).toEqual([seven, web, four, two]);
    cleanup();
    show(MEMBER);
    expect(await todos()).toEqual([
      seven,
      web,
      "acme/api#6: its review waits until its author stores credentials. -> /contributors",
      four,
      two,
    ]);
  });

  // Each latest decision with what's open since, against what the gate would still count.
  it.each<[string, Partial<Run>, [string, object?][], string | undefined]>([
    [
      "changes requested, with only should-fix findings open (gate.fail_on)",
      { decision: "request_changes", blocking: 0, shouldFix: 2 },
      [["should_fix"], ["should_fix"]],
      "acme/api#7 has changes requested, with 2 should-fix findings open.",
    ],
    [
      "changes requested, its blocking finding declined and a should-fix one open",
      { decision: "request_changes", blocking: 1, shouldFix: 1 },
      [["should_fix"]],
      "acme/api#7 has changes requested, with 1 should-fix finding open.",
    ],
    [
      "changes requested, and every finding declined or closed since",
      { decision: "request_changes", blocking: 1, shouldFix: 0 },
      [],
      "acme/api#7: its last review still holds approval, though none of LGTMoose's own open findings do.",
    ],
    [
      "held for a should-fix finding that isn't one of LGTMoose's, with a nit of its own open",
      { decision: "comment", blocking: 0, shouldFix: 1 },
      [["nit"]],
      "acme/api#7: its last review still holds approval, though none of LGTMoose's own open findings do.",
    ],
    [
      "approved, and a should-fix finding reopened since",
      { decision: "approve", blocking: 0, shouldFix: 0 },
      [["should_fix"]],
      "1 pull request has should-fix findings open. LGTMoose can't approve until they're fixed or declined.",
    ],
    [
      "approved, and a blocking finding raised since",
      { decision: "approve", blocking: 0, shouldFix: 0 },
      [["blocking", { source: "verify" }]],
      "acme/api#7 has 1 blocking finding.",
    ],
    [
      "approved, with a nit",
      { decision: "approve", blocking: 0, shouldFix: 0 },
      [["nit"]],
      undefined,
    ],
    [
      "changes requested in shadow mode, where nothing was posted",
      { decision: "request_changes", blocking: 1, shadow: true },
      [],
      undefined,
    ],
  ])("agrees with the gate on one %s", async (_, decided, open, line) => {
    const findings = open.map(([severity, more], index) => finding(severity, `f${index}`, more));
    const older = run(7, { id: "older", decision: "request_changes", blocking: 3 });
    stubAll({
      ...CALM,
      "GET /api/findings": { body: { findings } },
      "GET /api/runs": { body: { runs: [run(7, decided), older] } },
    });
    show();
    expect(await lines()).toEqual(line === undefined ? [] : [line]);
    expect(screen.queryByText("Nothing needs you right now.") === null).toBe(line !== undefined);
  });

  it("sends someone where the findings are, and says which wait for a check", async () => {
    const claimed = { fixClaimedAt: "2026-12-02T00:00:00Z", fixClaimedBy: "ada" };
    // A recheck looked at it, and it's still open.
    const checked = { ...claimed, blocker: { reason: "still_present" } };
    const findings = [
      finding("blocking", "f1", { number: 4, ...claimed }),
      finding("blocking", "f2", { number: 4, ...claimed }),
      finding("blocking", "f3", { number: 4, ...claimed }),
      finding("blocking", "f4", { number: 3, ...claimed }),
      finding("blocking", "f5", { number: 3, ...checked }),
      finding("blocking", "f6", { number: 2, canAnswer: false }),
    ];
    stubAll({
      ...CALM,
      "GET /api/findings": { body: { findings } },
      "GET /api/runs": { body: { runs: [] } },
    });
    show();
    expect(await todos()).toEqual([
      "acme/api#4 has 3 blocking findings, marked fixed but not checked yet. -> /findings?repo=acme%2Fapi&pr=4",
      "acme/api#3 has 2 blocking findings. -> /findings?repo=acme%2Fapi&pr=3",
      "acme/api#2 has 1 blocking finding. -> /findings?repo=acme%2Fapi&pr=2",
    ]);
    for (const name of ["See its page: acme/api#4", "Fix or answer: acme/api#3"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: "See what to fix: acme/api#2" })).toBeTruthy();
  });

  it("still lists an unfinished review after a run that only answered someone", async () => {
    const answer = (number: number) => run(number, { id: `a${number}`, status: "superseded" });
    const runs = [
      answer(8),
      run(8, { status: "failed" }),
      answer(7),
      run(7, { status: "turned_away", turnedAway: "trigger" }),
    ];
    stubAll({ ...CALM, "GET /api/runs": { body: { runs } } });
    show();
    expect(await lines()).toEqual([
      "acme/api#8: a run failed.",
      "acme/api#7: its review waits until someone asks for it.",
    ]);
  });

  it("lists those with no finding open after the others", async () => {
    const runs = [
      run(9, { decision: "request_changes", blocking: 1 }),
      run(8, { status: "failed", createdAt: "2026-11-30T10:00:00Z" }),
    ];
    stubAll({ ...CALM, "GET /api/runs": { body: { runs } } });
    show();
    expect((await lines()).map((line) => line.split(":")[0])).toEqual(["acme/api#8", "acme/api#9"]);
  });

  it("leaves closed pull requests out, and says how many of the numbers they are", async () => {
    const findings = [
      finding("blocking", "f1"),
      finding("blocking", "f2", { number: 8 }),
      finding("should_fix", "f3", { number: 9 }),
      finding("should_fix", "f4", { number: 9 }),
    ];
    const runs = [
      run(10, { status: "failed" }),
      run(11, { decision: "request_changes", blocking: 1 }),
      run(12, { decision: "comment" }),
      run(13, { status: "failed" }),
    ];
    const state = (number: number, known = {}) => ({ repo: "acme/api", number, ...known });
    const closed = { closed: true };
    // Which of the two replies says so doesn't matter. Nothing is known of #13.
    stubAll({
      ...CALM,
      "GET /api/findings": {
        body: { findings, pullRequests: [state(7), state(8, closed), state(9, closed)] },
      },
      "GET /api/runs": {
        body: { runs, pullRequests: [state(10, closed), state(11, closed), state(12, closed)] },
      },
    });
    show();
    expect(await lines()).toEqual([
      "acme/api#7 has 1 blocking finding.",
      "acme/api#13: a run failed.",
    ]);
    expect(fact("Open findings")?.textContent).toBe("43 on closed pull requests");
    expect(fact("Blocking")?.textContent).toBe("21 on closed pull requests");
    expect(fact("Should fix")?.textContent).toBe("22 on closed pull requests");
    expect(screen.getByRole("link", { name: "4" }).getAttribute("href")).toBe("/findings");
    // They're still among the latest runs.
    expect(screen.getByRole("link", { name: "acme/api#10" })).toBeTruthy();
  });

  it("says nothing needs you when only closed pull requests would be listed", async () => {
    const pullRequests = [1, 2, 7].map((number) => ({ repo: "acme/api", number, closed: true }));
    stubAll({
      ...CALM,
      "GET /api/findings": { body: { findings: [finding("blocking", "f1")], pullRequests } },
      "GET /api/runs": {
        body: {
          runs: [run(1, { status: "failed" }), run(2, { decision: "comment" })],
          pullRequests,
        },
      },
    });
    show();
    expect(await lines()).toEqual([]);
    expect(screen.getByText("Nothing needs you right now.")).toBeTruthy();
    expect(screen.queryByText(/^Approval can still wait/)).toBeNull();
  });

  it("lists your own pull requests first among those to fix, those that wait and those held", async () => {
    const at = (day: number) => ({ createdAt: `2026-12-0${day}T10:00:00Z` });
    const findings = [
      finding("blocking", "f1", { number: 1, ...at(9) }),
      finding("blocking", "f2", { number: 1, ...at(9) }),
      finding("blocking", "f3", { number: 2, ...at(1) }),
    ];
    const held = { decision: "request_changes" as const, blocking: 1 };
    const runs = [
      run(3, { status: "failed" }),
      run(4, { status: "failed" }),
      run(5, held),
      run(6, held),
    ];
    const pullRequests = [2, 4, 6].map((number) => ({ repo: "acme/api", number, yours: true }));
    const order = async (known: object) => {
      stubAll({
        ...CALM,
        "GET /api/findings": { body: { findings, ...known } },
        "GET /api/runs": { body: { runs: [...runs, run(7, held)] } },
      });
      show();
      const listed = (await lines()).map((line) => line.replace(/^acme\/api#(\d).*/, "$1"));
      cleanup();
      return listed.join("");
    };
    expect(await order({ pullRequests })).toBe("21436");
    // From an older API, or with none of them yours: as before.
    expect(await order({})).toBe("12437");
  });

  it("lists five pull requests, and says where the rest are", async () => {
    const findings = [1, 2, 3, 4, 5, 6, 7].map((n) => finding("blocking", `f${n}`, { number: n }));
    stubAll({ ...CALM, "GET /api/findings": { body: { findings } } });
    show();
    expect(await lines()).toHaveLength(5);
    expect(screen.getByText(/^Only the first 5 of 7 /).textContent).toBe(
      "Only the first 5 of 7 pull requests that need a look are listed. The rest are in Findings and Runs.",
    );
  });

  it("shows the numbers, each linking to its list, and the latest five runs", async () => {
    stubAll();
    show();
    await shown();
    const numbers = ["Open findings", "Blocking", "Should fix"].map((term) => {
      const link = fact(term)?.querySelector("a");
      return [link?.textContent, link?.getAttribute("href")];
    });
    expect(numbers).toEqual([
      ["3", "/findings"],
      ["2", "/findings?severity=blocking"],
      ["1", "/findings?severity=should_fix"],
    ]);
    expect(fact("Estimated spend this month")?.textContent).toBe("$25.00 of $100.00 (25%)");
    expect(screen.getByRole("meter", { name: "25% of the cap" })).toBeTruthy();
    const runs = screen.getAllByRole("link", { name: /^acme\/api#\d$/ });
    expect(runs.map((link) => link.textContent)).toEqual(
      [1, 2, 3, 4, 5].map((number) => `acme/api#${number}`),
    );
    expect(runs[0]?.getAttribute("href")).toBe("/runs?repo=acme%2Fapi&pr=1");
    expect(screen.getByRole("link", { name: "All runs" }).getAttribute("href")).toBe("/runs");
  });

  describe("with nothing to do", () => {
    const calm = () => screen.queryByText("Nothing needs you right now.");

    it("says so once every reply is in", async () => {
      stubAll(CALM);
      show();
      expect(await lines()).toEqual([]);
      expect(calm()).toBeTruthy();
      expect(screen.queryByText(/^Approval can still wait/)).toBeNull();
    });

    it("says approval can wait for something else when a review held it without a finding", async () => {
      const held = run(1, { decision: "comment", blocking: 0, shouldFix: 0 });
      for (const [shadow, expected] of [
        [false, 1],
        [true, 0],
      ] as const) {
        stubAll({ ...CALM, "GET /api/runs": { body: { runs: [{ ...held, shadow }] } } });
        show();
        await shown();
        expect(calm()).toBeTruthy();
        expect(screen.queryAllByText(/^Approval can still wait/)).toHaveLength(expected);
        cleanup();
      }
    });

    it("says what couldn't be checked, not that nothing needs you (NIC-2558)", async () => {
      stubAll({ ...CALM, "GET /api/contributors/waiting": { status: 500 } });
      const controls = show();
      expect(await todos()).toEqual([
        "Couldn't check pull requests waiting on credentials: The dashboard API answered 500. -> Try again",
      ]);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(calm()).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(controls.reloads).toBe(1);
    });

    it("says what it's still checking, not that nothing needs you", async () => {
      fakeTimers();
      stubAll(CALM);
      show(OWNER, { ...loadOverview(), learnings: later<never>().promise });
      await act(() => vi.advanceTimersByTimeAsync(WAIT_MS));
      expect(screen.getByText("Still checking learnings…")).toBeTruthy();
      expect(calm()).toBeNull();
    });
  });

  it("waits a moment for every reply, then shows a slow one's lines under the others", async () => {
    fakeTimers();
    stubAll({ "GET /api/runs": { body: { runs: [] } } });
    const all = loadOverview();
    const slow = later<void>();
    show(OWNER, { ...all, contributors: slow.promise.then(() => all.contributors) });
    await act(() => vi.advanceTimersByTimeAsync(WAIT_MS - 1));
    expect(document.querySelector("[aria-busy]")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1));
    vi.useRealTimers();
    const before = await lines();
    expect(before.map((line) => line.split(" ")[0])).toEqual(["claude", "acme/api#7", "2"]);
    expect(screen.getByText("Still checking credentials…")).toBeTruthy();
    slow.come();
    await screen.findByText("Everything else is checked.");
    const after = await lines();
    // The ones already there haven't moved, though one of these would have come before them.
    expect(after.slice(0, 3)).toEqual(before);
    expect(after.slice(3).map((line) => line.split(" ")[0])).toEqual(["1", "bob's"]);
  });

  it("shows the rest when a call fails", async () => {
    stubAll({ "GET /api/findings": { status: 500 } });
    show();
    expect(await lines()).toEqual(
      expect.arrayContaining([
        "Couldn't check open findings: The dashboard API answered 500.",
        "2 learnings wait for approval.",
      ]),
    );
    expect(fact("Blocking")?.textContent).toBe("Couldn't load");
    expect(screen.getAllByRole("link", { name: /^acme\/api#/ })).toHaveLength(5);
  });

  it("tells an owner apart from the others when their own pull requests wait", async () => {
    const pull = (number: number, author: string) => ({ ...WAITING.pulls[0], number, author });
    const shown = async (...pulls: object[]) => {
      cleanup();
      stubAll({
        ...CALM,
        // The same pull request, whose line the ones above replace.
        "GET /api/runs": {
          body: { runs: [run(9, { status: "turned_away", turnedAway: "credentials_required" })] },
        },
        "GET /api/contributors": { body: { ...CONTRIBUTORS, rows: [CONTRIBUTORS.rows[0]] } },
        "GET /api/contributors/waiting": { body: { ...WAITING, pulls } },
      });
      show();
      return todos();
    };
    const own = "Your pull request acme/api#9 waits until you store credentials. -> /contributors";
    expect(await shown(pull(9, "Ada"))).toEqual([own]);
    expect(await shown(pull(9, "ada"), pull(10, "carol"))).toEqual([
      own,
      "1 pull request waits until its author stores credentials. -> /contributors?view=team",
    ]);
    expect(await shown(pull(9, "ada"), pull(10, "ada"))).toEqual([
      "2 of your pull requests wait until you store credentials. -> /contributors",
    ]);
  });

  it("still shows the credentials needing attention when the waiting list fails (NIC-2558)", async () => {
    stubAll({ "GET /api/contributors/waiting": { status: 500 } });
    show();
    const about = (await lines()).filter((line) => /^bob's|waiting on credentials:/.test(line));
    expect(about).toHaveLength(2);
  });

  it.each(["/api/contributors/waiting", "/api/runs"])(
    "shows the sign-in when the session ended before %s answered (NIC-2558)",
    async (path) => {
      stubAll({ [`GET ${path}`]: { status: 401 } });
      const controls = show();
      await waitFor(() => expect(controls.reloads).toBe(1));
    },
  );

  it("leaves out what the viewer can't see: a 403, and credentials not set up", async () => {
    stubAll({
      ...CALM,
      "GET /api/learnings?status=pending": { status: 403 },
      "GET /api/findings": { status: 403 },
      "GET /api/contributors": { body: { ...CONTRIBUTORS, scope: "self", available: false } },
    });
    show(MEMBER);
    expect(await lines()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Open findings")).toBeNull();
  });

  it("asks only someone with write access to approve learnings", async () => {
    stubAll();
    show({ ...MEMBER, writeRepos: 0 });
    expect((await lines()).filter((line) => line.includes("learning"))).toEqual([]);
  });

  it("asks only an organization's owner to approve its own learnings", async () => {
    const wide = (id: string, org: string) => learning({ id, org, repo: undefined });
    const learnings = [wide("l1", "Acme"), wide("l2", "other")];
    stubAll({ ...CALM, "GET /api/learnings?status=pending": { body: { learnings } } });
    show();
    expect(await lines()).toEqual(["1 learning waits for approval."]);
    cleanup();
    show(MEMBER);
    expect(await lines()).toEqual([]);
    expect(screen.getByText("Nothing needs you right now.")).toBeTruthy();
  });

  const AT = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"] as const;
  it.each<[string, object, string[]]>([
    ["refused", { lastUse: { outcome: "refused" } }, ["were refused at their last use."]],
    [
      "refused, stored before that use",
      { lastUse: { outcome: "refused" }, storedAt: AT[0], lastUsedAt: AT[1] },
      ["were refused at their last use."],
    ],
    [
      "refused, and replaced since",
      { lastUse: { outcome: "refused" }, storedAt: AT[1], lastUsedAt: AT[0] },
      [],
    ],
    ["refused, and removed since", { lastUse: { outcome: "refused" }, token: "none" }, []],
    ["failed", { lastUse: { outcome: "failed" } }, []],
    ["at a limit", { lastUse: { outcome: "limit", reason: "weekly_limit" } }, []],
    ["fell back", { lastUse: { outcome: "fell-back", fellBackTo: "bedrock" } }, []],
  ])("lists credentials only when new ones would fix them: %s", async (_, state, says) => {
    const person = CONTRIBUTORS.rows[0];
    const rows = [
      { ...person, credentials: [{ ...person?.credentials[0], lastUsedAt: AT[1], ...state }] },
    ];
    stubAll({ ...CALM, "GET /api/contributors": { body: { ...CONTRIBUTORS, rows } } });
    show();
    expect(await lines()).toEqual(says.map((one) => `Your claude credentials ${one}`));
  });

  it.each([
    ["an owner", OWNER, "Your organization's model key needs a look. -> /settings?section=models"],
    [
      "a member, who can't change it",
      MEMBER,
      "Your organization's model key needs a look. Only an owner can update it. -> ",
    ],
  ])("isn't calm while a model key has a problem, for %s", async (_who, me, line) => {
    const alert = {
      credentialId: "c1",
      kind: "anthropic_api_key" as const,
      reason: "The key was refused.",
      fallbackToPool: false,
      paused: true,
      updatedAt: AT[0],
    };
    stubAll(CALM);
    show({ ...me, byoAlerts: [alert] });
    expect(await todos()).toEqual([line]);
    expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  describe("the spend, for an owner and for anyone else (NIC-1505)", () => {
    it("tells an owner once it's near its cap", async () => {
      const spend = { ...USAGE.spend, deploymentUsd: 80 };
      stubAll({ ...CALM, "GET /api/usage": { body: { ...USAGE, cooldowns: [], spend } } });
      show();
      expect(await lines()).toEqual(["This month's spend is at 80% of its cap of $100.00."]);
    });

    it("never shows it to anyone else, even if the API sent it", async () => {
      const spend = { ...USAGE.spend, deploymentUsd: 100 };
      stubAll({ "GET /api/usage": { body: { ...USAGE, spend } } });
      show(MEMBER);
      expect((await lines())[0]).toMatch(/^claude isn't used until/);
      expect(document.body.textContent).not.toMatch(/spen[dt]/i);
    });

    it("says it couldn't load to an owner, and that cooldowns couldn't be checked to everyone", async () => {
      stubAll({ "GET /api/usage": { status: 503 } });
      show();
      expect(await lines()).toContain(
        "Couldn't check spend and provider cooldowns: The dashboard API answered 503.",
      );
      expect(fact("Estimated spend this month")?.textContent).toBe("Couldn't load");
      cleanup();
      show(MEMBER);
      expect(await lines()).toContain(
        "Couldn't check provider cooldowns: The dashboard API answered 503.",
      );
      expect(document.body.textContent).not.toMatch(/spen[dt]/i);
    });

    it.each([
      ["an owner", OWNER, "Loading…"],
      ["not to a member", MEMBER, undefined],
    ])("shows it loading to %s", async (_who, me, text) => {
      fakeTimers();
      stubAll();
      show(me, { ...loadOverview(), usage: later<never>().promise });
      await act(() => vi.advanceTimersByTimeAsync(WAIT_MS));
      expect(screen.getByText(/^Still checking /)).toBeTruthy();
      expect(fact("Estimated spend this month")?.textContent).toBe(text);
    });
  });

  describe("where nothing has been reviewed yet", () => {
    const NEW = {
      ...CALM,
      "GET /api/findings": { body: { findings: [] } },
      "GET /api/runs": { body: { runs: [] } },
    };

    it("says what to do first, in place of empty lists and zeros", async () => {
      stubAll(NEW);
      show();
      await shown();
      expect(screen.getByText("Open a pull request")).toBeTruthy();
      expect(screen.getByText(/one of the 2 repositories you can see/)).toBeTruthy();
      expect(screen.getByRole("link", { name: "Check the settings first" })).toBeTruthy();
      expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
      expect(screen.queryByText("Open findings")).toBeNull();
    });

    it("says to install it first with no repository, and still what's wrong", async () => {
      stubAll({ ...NEW, "GET /api/usage": { body: USAGE } });
      show({ ...MEMBER, repos: 0, multiTenant: true });
      expect((await lines())[0]).toMatch(/^claude isn't used until/);
      expect(screen.getByText("Give LGTMoose a repository")).toBeTruthy();
      expect(screen.getByRole("link", { name: /Welcome/ }).getAttribute("href")).toBe("/welcome");
    });
  });
});
