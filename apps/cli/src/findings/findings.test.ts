import { parseDeployConfig, STACK_NAMES, STACK_OUTPUTS } from "@lgtmoose/config";
import { renderVerifyPlan } from "@lgtmoose/summary";
import { describe, expect, it } from "vitest";
import { run } from "../cli.js";
import { TOKEN_HEADER, type FindingsDeps } from "./findings.js";

const ID = "0b61857d-3dc4-43e5-9bb2-6eafd3446db7";
const DASHBOARD = "https://d123.cloudfront.net";

interface Call {
  url: string;
  redirect: string | undefined;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function deps(
  options: {
    token?: string | undefined;
    deployed?: boolean;
    env?: Record<string, string>;
    reply?: { status?: number; body: unknown };
  } = {},
): { deps: FindingsDeps; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    deps: {
      loadConfig: async () =>
        parseDeployConfig({
          region: "eu-west-1",
          allowedOrgs: ["acme"],
          providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
        }),
      stacks: () => ({
        physicalIds: async () => [],
        logicalIds: async () => [],
        changeSetChanges: async () => undefined,
        deleteChangeSet: async () => {},
        describe: async (name) =>
          name === STACK_NAMES.dashboard && options.deployed !== false
            ? {
                status: "UPDATE_COMPLETE",
                outputs: { [STACK_OUTPUTS.dashboard.dashboardUrl]: DASHBOARD },
              }
            : undefined,
      }),
      env: options.env ?? {},
      githubToken: async () => ("token" in options ? options.token : "ghp_token_from_gh"),
      async fetch(url, init) {
        calls.push({
          url,
          method: init.method ?? "GET",
          redirect: init.redirect,
          headers: init.headers as Record<string, string>,
          body: init.body === undefined ? undefined : JSON.parse(init.body as string),
        });
        const reply = options.reply ?? { body: { findings: [] } };
        return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
      },
      wait: {
        now: () => 0,
        sleep: () => Promise.reject(new Error("not waited")),
        trapSignals: () => () => {},
        progress: () => {},
      },
    },
  };
}

const finding = {
  id: ID,
  repo: "acme/app",
  number: 232,
  severity: "should_fix",
  ruleCategory: "correctness",
  title: "Quantity drops the note",
  body: "The merge loses the note.",
  path: "src/cart.ts",
  line: 42,
  source: "self",
  sourceLogin: undefined,
  createdAt: "2026-11-23T10:00:00.000Z",
};

const DECISION = {
  runId: "5eba8380-1111-4222-8333-444455556666",
  headSha: "abc1234def5678abc1234def5678abc1234def56",
  decision: "request_changes",
  blocking: 1,
  shouldFix: 2,
  nits: 0,
  shadow: true,
  finishedAt: "2026-11-23T10:00:00.000Z",
};

