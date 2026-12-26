import { describe, expect, it } from "vitest";
import { run } from "../cli.js";
import type { FindingsDeps } from "./findings.js";

const HEAD = "abc1234def5678abc1234def5678abc1234def56";
const NEXT = "f".repeat(40);
const APPROVED = {
  runId: "5eba8380-1111-4222-8333-444455556666",
  headSha: HEAD,
  decision: "approve",
  blocking: 0,
  shouldFix: 0,
  nits: 0,
  shadow: false,
  holds: [],
};
const HELD = { ...APPROVED, decision: "request_changes", blocking: 1 };

const none = { findings: [], decision: null, headSha: HEAD };
const approved = { findings: [], decision: APPROVED, headSha: HEAD };

/** A reply to one ask: a body, a refusal, or a network failure. */
type Reply = object | { status: number; retryAfter?: string } | Error;

const aRun = (status: string, more: object = {}) => ({
  id: APPROVED.runId,
  headSha: HEAD,
  kind: "incremental",
  status,
  createdAt: "2026-11-23T10:00:00.000Z",
  ...more,
});

const MINUTE = 60_000;

/** Runs `findings --gate --wait` on a fake clock. The last reply and runs repeat. */
async function wait(
  replies: Reply[],
  options: {
    args?: string[];
    runs?: object[];
    /** Called before each sleep with how many there were. */
    onSleep?: (count: number, interrupt: () => void) => void;
  } = {},
) {
  let now = Date.parse("2026-11-23T10:00:00.000Z");
  const start = now;
  const askedAt: number[] = [];
  const progress: string[] = [];
  let sleeps = 0;
  let interrupt = () => {};
  let trapped = false;
  const deps: FindingsDeps = {
    loadConfig: async () => undefined,
    stacks: () => {
      throw new Error("not asked");
    },
    env: { LGTMOOSE_DASHBOARD_URL: "https://d123.cloudfront.net" },
    githubToken: async () => "ghp_token_from_gh",
    async fetch(url) {
      if (url.includes("/api/runs")) return Response.json({ runs: options.runs ?? [] });
      const reply = replies[Math.min(askedAt.length, replies.length - 1)];
      askedAt.push(now - start);
      if (reply instanceof Error) throw reply;
      if (reply !== undefined && "status" in reply) {
        const headers = new Headers();
        if ("retryAfter" in reply) headers.set("retry-after", reply.retryAfter as string);
        return new Response("{}", { status: reply.status as number, headers });
      }
      return Response.json(reply);
    },
    wait: {
      now: () => now,
      async sleep(ms, signal) {
        sleeps += 1;
        options.onSleep?.(sleeps, interrupt);
        signal.throwIfAborted();
        now += ms;
      },
      trapSignals(onSignal) {
        interrupt = onSignal;
        trapped = true;
        return () => {
          trapped = false;
        };
      },
      progress: (text) => void progress.push(text),
    },
  };
  const args = ["findings", "acme/app#232", "--gate"];
  const findingsDeps = async () => deps;
  const result = await run([...args, "--wait", ...(options.args ?? [])], { findingsDeps });
  return { result, askedAt, progress, elapsed: now - start, trapped: () => trapped };
}

/** What `--gate` alone gives for a reply. */
async function gateOnly(reply: object, format: string) {
  const fetch = async () => Response.json(reply);
  const deps = { env: { LGTMOOSE_DASHBOARD_URL: "https://d123.cloudfront.net" }, fetch };
  return run(["findings", "acme/app#232", "--gate", "--format", format], {
    findingsDeps: async () => ({ ...deps, githubToken: async () => "t" }) as never,
  });
}