describe("lgtmoose findings: why each is still open (NIC-1202)", () => {
  const blocker = { reason: "fix_not_named", detail: "claim" };
  const why =
    "The recheck says it's fixed, but didn't name the changed file that holds the fix, which a finding marked fixed needs to close when its own file didn't change.";

  it("says why and who can unblock it in md, text and json", async () => {
    const claimed = { ...finding, fixClaimedAt: "2026-11-23T10:00:00.000Z", blocker };
    const { deps: d } = deps({ reply: { body: { findings: [claimed] } } });
    const md = await run(["findings", "acme/app#232"], { findingsDeps: async () => d });
    expect(md.stdout).toContain(`- Still open: ${why}`);
    expect(md.stdout).toContain("- Who can unblock it: Whoever can push");
    // Its reason says what it waits for, not "the next review".
    expect(md.stdout).not.toContain("waiting for the next review");
    const text = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => d,
    });
    expect(text.stdout).toContain(`\n    Still open: ${why}`);
    expect(text.stdout).toContain("\n    Who can unblock it: Whoever can push");
    expect(text.stdout).not.toContain("waiting for recheck");
    // Still says it was marked fixed, and by whom.
    expect(text.stdout).toContain("Quantity drops the note (marked fixed)");
    const by = deps({
      reply: { body: { findings: [{ ...claimed, fixClaimedBy: "nick" }] } },
    }).deps;
    const named = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => by,
    });
    expect(named.stdout).toContain("Quantity drops the note (marked fixed by nick)");
    const json = await run(["findings", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(JSON.parse(json.stdout)).toMatchObject({ findings: [{ id: ID, blocker }] });
  });

  it("names the organization in ack commands when the dashboard has several tenants (NIC-2509)", async () => {
    const stuck = { ...finding, blocker: { reason: "not_rechecked", detail: "old_side" } };
    const show = async (format: string, reply: object) => {
      const { deps: d } = deps({ reply: { body: { findings: [stuck], ...reply } } });
      const args = ["findings", "acme/app#232", "--format", format];
      return (await run(args, { findingsDeps: async () => d })).stdout;
    };
    const md = await show("md", { multiTenant: true });
    expect(md).toContain("findings ack <id> fixed --org acme`. The next review");
    expect(md).toContain('findings ack <id> declined --reason "<why>" --org acme`');
    expect(md).toContain("`lgtmoose findings ack <id> fixed --org acme`); or");
    expect(await show("text", { multiTenant: true })).toContain("ack <id> fixed --org acme`");
    // One tenant, an older dashboard, or an answer this version can't read: as before.
    for (const reply of [{}, { multiTenant: false }, { multiTenant: "yes" }]) {
      for (const format of ["md", "text"]) {
        expect(await show(format, reply)).not.toContain("--org");
      }
    }
  });

  it("says a claim no run has looked at yet waits for the next recheck", async () => {
    const claimed = { ...finding, fixClaimedAt: "2026-11-23T10:00:00.000Z" };
    const { deps: d } = deps({ reply: { body: { findings: [claimed] } } });
    const text = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => d,
    });
    expect(text.stdout).toContain("(fixed: waiting for recheck)");
  });
});

describe("lgtmoose findings: the PR's decision (NIC-1145)", () => {
  it("starts every format with the PR's latest decision", async () => {
    const { deps: d } = deps({ reply: { body: { findings: [finding], decision: DECISION } } });
    const line =
      "Latest decision: Changes requested (shadow) at abc1234 · 1 blocking · 2 should-fix · 0 nits · run 5eba8380";
    const md = await run(["findings", "acme/app#232"], { findingsDeps: async () => d });
    expect(md.stdout).toContain(line);
    expect(md.stdout).toContain("LGTMoose's next decision can approve only once every");
    const text = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => d,
    });
    expect(text.stdout.split("\n")[0]).toBe(line);
    const json = await run(["findings", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(JSON.parse(json.stdout)).toMatchObject({ decision: DECISION, findings: [{ id: ID }] });
  });

  it("says when none is recorded, and claims nothing when the dashboard gives none at all", async () => {
    const { deps: none } = deps({ reply: { body: { findings: [], decision: null } } });
    const said = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => none,
    });
    expect(said.stdout).toContain("Latest decision: none recorded yet.");
    // An older dashboard, or a decision it can't read (a bad commit): no line either way.
    for (const body of [
      { findings: [] },
      { findings: [], decision: { ...DECISION, headSha: "x`" } },
    ]) {
      const { deps: old } = deps({ reply: { body } });
      const quiet = await run(["findings", "acme/app#232"], { findingsDeps: async () => old });
      expect(quiet.stdout).not.toContain("Latest decision");
    }
  });
});

describe("lgtmoose findings --gate (NIC-1244)", () => {
  const HEAD = DECISION.headSha;
  const LIVE = { ...DECISION, shadow: false, holds: [] };
  const APPROVED = { ...LIVE, decision: "approve", blocking: 0, shouldFix: 0, nits: 3 };

  async function gate(body: unknown, format: string[] = []) {
    const { deps: d } = deps({ reply: { body } });
    return run(["findings", "acme/app#232", "--gate", ...format], { findingsDeps: async () => d });
  }

  it("exits 0 when the latest decision approves at the PR's head, still printing the list", async () => {
    const result = await gate({ findings: [], decision: APPROVED, headSha: HEAD }, [
      "--format",
      "text",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Latest decision: Approve at abc1234");
    expect(result.stderr).toBe("Gate 0: approved at abc1234.\n");
  });

  it("exits 2 when blocking or should-fix findings hold it at the PR's head", async () => {
    const held = await gate({ findings: [finding], decision: LIVE, headSha: HEAD });
    expect(held.exitCode).toBe(2);
    expect(held.stdout).toContain("Quantity drops the note");
    expect(held.stderr).toBe("Gate 2: 1 blocking and 2 should-fix findings hold it at abc1234.\n");
    // Should-fix alone holds it too, on a comment.
    const comment = { ...LIVE, decision: "comment", blocking: 0, shouldFix: 1 };
    expect((await gate({ findings: [finding], decision: comment, headSha: HEAD })).exitCode).toBe(
      2,
    );
    // A run from before counts and holds were kept, that requested changes or commented.
    for (const [outcome, said] of [
      ["request_changes", "requested changes"],
      ["comment", "commented"],
    ]) {
      const older = { runId: LIVE.runId, headSha: HEAD, decision: outcome, shadow: false };
      const result = await gate({ findings: [finding], decision: older, headSha: HEAD });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe(
        `Gate 2: the latest review at abc1234 ${said} without counts, and 1 blocking or should-fix finding is open.\n`,
      );
    }
  });

  it("still exits 2 when no counted finding is listed as open: only a new review clears it", async () => {
    const none =
      "none is listed as open (ticket gaps and declined findings aren't listed). A new review is needed to clear it.";
    // Every one declined since the run counted them: declining makes no new decision.
    const nit = { ...finding, severity: "nit" };
    const outdated = { ...finding, status: "outdated" };
    for (const findings of [[], [nit], [outdated]]) {
      const answered = await gate({ findings, decision: LIVE, headSha: HEAD });
      expect(answered.exitCode).toBe(2);
      expect(answered.stderr).toBe(
        `Gate 2: the latest review at abc1234 counted 1 blocking and 2 should-fix; ${none}\n`,
      );
    }
    // Held by a ticket gap alone, which `decide` counts as should-fix and the list never shows.
    const ticketGap = { ...LIVE, decision: "comment", blocking: 0, shouldFix: 1 };
    const gap = await gate({ findings: [], decision: ticketGap, headSha: HEAD });
    expect(gap.exitCode).toBe(2);
    expect(gap.stderr).toBe(
      `Gate 2: the latest review at abc1234 counted 0 blocking and 1 should-fix; ${none}\n`,
    );
    const older = { runId: LIVE.runId, headSha: HEAD, decision: "comment", shadow: false };
    expect((await gate({ findings: [], decision: older, headSha: HEAD })).exitCode).toBe(2);
  });

  it("exits 1 with no decision, or one the dashboard didn't give", async () => {
    const none = await gate({ findings: [], decision: null, headSha: HEAD });
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toBe("Gate 1: no decision recorded yet.\n");
    // An older dashboard, or a decision it can't read.
    expect((await gate({ findings: [], headSha: HEAD })).exitCode).toBe(1);
    expect(
      (await gate({ findings: [], decision: { ...APPROVED, headSha: "x`" }, headSha: HEAD }))
        .exitCode,
    ).toBe(1);
  });

  it("exits 1 for an approval at an older commit, or when the PR's head isn't known", async () => {
    const old = await gate({ findings: [], decision: APPROVED, headSha: "f".repeat(40) });
    expect(old.exitCode).toBe(1);
    expect(old.stderr).toBe(
      "Gate 1: the latest decision is at abc1234, not at the PR's head fffffff.\n",
    );
    // A dashboard from before it gave the head, or one we can't read: never 0.
    for (const headSha of [undefined, "x`", 42]) {
      const result = await gate({ findings: [], decision: APPROVED, headSha });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("didn't give the PR's head");
    }
  });

  it("exits 2 for an incomplete review that counted findings to fix, else 1", async () => {
    const incomplete = { ...LIVE, decision: "comment", blocking: 1, holds: ["incomplete"] };
    const held = await gate({ findings: [finding], decision: incomplete, headSha: HEAD });
    expect(held.exitCode).toBe(2);
    expect(held.stderr).toBe("Gate 2: 1 blocking and 2 should-fix findings hold it at abc1234.\n");
    const clean = { ...incomplete, blocking: 0, shouldFix: 0 };
    const cut = await gate({ findings: [], decision: clean, headSha: HEAD });
    expect(cut.exitCode).toBe(1);
    expect(cut.stderr).toBe("Gate 1: the latest review didn't finish.\n");
  });

  it("exits 1 in shadow mode, even an approval", async () => {
    const shadow = await gate({
      findings: [],
      decision: { ...APPROVED, shadow: true },
      headSha: HEAD,
    });
    expect(shadow.exitCode).toBe(1);
    expect(shadow.stderr).toBe("Gate 1: the latest decision was in shadow mode.\n");
  });

  it("exits 1 when nothing it can fix holds it back, and keeps exit 0 without --gate", async () => {
    const injected = {
      ...LIVE,
      decision: "comment",
      blocking: 0,
      shouldFix: 0,
      holds: ["prompt_injection"],
    };
    expect((await gate({ findings: [], decision: injected, headSha: HEAD })).exitCode).toBe(1);
    const { deps: d } = deps({ reply: { body: { findings: [finding], decision: LIVE } } });
    const plain = await run(["findings", "acme/app#232"], { findingsDeps: async () => d });
    expect(plain.exitCode).toBe(0);
    expect(plain.stderr).toBe("");
  });

  it("exits 1 and says so when only a person's approval is missing (NIC-1983)", async () => {
    const waiting = {
      ...LIVE,
      decision: "comment",
      blocking: 0,
      shouldFix: 0,
      holds: ["human_approval_required"],
    };
    const result = await gate({ findings: [], decision: waiting, headSha: HEAD });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      "Gate 1: no finding holds it at abc1234, but a person needs to approve it (gate.human_approval).\n",
    );
  });

  it("exits 1 and says so when it was held as a draft (NIC-2113)", async () => {
    const held = { ...LIVE, decision: "comment", blocking: 0, shouldFix: 0, holds: ["draft"] };
    const result = await gate({ findings: [], decision: held, headSha: HEAD });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("but it was a draft: LGTMoose decides again");
  });

  it("goes with a listing only", async () => {
    const { deps: d } = deps();
    const result = await run(["findings", "ack", ID, "fixed", "--gate"], {
      findingsDeps: async () => d,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--gate goes with a listing only.");
  });
});

describe("lgtmoose plan <repo>#<pr> (NIC-1284)", () => {
  const HEAD = "abc1234def5678abc1234def5678abc1234def56";
  const PLAN = {
    scenarios: [
      {
        goal: "Saving keeps the note, cc @team [here](https://x.test)",
        steps: ["Change the quantity of a line with a note\u001b[31m", "Save the cart"],
        expected: "The note is still there",
        test: "src/cart.test.ts > keeps the note",
      },
      {
        goal: "A cleared note stays cleared",
        steps: ["Clear the note", "Save the cart"],
        expected: "No note",
      },
    ],
  };

  it("prints the head's plan for an agent as the summary renders it, through the token path", async () => {
    const { deps: d, calls } = deps({ reply: { body: { headSha: HEAD, plan: PLAN } } });
    const result = await run(["plan", "Acme/App#232", "--format", "md"], {
      findingsDeps: async () => d,
    });
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(calls[0]?.url).toBe(`${DASHBOARD}/api/verify-plan?repo=acme%2Fapp&pr=232`);
    expect(calls[0]?.headers[TOKEN_HEADER]).toBe("ghp_token_from_gh");
    expect(calls[0]?.redirect).toBe("error");
    expect(result.stdout.startsWith("Verification plan for acme/app#232 at abc1234.\n\n")).toBe(
      true,
    );
    // The summary's own section, escaped, with no raw control character for the terminal.
    const section = renderVerifyPlan(PLAN).replace("\u001b", "");
    expect(result.stdout).toContain(section);
    expect(result.stdout).toContain("### How to verify (suggested plan)");
    expect(result.stdout).toContain("Nothing here was run");
    expect(result.stdout).toContain("\\@\u2060team");
    expect(result.stdout).not.toContain("](https://x.test)");
    expect(result.stdout).not.toContain("\u001b");
    // md is the default; json gives the plan as data.
    const plain = await run(["plan", "acme/app#232"], { findingsDeps: async () => d });
    expect(plain.stdout).toBe(result.stdout);
    const json = await run(["plan", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(JSON.parse(json.stdout)).toEqual({ headSha: HEAD, plan: PLAN });
    expect(json.stdout).not.toContain("\u001b");
  });

  it("drops invisible characters from the markdown: format characters, tags and separators", async () => {
    // A tag-character run spelling "hi", zero-width and bidi characters, and line separators.
    const hidden = "\u{E0068}\u{E0069}\u200b\u200d\u202e\ufeff\u2028\u2029\u00ad";
    const plan = {
      scenarios: [
        {
          goal: `Totals${hidden} round @dev`,
          steps: [`Open${hidden} the cart`],
          expected: "Rounded",
        },
      ],
    };
    const { deps: d } = deps({ reply: { body: { headSha: HEAD, plan } } });
    const result = await run(["plan", "acme/app#232"], { findingsDeps: async () => d });
    expect(result.exitCode).toBe(0);
    // The text around them is kept (the renderer turns a line separator into a space).
    expect(result.stdout).toMatch(/Totals {1,2}round/);
    expect(result.stdout).toMatch(/Open {1,2}the cart/);
    expect(result.stdout).not.toMatch(/[\u2028\u2029]/u);
    // Only the word joiner `inline` puts after `@` is left of the format characters.
    expect(result.stdout.match(/\p{Cf}/gu)).toEqual(["\u2060"]);
    expect(result.stdout).toContain("\\@\u2060dev");
  });

  it("says there's no plan yet for the head, and how to make one, without asking for a run", async () => {
    const { deps: d, calls } = deps({ reply: { body: { headSha: HEAD, plan: null } } });
    const result = await run(["plan", "acme/app#232"], { findingsDeps: async () => d });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "No plan yet for abc1234; comment `@lgtmoose verify-plan` or push to make one.\n",
    });
    // Only the read: nothing else is asked of the dashboard.
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    // A plan that doesn't validate is none.
    const bad = deps({ reply: { body: { headSha: HEAD, plan: { scenarios: [] } } } });
    const invalid = await run(["plan", "acme/app#232"], { findingsDeps: async () => bad.deps });
    expect(invalid.stderr).toContain("No plan yet for abc1234");
  });

  it("passes on the dashboard's refusal on a repo that hasn't opted in", async () => {
    const { deps: d } = deps({
      reply: {
        status: 409,
        body: { error: "Verification plans are off for this repository." },
      },
    });
    const result = await run(["plan", "acme/app#232"], { findingsDeps: async () => d });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Verification plans are off for this repository");
  });

  it("checks its arguments", async () => {
    const { deps: d, calls } = deps();
    for (const args of [
      ["plan", "acme/app"],
      ["plan", "acme/app#232", "--format", "text"],
      ["plan", "acme/app#232", "extra"],
    ]) {
      expect((await run(args, { findingsDeps: async () => d })).exitCode).toBe(1);
    }
    expect(calls).toEqual([]);
    const help = await run(["plan", "--help"], { findingsDeps: async () => d });
    expect(help.stdout).toContain("never a result");
  });
});

describe("lgtmoose runs <repo>#<pr> (NIC-1145)", () => {
  const RUN = {
    id: "5eba8380-1111-4222-8333-444455556666",
    headSha: "abc1234def5678abc1234def5678abc1234def56",
    kind: "incremental",
    status: "succeeded",
    decision: "comment",
    blocking: 0,
    shouldFix: 1,
    nits: 2,
    shadow: true,
    costUsd: 0.27,
    createdAt: "2026-11-23T09:54:00.000Z",
  };

  it("lists the PR's runs with what each decided, through the same token path", async () => {
    const started = {
      ...RUN,
      id: "85f137e3-1111-4222-8333-444455556666",
      startedAt: "2026-11-23T09:55:30.000Z",
    };
    const covered = {
      ...RUN,
      id: "24ee07af-1111-4222-8333-444455556666",
      status: "covered",
      decision: undefined,
      blocking: undefined,
      shouldFix: undefined,
      nits: undefined,
      shadow: false,
      costUsd: undefined,
    };
    const { deps: d, calls } = deps({
      reply: { body: { runs: [RUN, started, covered, { id: "bad" }] } },
    });
    const result = await run(["runs", "Acme/App#232"], { findingsDeps: async () => d });
    expect(result.exitCode).toBe(0);
    expect(calls[0]?.url).toBe(`${DASHBOARD}/api/runs?repo=acme%2Fapp&pr=232`);
    expect(calls[0]?.headers[TOKEN_HEADER]).toBe("ghp_token_from_gh");
    expect(calls[0]?.redirect).toBe("error");
    expect(result.stdout.split("\n")).toEqual([
      "2026-11-23T09:54:00.000Z  abc1234  incremental  succeeded  Comment (0 blocking · 1 should-fix · 2 nits)  $0.27  shadow  run 5eba8380",
      // When it started, where it did.
      "2026-11-23T09:55:30.000Z  abc1234  incremental  succeeded  Comment (0 blocking · 1 should-fix · 2 nits)  $0.27  shadow  run 85f137e3",
      "2026-11-23T09:54:00.000Z  abc1234  incremental  covered  —  run 24ee07af",
      "",
    ]);
    const json = await run(["runs", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(JSON.parse(json.stdout)).toEqual([
      RUN,
      started,
      expect.objectContaining({ status: "covered" }),
    ]);
  });

  it("leaves out who ran a run's batches, even when the server sends it (NIC-1335)", async () => {
    const withProviders = {
      ...RUN,
      providers: ["bedrock"],
      personalProviders: ["claude-personal"],
      authorCredential: true,
    };
    const { deps: d } = deps({ reply: { body: { runs: [withProviders] } } });
    const json = await run(["runs", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(json.exitCode).toBe(0);
    const [only] = JSON.parse(json.stdout) as Record<string, unknown>[];
    expect(only).toEqual(RUN);
    expect(only).not.toHaveProperty("personalProviders");
    expect(only).not.toHaveProperty("authorCredential");
    expect(json.stdout).not.toContain("claude-personal");
    const text = await run(["runs", "acme/app#232"], { findingsDeps: async () => d });
    expect(text.stdout).not.toContain("claude-personal");
    expect(text.stdout).not.toContain("author's credential");
  });

  it("says why a turned-away run never reviewed, and tells it from a superseded one (NIC-1221)", async () => {
    const quiet = {
      ...RUN,
      decision: undefined,
      blocking: undefined,
      shouldFix: undefined,
      nits: undefined,
      shadow: undefined,
      costUsd: undefined,
    };
    const runs = [
      {
        ...quiet,
        id: "11111111-1111-4222-8333-444455556666",
        status: "turned_away",
        turnedAway: "trigger",
      },
      {
        ...quiet,
        id: "22222222-1111-4222-8333-444455556666",
        status: "turned_away",
        turnedAway: "checks",
      },
      {
        ...quiet,
        id: "33333333-1111-4222-8333-444455556666",
        status: "turned_away",
        turnedAway: "spend_cap",
      },
      // A reason from a newer version: the run is still listed.
      {
        ...quiet,
        id: "44444444-1111-4222-8333-444455556666",
        status: "turned_away",
        turnedAway: "new",
      },
      { ...quiet, id: "55555555-1111-4222-8333-444455556666", status: "superseded" },
    ];
    const { deps: d } = deps({ reply: { body: { runs } } });
    const result = await run(["runs", "acme/app#232"], { findingsDeps: async () => d });
    expect(result.stdout.split("\n")).toEqual([
      "2026-11-23T09:54:00.000Z  abc1234  incremental  turned away: waiting for a trigger  —  run 11111111",
      "2026-11-23T09:54:00.000Z  abc1234  incremental  turned away: waiting for CI  —  run 22222222",
      "2026-11-23T09:54:00.000Z  abc1234  incremental  turned away: spend cap  —  run 33333333",
      "2026-11-23T09:54:00.000Z  abc1234  incremental  turned away  —  run 44444444",
      "2026-11-23T09:54:00.000Z  abc1234  incremental  superseded  —  run 55555555",
      "",
    ]);
  });

  it("passes on a refusal, and says what it needs", async () => {
    const { deps: refused } = deps({
      reply: { status: 404, body: { error: "no such repository" } },
    });
    const result = await run(["runs", "acme/app#232"], { findingsDeps: async () => refused });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("no such repository");
    const { deps: d } = deps();
    expect((await run(["runs", "acme/app"], { findingsDeps: async () => d })).stderr).toContain(
      "owner/repo#123",
    );
    expect(
      (await run(["runs", "acme/app#1", "--format", "md"], { findingsDeps: async () => d })).stderr,
    ).toContain("text or json");
    expect((await run(["runs"], { findingsDeps: async () => d })).stdout).toContain("Usage:");
  });
});

describe("lgtmoose findings <repo>#<pr>", () => {
  it("lists the PR's findings as markdown for an agent, with the token in its header", async () => {
    const { deps: d, calls } = deps({
      reply: { body: { findings: [finding, { ...finding, id: "other", source: "human" }] } },
    });
    const result = await run(["findings", "Acme/App#232"], { findingsDeps: async () => d });
    expect(result.exitCode).toBe(0);
    expect(calls[0]?.url).toBe(`${DASHBOARD}/api/findings?repo=acme%2Fapp&pr=232`);
    expect(calls[0]?.headers[TOKEN_HEADER]).toBe("ghp_token_from_gh");
    // A redirect is never followed with the token on it.
    expect(calls[0]?.redirect).toBe("error");
    expect(result.stdout).toContain("# LGTMoose findings on acme/app#232");
    expect(result.stdout).toContain(`- ID: \`${ID}\``);
    expect(result.stdout).toContain("lgtmoose findings ack <id> fixed");
    // Another reviewer's finding is answered on GitHub, not here.
    expect(result.stdout).toContain("1 open.");
  });

  it("lists a verify run's findings beside the review's (NIC-1380)", async () => {
    const verify = { ...finding, id: "a1b2c3d4-0000-4000-8000-000000000001", source: "verify" };
    const { deps: d } = deps({ reply: { body: { findings: [finding, verify] } } });
    const result = await run(["findings", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(JSON.parse(result.stdout).findings.map((f: { id: string }) => f.id)).toEqual([
      ID,
      verify.id,
    ]);
  });

  it("prints JSON or a short list when asked", async () => {
    const { deps: d } = deps({ reply: { body: { findings: [finding] } } });
    const json = await run(["findings", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(JSON.parse(json.stdout)).toMatchObject({ findings: [{ id: ID, path: "src/cart.ts" }] });
    const text = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => d,
    });
    expect(text.stdout).toBe(`${ID}  should_fix src/cart.ts:42  Quantity drops the note\n`);
    const { deps: escaped } = deps({
      reply: { body: { findings: [{ ...finding, title: "Bad\u001b[2J\u2028title" }] } },
    });
    const clean = await run(["findings", "acme/app#232", "--format", "text"], {
      findingsDeps: async () => escaped,
    });
    expect(clean.stdout).toContain("Bad [2J title");
    expect(clean.stdout).not.toContain("\u001b");
  });

  it("escapes control, bidi and line-separator characters in JSON, keeping it the same JSON", async () => {
    const title = "Bad\u009b31m\u202Etitle\u2028\u007f\u001b[2J";
    const { deps: d } = deps({ reply: { body: { findings: [{ ...finding, title }] } } });
    const json = await run(["findings", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    // Nothing raw but the layout's newlines.
    expect(json.stdout.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    expect(json.stdout).toContain("\\u009b");
    expect(json.stdout).toContain("\\u202e");
    expect(JSON.parse(json.stdout)).toMatchObject({ findings: [{ title }] });
  });

  it("escapes both halves of a format character above U+FFFF", async () => {
    const title = "ok\u{E0041}\u{E0042}x";
    const { deps: d } = deps({ reply: { body: { findings: [{ ...finding, title }] } } });
    const json = await run(["findings", "acme/app#232", "--format", "json"], {
      findingsDeps: async () => d,
    });
    expect(json.stdout).toContain("ok\\udb40\\udc41\\udb40\\udc42x");
    expect(JSON.parse(json.stdout)).toMatchObject({ findings: [{ title }] });
  });

  it("takes the dashboard's URL from --url or the environment, localhost for compose", async () => {
    const { deps: d, calls } = deps({ env: { LGTMOOSE_DASHBOARD_URL: "http://localhost:8080/" } });
    await run(["findings", "acme/app#232"], { findingsDeps: async () => d });
    expect(calls[0]?.url.startsWith("http://localhost:8080/api/findings?")).toBe(true);
    const plain = await run(["findings", "acme/app#232", "--url", "http://dash.example.com"], {
      findingsDeps: async () => d,
    });
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toContain("must be https://");
  });

  it("says what's missing: a target, a token, a deployed dashboard", async () => {
    const bad = await run(["findings", "acme/app"], { findingsDeps: async () => deps().deps });
    expect(bad.stderr).toContain("owner/repo#123");
    const noToken = await run(["findings", "acme/app#1"], {
      findingsDeps: async () => deps({ token: undefined }).deps,
    });
    expect(noToken.stderr).toContain("No GitHub token");
    const notDeployed = await run(["findings", "acme/app#1"], {
      findingsDeps: async () => deps({ deployed: false }).deps,
    });
    expect(notDeployed.stderr).toContain(`No deployed ${STACK_NAMES.dashboard} stack`);
  });

  it("passes on the dashboard's refusal", async () => {
    const refused = await run(["findings", "acme/app#1"], {
      findingsDeps: async () => deps({ reply: { status: 401, body: { error: "bad-token" } } }).deps,
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("GitHub didn't accept your token (bad-token)");
    const hidden = await run(["findings", "acme/app#1"], {
      findingsDeps: async () =>
        deps({ reply: { status: 404, body: { error: "no such repository" } } }).deps,
    });
    expect(hidden.stderr).toContain("The dashboard refused: no such repository.");
    const down = await run(["findings", "acme/app#1"], {
      findingsDeps: async () =>
        deps({ reply: { status: 503, body: { error: "GitHub is unavailable" } } }).deps,
    });
    expect(down.stderr).toContain("couldn't be asked about your access just now");
    // A throttle: API Gateway's, or the compose server's.
    const busy = await run(["findings", "acme/app#1"], {
      findingsDeps: async () => deps({ reply: { status: 429, body: { error: "slow-down" } } }).deps,
    });
    expect(busy.stderr).toContain("The dashboard is busy");
  });
});

describe("lgtmoose findings ack", () => {
  it("says a finding is fixed", async () => {
    const { deps: d, calls } = deps({ reply: { body: { id: ID, outcome: "fixed" } } });
    const result = await run(["findings", "ack", ID.toUpperCase(), "fixed"], {
      findingsDeps: async () => d,
    });
    expect(result.exitCode).toBe(0);
    expect(calls[0]).toMatchObject({
      url: `${DASHBOARD}/api/findings/${ID}/ack`,
      method: "POST",
      body: { outcome: "fixed" },
    });
    expect(result.stdout).toContain("checks it again first");
  });

  it("declines with a reason, and needs one", async () => {
    const { deps: d, calls } = deps({ reply: { body: { id: ID, outcome: "declined" } } });
    const result = await run(["findings", "ack", ID, "declined", "--reason", " Kept upstream. "], {
      findingsDeps: async () => d,
    });
    expect(result.exitCode).toBe(0);
    expect(calls[0]?.body).toEqual({ outcome: "declined", reason: "Kept upstream." });
    const missing = await run(["findings", "ack", ID, "declined"], {
      findingsDeps: async () => d,
    });
    expect(missing.stderr).toContain("needs --reason");
  });

  it("names the organization with --org (NIC-2498)", async () => {
    for (const [answer, org, sent] of [
      [["fixed"], "acme", "acme"],
      [["declined", "--reason", "Kept upstream."], "acme", "acme"],
      // Sent as given: the dashboard refuses one that isn't a login, rather than it being dropped.
      [["fixed"], "", ""],
      [["fixed"], "a&b/c", "a%26b%2Fc"],
    ] as const) {
      const { deps: d, calls } = deps({ reply: { body: { id: ID, outcome: answer[0] } } });
      const argv = ["findings", "ack", ID, ...answer, `--org=${org}`];
      expect((await run(argv, { findingsDeps: async () => d })).exitCode).toBe(0);
      expect(calls[0]?.url).toBe(`${DASHBOARD}/api/findings/${ID}/ack?org=${sent}`);
    }
    const { deps: d, calls } = deps();
    const listing = await run(["findings", "acme/app#1", "--org", "acme"], {
      findingsDeps: async () => d,
    });
    expect(listing.exitCode).toBe(1);
    expect(listing.stderr).toContain("--org goes with ack only");
    expect(calls).toEqual([]);
  });

  it("refuses what it can't send", async () => {
    const d = async () => deps().deps;
    expect((await run(["findings", "ack", "f1", "fixed"], { findingsDeps: d })).stderr).toContain(
      "Usage:",
    );
    expect((await run(["findings", "ack", ID, "resolved"], { findingsDeps: d })).stderr).toContain(
      "fixed or declined",
    );
    expect(
      (await run(["findings", "ack", ID, "fixed", "--reason", "x"], { findingsDeps: d })).stderr,
    ).toContain("declined only");
    expect(
      (await run(["findings", "acme/app#1", "--format", "xml"], { findingsDeps: d })).stderr,
    ).toContain("md, json or text");
  });

  it("shows help", async () => {
    const help = await run(["findings", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("ack <id> fixed");
    expect(help.stdout).toContain("--org <login>");
  });
});