describe("lgtmoose findings --gate --wait", () => {
  it("asks every 30 seconds until the head has a decision, then does as --gate does", async () => {
    for (const format of ["md", "json", "text"]) {
      const { result, askedAt, progress, trapped } = await wait([none, none, approved], {
        args: ["--format", format],
      });
      expect(result).toEqual(await gateOnly(approved, format));
      expect(result.exitCode).toBe(0);
      expect(askedAt).toEqual([0, 30_000, 60_000]);
      expect(progress).toEqual([
        "Waiting up to 30 minutes for a decision on acme/app#232: no decision recorded yet.\n",
      ]);
      expect(trapped()).toBe(false);
    }
  });

  it("waits past a decision on an older commit, and exits 2 when findings hold the head", async () => {
    const { result, askedAt } = await wait([
      { ...approved, headSha: NEXT },
      { ...none, decision: { ...HELD, headSha: NEXT }, headSha: NEXT },
    ]);
    expect(askedAt).toHaveLength(2);
    expect(result.exitCode).toBe(2);
  });

  it("returns at once for any decision at the head, or one it can't read", async () => {
    const at = (more: object) => ({ ...approved, decision: { ...APPROVED, ...more } });
    const comment = { decision: "comment" };
    for (const reply of [
      at({ shadow: true }),
      at({ ...comment, holds: ["incomplete"] }),
      at({ ...comment, holds: ["draft"] }),
      at({ ...comment, holds: ["human_approval_required"] }),
      at({ ...comment, holds: ["prompt_injection"] }),
      { findings: [], headSha: HEAD },
    ]) {
      const { result, askedAt, progress } = await wait([reply]);
      expect(result).toEqual(await gateOnly(reply, "md"));
      expect(result.exitCode).toBe(1);
      expect(askedAt).toEqual([0]);
      expect(progress).toEqual([]);
    }
  });

  it("returns at once when the head's newest review failed or waits for a person", async () => {
    const cases: [object[], string][] = [
      [[aRun("failed")], "failed"],
      ...(
        [
          ["trigger", "turned away: waiting for a trigger"],
          ["spend_cap", "turned away: spend cap"],
          ["size_limit", "turned away: free-tier size limit"],
          ["credentials_required", "turned away: waiting on credentials"],
          ["bot_or_fork", "turned away: a bot's or a fork's PR"],
        ] as const
      ).map(([turnedAway, label]): [object[], string] => [
        [aRun("turned_away", { turnedAway })],
        label,
      ]),
      // Runs that decide nothing about the head are passed over.
      [
        [
          aRun("turned_away", { turnedAway: "not_a_trigger" }),
          aRun("failed", { kind: "comments" }),
          aRun("succeeded"),
          aRun("turned_away", { turnedAway: "trigger" }),
        ],
        "turned away: waiting for a trigger",
      ],
    ];
    for (const [runs, label] of cases) {
      const { result, askedAt, progress } = await wait([none], { runs });
      expect(result).toEqual(await gateOnly(none, "md"));
      expect(askedAt).toEqual([0]);
      expect(progress).toEqual([
        `Not waiting: the newest review run at abc1234 ended without a decision (${label}).\n`,
      ]);
    }
  });

  it("keeps waiting when a run may still decide, or the runs don't say", async () => {
    for (const runs of [
      [],
      [aRun("running"), aRun("failed")],
      // Newer than the running review, but it doesn't stop it.
      [aRun("turned_away", { turnedAway: "trigger" }), aRun("queued")],
      [aRun("turned_away", { turnedAway: "checks" }), aRun("failed")],
      [aRun("turned_away", { turnedAway: "not_a_trigger" })],
      [aRun("turned_away", { turnedAway: "a_new_reason" })],
      [aRun("superseded"), aRun("failed")],
      // It decided between the two requests.
      [aRun("succeeded", { decision: "approve" }), aRun("failed")],
      [aRun("failed", { headSha: NEXT })],
    ]) {
      const { result, askedAt } = await wait([none, approved], { runs });
      expect(result.exitCode).toBe(0);
      expect(askedAt).toHaveLength(2);
    }
  });

  it("goes by the new head after a push, and says so once", async () => {
    const pushed = { ...approved, headSha: NEXT };
    const { result, progress } = await wait([
      none,
      pushed,
      pushed,
      { ...pushed, decision: { ...APPROVED, headSha: NEXT } },
    ]);
    expect(result.stderr).toBe("Gate 0: approved at fffffff.\n");
    expect(progress.filter((line) => line.includes("moved"))).toEqual([
      "The PR's head moved from abc1234 to fffffff: going by the new one.\n",
    ]);
  });

  it("returns at once for a PR that's closed, merged, not found or not the token's to read", async () => {
    const old = { ...APPROVED, headSha: NEXT };
    const cases: [object, number, string][] = [
      [{ ...none, prState: "closed" }, 1, "no decision recorded yet, and the PR is closed"],
      [{ ...none, prState: "merged" }, 1, "no decision recorded yet, and the PR is merged"],
      [
        { ...none, decision: old, prState: "merged" },
        1,
        "the latest decision is at fffffff, not at the PR's head abc1234, and the PR is merged",
      ],
      // A decision at its head stands, as for an open one.
      [{ ...approved, prState: "merged" }, 0, "approved at abc1234"],
      [
        { findings: [], decision: null, prState: "not_found" },
        1,
        "GitHub has no such pull request (an issue's number isn't one)",
      ],
      [
        { findings: [], decision: old, prState: "no_permission" },
        1,
        "your token can't read the repository's pull requests: give it the Pull requests permission (read), or use `gh auth token`",
      ],
    ];
    for (const [reply, exitCode, reason] of cases) {
      const { result, askedAt } = await wait([reply]);
      expect(askedAt).toEqual([0]);
      expect(result).toEqual(await gateOnly(reply, "md"));
      expect(result).toMatchObject({ exitCode, stderr: `Gate ${exitCode}: ${reason}.\n` });
      // The state is on stderr only: stdout is what an older dashboard's reply gives.
      const older = { ...reply, prState: undefined };
      for (const format of ["md", "json", "text"]) {
        expect((await gateOnly(reply, format)).stdout).toBe((await gateOnly(older, format)).stdout);
      }
    }
    // Closed while it waits.
    const closed = await wait([none, { ...none, prState: "closed" }]);
    expect(closed.result.exitCode).toBe(1);
    expect(closed.askedAt).toHaveLength(2);
  });

  it("keeps waiting when the PR couldn't be read, or its state is one it doesn't know", async () => {
    const unread = { findings: [], decision: null, prState: "unreadable" };
    expect((await gateOnly(unread, "md")).stderr).toBe(
      "Gate 1: no decision recorded yet, and the dashboard couldn't read the PR on GitHub.\n",
    );
    expect((await gateOnly({ ...unread, decision: APPROVED }, "md")).stderr).toBe(
      "Gate 1: the dashboard couldn't read the PR's head on GitHub, so the decision may be on an old commit.\n",
    );
    for (const reply of [
      unread,
      { ...none, prState: "a_new_state" },
      { ...none, prState: "open" },
    ]) {
      const { result, askedAt } = await wait([reply, approved]);
      expect(result.exitCode).toBe(0);
      expect(askedAt).toHaveLength(2);
    }
  });

  describe("with --head, right after a push", () => {
    // `approved` is GitHub still showing the head from before the push, with its decision.
    const args = ["--head", NEXT.toUpperCase()];
    const pushed = { ...approved, headSha: NEXT };
    const decided = { ...pushed, decision: { ...HELD, headSha: NEXT } };
    const notYet = "GitHub doesn't show fffffff as the head yet";

    it("doesn't count the old head's decision, and waits for the pushed commit's", async () => {
      const { result, askedAt, progress } = await wait([approved, pushed, decided], { args });
      expect(result).toEqual(await gateOnly(decided, "md"));
      expect(result.exitCode).toBe(2);
      expect(askedAt).toEqual([0, 30_000, 60_000]);
      expect(progress).toEqual([
        `Waiting up to 30 minutes for a decision on acme/app#232: ${notYet}.\n`,
      ]);
    });

    it("doesn't count the old head's failed run", async () => {
      const { result, askedAt } = await wait([none, decided], { args, runs: [aRun("failed")] });
      expect(result.exitCode).toBe(2);
      expect(askedAt).toHaveLength(2);
    });

    it("doesn't count a reply with no head, or a decision it can't read, before then", async () => {
      const unread = { findings: [] };
      const { result, askedAt } = await wait([unread, { ...unread, headSha: HEAD }, decided], {
        args,
      });
      expect(result.exitCode).toBe(2);
      expect(askedAt).toHaveLength(3);
    });

    it("returns at once for a PR that's closed or not found, never with the old head's 0", async () => {
      for (const prState of ["closed", "merged"]) {
        const { result, askedAt, progress } = await wait([{ ...approved, prState }], { args });
        expect(askedAt).toEqual([0]);
        expect(progress).toEqual([]);
        expect(result).toEqual({
          exitCode: 1,
          stdout: (await gateOnly(approved, "md")).stdout,
          stderr: `Gate 1: the PR is ${prState}, and its head is abc1234, not fffffff.\n`,
        });
      }
      for (const prState of ["not_found", "no_permission"]) {
        const missing = { findings: [], decision: null, prState };
        const { result, askedAt } = await wait([missing], { args });
        expect(askedAt).toEqual([0]);
        expect(result).toEqual(await gateOnly(missing, "md"));
      }
      // At the pushed commit, its decision counts.
      const merged = await wait([{ ...decided, prState: "merged" }], { args });
      expect(merged.result.exitCode).toBe(2);
    });

    it("exits 3 when it's never the head", async () => {
      const { result } = await wait([approved], { args });
      expect(result.exitCode).toBe(3);
      expect(result.stderr).toBe(`Gate 3: timed out after 30 minutes: ${notYet}.\n`);
    });

    it("goes by a newer push once it has been the head", async () => {
      const newer = "e".repeat(40);
      const { result, progress } = await wait(
        [
          approved,
          pushed,
          { ...pushed, headSha: newer },
          { ...approved, headSha: newer, decision: { ...APPROVED, headSha: newer } },
        ],
        { args },
      );
      expect(result.stderr).toBe("Gate 0: approved at eeeeeee.\n");
      expect(progress.slice(1)).toEqual([
        "The PR's head moved from fffffff to eeeeeee: going by the new one.\n",
      ]);
    });
  });

  it("exits 3 when the time is up, with the last listing and a line every 5 minutes", async () => {
    const { result, elapsed, askedAt, progress } = await wait([none], {
      args: ["--timeout", "12"],
    });
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe((await gateOnly(none, "md")).stdout);
    expect(result.stderr).toBe("Gate 3: timed out after 12 minutes: no decision recorded yet.\n");
    expect(elapsed).toBe(12 * MINUTE);
    expect(askedAt).toHaveLength(24);
    expect(progress.slice(1)).toEqual([
      "Still waiting after 5 minutes: no decision recorded yet.\n",
      "Still waiting after 10 minutes: no decision recorded yet.\n",
    ]);
    // Never answered: the reason is why, and there's nothing to print.
    const down = await wait([new TypeError("fetch failed")], { args: ["--timeout", "1"] });
    expect(down.result).toEqual({
      exitCode: 3,
      stdout: "",
      stderr: "Gate 3: timed out after 1 minute: fetch failed.\n",
    });
  });

  it("backs off while the dashboard can't answer, then goes on", async () => {
    const down = { status: 503 };
    const { result, askedAt, progress } = await wait([
      none,
      new TypeError("fetch failed"),
      { status: 429 },
      down,
      down,
      down,
      none,
      approved,
    ]);
    expect(result.exitCode).toBe(0);
    const gaps = askedAt.slice(1).map((at, i) => (at - (askedAt[i] ?? 0)) / 1000);
    expect(gaps).toEqual([30, 60, 120, 240, 300, 300, 30]);
    expect(progress.filter((line) => line.startsWith("No answer"))).toEqual([
      "No answer for now, asking again: fetch failed.\n",
    ]);
  });

  it("backs off when the reply has no head, which GitHub's rate limit can cause", async () => {
    const { result, askedAt } = await wait([{ findings: [], decision: APPROVED }, approved]);
    expect(result.exitCode).toBe(0);
    expect(askedAt).toEqual([0, 60_000]);
  });

  it("honours Retry-After, in seconds or as a date, and never asks sooner than it would", async () => {
    for (const [retryAfter, next] of [
      ["420", 420_000],
      ["Mon, 23 Nov 2026 10:08:00 GMT", 480_000],
      ["1", 60_000],
      ["soon", 60_000],
    ] as const) {
      const { askedAt } = await wait([{ status: 429, retryAfter }, approved]);
      expect(askedAt).toEqual([0, next]);
    }
    // Past the time limit: it isn't asked again.
    const late = await wait([{ status: 429, retryAfter: "7200" }]);
    expect(late.result.exitCode).toBe(3);
    expect(late.askedAt).toEqual([0]);
    expect(late.elapsed).toBe(30 * MINUTE);
  });

  it("gives up at once on a refusal, also mid-wait", async () => {
    for (const status of [400, 401, 403, 404]) {
      const { result, askedAt, trapped } = await wait([none, { status }]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`HTTP ${status}`);
      expect(askedAt).toHaveLength(2);
      expect(trapped()).toBe(false);
    }
  });

  it("ends with 130 on Ctrl-C", async () => {
    const { result, askedAt, trapped } = await wait([none], {
      onSleep: (count, interrupt) => {
        if (count === 2) interrupt();
      },
    });
    expect(result).toEqual({ exitCode: 130, stdout: "", stderr: "findings cancelled.\n" });
    expect(askedAt).toHaveLength(2);
    expect(trapped()).toBe(false);
  });

  it("checks its options before asking", async () => {
    const said = async (...args: string[]) => {
      const result = await run(["findings", ...args], {
        findingsDeps: () => Promise.reject(new Error("not asked")),
      });
      expect(result.exitCode).toBe(1);
      return result.stderr;
    };
    const pr = "acme/app#232";
    expect(await said(pr, "--wait")).toBe("--wait goes with --gate only.\n");
    expect(await said(pr, "--gate", "--timeout", "5")).toBe("--timeout goes with --wait only.\n");
    expect(await said(pr, "--gate", "--head", HEAD)).toBe("--head goes with --wait only.\n");
    for (const bad of ["abc1234", "g".repeat(40), `${HEAD}0`, "HEAD", ""]) {
      expect(await said(pr, "--gate", "--wait", "--head", bad)).toContain(
        "--head is a full 40-character commit SHA",
      );
    }
    for (const bad of ["0", "1441", "1.5", "5m", ""]) {
      expect(await said(pr, "--gate", "--wait", "--timeout", bad)).toBe(
        "--timeout is whole minutes, from 1 to 1440.\n",
      );
    }
  });

  it("goes with a listing only", async () => {
    const id = "0b61857d-3dc4-43e5-9bb2-6eafd3446db7";
    const result = await run(["findings", "ack", id, "fixed", "--wait"], {
      findingsDeps: async () => ({}) as never,
    });
    expect(result.stderr).toBe("--wait, --timeout and --head go with a listing only.\n");
  });
});
